import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, it } from 'node:test'
import {
  clearMemorySessionsForTest,
  getAgentSession,
  inferVerificationDetails,
  isMcpWriteToolName,
  isScratchArtifactPath,
  parseMcpDomainCheck,
  runSupplierAgent,
  startSupplierAgent,
  summarizeAdvisorReviewScope,
  waitSupplierAgents,
} from '../agent.mjs'
import { loadHealthStore, pickFallbackModel } from '../health.mjs'

const MCP_PATH = fileURLToPath(new URL('../mcp.mjs', import.meta.url))

function sseReply(res, delta, finishReason = 'stop') {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`)
  res.end('data: [DONE]\n\n')
}

function makeTempEnv(prefix = 'agy-v194-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  return {
    dir,
    sessionsDir: path.join(dir, 'sessions'),
    healthStore: path.join(dir, 'health.json'),
    auditLog: path.join(dir, 'audit.jsonl'),
    workDir: path.join(dir, 'work'),
  }
}

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
}

// Minimal line-framed MCP client used only to exercise the supplier_agent_wait tool through the real server.
function createMcpClient(envOverrides = {}) {
  const child = spawn(process.execPath, [MCP_PATH], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, NODE_TEST_CONTEXT: '1', ...envOverrides },
  })
  let buf = ''
  const pending = new Map()
  let seq = 0
  child.stdout.on('data', chunk => {
    buf += chunk.toString('utf8')
    let nl
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (msg.id != null && pending.has(msg.id)) {
        const p = pending.get(msg.id)
        pending.delete(msg.id)
        p.resolve(msg)
      }
    }
  })
  const request = (method, params = {}) => {
    const id = ++seq
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { pending.delete(id); reject(new Error(`MCP timeout: ${method}`)) }, 10000)
      pending.set(id, { resolve: msg => { clearTimeout(t); resolve(msg) } })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }
  const close = () => new Promise(resolve => {
    child.once('exit', resolve)
    try { child.stdin.end() } catch {}
  })
  return { request, close, child }
}

describe('v1.9.4 advisor fallback, verification, and status reliability', () => {
  const cleanups = []

  afterEach(async () => {
    clearMemorySessionsForTest()
    while (cleanups.length) {
      const fn = cleanups.pop()
      try { await fn() } catch {}
    }
  })

  it('health: an EXPIRED quota_exhausted cooldownKind no longer poisons the whole quota group', () => {
    const now = Date.now()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v194-health-'))
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))
    const store = path.join(dir, 'health.json')
    const failedRef = 'pA::codex/gpt-6.2-sol'
    const candRef = 'pA::codex/gpt-6.3-astra'
    const providers = [{ id: 'pA', name: 'A', protocol: 'openai', models: ['codex/gpt-6.2-sol', 'codex/gpt-6.3-astra'] }]

    // Expired cooldownKind=quota_exhausted must NOT keep excluding the same group.
    fs.writeFileSync(store, JSON.stringify({
      [failedRef]: { status: 'error', lastError: '429 quota', cooldownUntil: now - 60_000, cooldownKind: 'quota_exhausted', ewmaMs: 100 },
      [candRef]: { status: 'ok', ewmaMs: 900 },
    }))
    const expired = pickFallbackModel(failedRef, providers, { storePath: store, now })
    assert.equal(expired?.ref, candRef, 'expired quota_exhausted cooldown must allow same-group fallback')

    // Still-active (future) cooldown MUST still avoid the whole group -> no candidate.
    fs.writeFileSync(store, JSON.stringify({
      [failedRef]: { status: 'error', lastError: '429 quota', cooldownUntil: now + 60_000, cooldownKind: 'quota_exhausted', ewmaMs: 100 },
      [candRef]: { status: 'ok', ewmaMs: 900 },
    }))
    const active = pickFallbackModel(failedRef, providers, { storePath: store, now })
    assert.equal(active, null, 'active quota_exhausted group must still be avoided')
  })

  it('verification: scratch scripts never stale, MCP writes do stale, and domain checks parse real status', () => {
    const run = (command, ok = true) => ({ tool: 'run_command', args: { command }, ok })
    const edit = p => ({ tool: 'write_file', args: { path: p }, ok: true })

    // --- S2: scratch scoping is workspace-aware ---
    const extScratch = path.join(os.tmpdir(), 'agy-v194-ext', 'brain', 'conv-1', 'scratch', 'analyze.mjs')
    assert.equal(isScratchArtifactPath(extScratch, '/ws/proj'), true, 'external tmp scratch is auxiliary')
    assert.equal(isScratchArtifactPath('/home/u/.gemini/antigravity/brain/conv-1/scratch/x.mjs'), true, 'explicit Antigravity session scratch is auxiliary')
    assert.equal(isScratchArtifactPath('brain/conv-1/scratch/analyze.mjs'), false, 'relative brain/*/scratch without workspaceRoot is NOT blindly scratch')
    assert.equal(isScratchArtifactPath('src/app.js', '/ws/proj'), false)
    // A dev clone living under os.tmpdir(): edits INSIDE it MUST count (never swallowed as scratch).
    const wsInTmp = path.join(os.tmpdir(), 'agy-v194-repo')
    assert.equal(isScratchArtifactPath('src/app.js', wsInTmp), false)
    const dTmpRepo = inferVerificationDetails([run('node --test', true), edit('src/app.js')], { workspaceRoot: wsInTmp })
    assert.equal(dTmpRepo.revision, 1)
    assert.equal(dTmpRepo.overall, 'stale')
    // In-repo business file that happens to live under a scratch-named dir is NOT scratch.
    assert.equal(isScratchArtifactPath('brain/module/scratch/config.json', wsInTmp), false)
    assert.equal(inferVerificationDetails([run('node --test', true), edit('brain/module/scratch/config.json')], { workspaceRoot: wsInTmp }).revision, 1)

    // Scratch helper script (external) must NOT bump revision nor stale a passing test.
    const dScratch = inferVerificationDetails([run('node --test', true), edit(extScratch)], { workspaceRoot: '/ws/proj' })
    assert.equal(dScratch.revision, 0)
    assert.equal(dScratch.checks.test, 'passed')
    assert.equal(dScratch.overall, 'passed')

    // A real business edit stales the earlier passing test.
    const dBiz = inferVerificationDetails([run('node --test', true), edit('src/app.js')])
    assert.equal(dBiz.revision, 1)
    assert.equal(dBiz.overall, 'stale')

    // MCP write (e.g. LabVIEW edit) stales prior verification even though it is not a local write_file.
    const dMcp = inferVerificationDetails([run('node --test', true), { tool: 'mcp_call_tool', args: { tool: 'lvai_edit_vi' }, ok: true }])
    assert.equal(dMcp.revision, 1)
    assert.equal(dMcp.checks.test, 'stale')
    assert.equal(dMcp.overall, 'stale')
    assert.equal(isMcpWriteToolName('labview.lvai_generate_vi'), true)
    assert.equal(isMcpWriteToolName('labview.lvai_get_state'), false)

    // Read-only MCP tool must NOT bump revision.
    const dMcpRead = inferVerificationDetails([run('node --test', true), { tool: 'mcp_call_tool', args: { tool: 'lvai_get_state' }, ok: true }])
    assert.equal(dMcpRead.revision, 0)
    assert.equal(dMcpRead.overall, 'passed')

    // Domain pass parsed from real JSON (execState=1 / errors=0).
    const dDom = inferVerificationDetails([{ tool: 'mcp_call_tool', args: { tool: 'lvai_exec_state' }, ok: true, output: '{"ok":true,"execState":1,"errors":0}' }])
    assert.equal(dDom.checks.domain, 'passed')
    assert.equal(dDom.domainChecks[0].status, 'passed')
    // Runtime path: runToolCall attaches a parsed domainCheck to the trace entry (no raw output stored).
    const dDomAttached = inferVerificationDetails([{ tool: 'mcp_call_tool', args: { tool: 'lvai_exec_state' }, ok: true, domainCheck: { tool: 'lvai_exec_state', status: 'passed', execState: 1 } }])
    assert.equal(dDomAttached.checks.domain, 'passed')

    // Arbitrary MCP ok:true WITHOUT a clean domain signal must NOT be marked passed.
    const dDomU = inferVerificationDetails([{ tool: 'mcp_call_tool', args: { tool: 'lvai_exec_state' }, ok: true, output: '{"ok":true}' }])
    assert.notEqual(dDomU.checks.domain, 'passed')

    // Domain failure detected from real error count.
    const dDomFail = inferVerificationDetails([{ tool: 'mcp_call_tool', args: { tool: 'lvai_error_list' }, ok: true, output: '{"ok":true,"errors":3}' }])
    assert.equal(dDomFail.checks.domain, 'failed')

    // Domain pass then a later MCP write -> the domain check goes stale.
    const dDomStale = inferVerificationDetails([
      { tool: 'mcp_call_tool', args: { tool: 'lvai_check_wiring' }, ok: true, output: '{"ok":true,"broken":0}' },
      { tool: 'mcp_call_tool', args: { tool: 'lvai_generate_vi' }, ok: true },
    ])
    assert.equal(dDomStale.revision, 1)
    assert.equal(dDomStale.domainChecks[0].status, 'stale')

    // Direct domain parser contract.
    assert.equal(parseMcpDomainCheck('labview.lvai_exec_state', true, '{"ok":true,"execState":1}').status, 'passed')
    assert.equal(parseMcpDomainCheck('lvai_check_wiring', true, '{"ok":true,"broken":2}').status, 'failed')
    assert.equal(parseMcpDomainCheck('lvai_error_list', true, '{"ok":true}').status, 'unconfirmed')

    // --- S4: text branch shares the classifier with full digit boundaries ---
    assert.equal(parseMcpDomainCheck('lvai_exec_state', true, 'ok: true, execState: 1, errors: 0').status, 'passed')
    assert.equal(parseMcpDomainCheck('lvai_exec_state', true, 'ok: true, execState: 0, errors: 0').status, 'failed')
    assert.equal(parseMcpDomainCheck('lvai_exec_state', true, 'ok: true, execState: 10, errors: 0').status, 'failed')
    assert.equal(parseMcpDomainCheck('lvai_check_wiring', true, 'ok: true, broken: 0').status, 'passed')
    assert.equal(parseMcpDomainCheck('lvai_check_wiring', true, 'ok: true, broken: 3').status, 'failed')

    // --- S1: domain checks participate in overall/stale and latest-per-target wins ---
    // (1) pure domain pass -> overall passed (no longer not_run)
    const s1a = inferVerificationDetails([{ tool: 'mcp_call_tool', args: { tool: 'lvai_exec_state' }, ok: true, output: '{"ok":true,"execState":1,"errors":0}' }])
    assert.equal(s1a.checks.domain, 'passed')
    assert.equal(s1a.overall, 'passed')
    // (2) command passed but domain failed -> overall failed (failed always wins)
    const s1b = inferVerificationDetails([
      run('node --test', true),
      { tool: 'mcp_call_tool', args: { tool: 'lvai_error_list' }, ok: true, output: '{"ok":true,"errors":3}' },
    ])
    assert.equal(s1b.checks.test, 'passed')
    assert.equal(s1b.checks.domain, 'failed')
    assert.equal(s1b.overall, 'failed')
    // (3) fail -> fix -> same-target re-check passed -> overall passed (latest supersedes old failure)
    const s1c = inferVerificationDetails([
      { tool: 'mcp_call_tool', args: { tool: 'lvai_exec_state', viPath: 'Main.vi' }, ok: true, output: '{"ok":true,"execState":0,"errors":2}' },
      { tool: 'mcp_call_tool', args: { tool: 'lvai_generate_vi', viPath: 'Main.vi' }, ok: true },
      { tool: 'mcp_call_tool', args: { tool: 'lvai_exec_state', viPath: 'Main.vi' }, ok: true, output: '{"ok":true,"execState":1,"errors":0}' },
    ])
    assert.equal(s1c.domainChecks.length, 1)
    assert.equal(s1c.checks.domain, 'passed')
    assert.equal(s1c.overall, 'passed')
    // (4) two different VIs (one pass, one fail) -> overall failed
    const s1d = inferVerificationDetails([
      { tool: 'mcp_call_tool', args: { tool: 'lvai_exec_state', viPath: 'A.vi' }, ok: true, output: '{"ok":true,"execState":1,"errors":0}' },
      { tool: 'mcp_call_tool', args: { tool: 'lvai_exec_state', viPath: 'B.vi' }, ok: true, output: '{"ok":true,"execState":0,"errors":1}' },
    ])
    assert.equal(s1d.domainChecks.length, 2)
    assert.equal(s1d.overall, 'failed')
    // unconfirmed-only domain is never reported as passed
    const s1e = inferVerificationDetails([{ tool: 'mcp_call_tool', args: { tool: 'lvai_exec_state' }, ok: true, output: '{"ok":true}' }])
    assert.equal(s1e.checks.domain, 'unconfirmed')
    assert.notEqual(s1e.overall, 'passed')
    // domain pass then a later MCP write -> overall stale
    const dDomStale2 = inferVerificationDetails([
      { tool: 'mcp_call_tool', args: { tool: 'lvai_check_wiring' }, ok: true, output: '{"ok":true,"broken":0}' },
      { tool: 'mcp_call_tool', args: { tool: 'lvai_generate_vi' }, ok: true },
    ])
    assert.equal(dDomStale2.overall, 'stale')
  })

  it('advisor scope: reviewedFiles count only for review category with a live revision match; scratch filtered', () => {
    const ws = '/ws/proj'
    const extScratch = path.join(os.tmpdir(), 'agy-v194-ext', 'brain', 'c', 'scratch', 'x.mjs')
    const scope = summarizeAdvisorReviewScope({
      cwd: ws,
      verificationDetails: { revision: 2 },
      advisorHistory: [
        { ok: true, category: 'review', reviewedFiles: [
          { path: 'src/a.js', revision: 2 },        // still valid
          { path: 'src/b.js', revision: 1 },        // stale (edited again) -> dropped
          { path: extScratch, revision: 2 },        // external scratch -> dropped
        ] },
        { ok: true, category: 'debugging', reviewedFiles: [{ path: 'src/c.js', revision: 2 }] }, // non-review -> dropped
        { ok: false, category: 'review', reviewedFiles: [{ path: 'src/d.js', revision: 2 }] },   // failed -> dropped
      ],
    })
    assert.deepEqual(scope.coveredFiles, ['src/a.js'])
    assert.ok(scope.categories.includes('review') && scope.categories.includes('debugging'))

    // Legacy coveredFiles (pre-v1.9.4) are still honored for review category (external scratch filtered).
    const legacy = summarizeAdvisorReviewScope({ cwd: ws, advisorHistory: [{ ok: true, category: 'review', coveredFiles: ['src/leg.js', extScratch] }] })
    assert.deepEqual(legacy.coveredFiles, ['src/leg.js'])
  })

  it('advisor fallback: strict ordered allowlist, skip cooling/weak, and NEVER downgrade to a weak worker', async () => {
    const env = makeTempEnv('agy-v194-adv-')
    fs.mkdirSync(env.workDir, { recursive: true })
    cleanups.push(() => fs.rmSync(env.dir, { recursive: true, force: true }))

    const calls = []
    let workerTurn = 0
    let lastToolOutput = ''
    const ctxExtScratch = path.join(os.tmpdir(), 'agy-v194-ctx-ext', 'brain', 'conv-1', 'scratch', 'x.mjs').replace(/\\/g, '/')
    const askArgs = JSON.stringify({ question: `review src/app.js and ${ctxExtScratch}`, category: 'review' })
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        calls.push(body.model)
        if (body.model === 'worker') {
          workerTurn++
          const lastTool = [...(body.messages || [])].reverse().find(m => m.role === 'tool')
          if (lastTool) lastToolOutput = String(lastTool.content || '')
          if (workerTurn === 1) {
            sseReply(res, {
              tool_calls: [{ index: 0, id: 'a1', type: 'function', function: { name: 'ask_advisor', arguments: askArgs } }],
            }, 'tool_calls')
            return
          }
          sseReply(res, { content: `worker done after advisor (${workerTurn})` })
          return
        }
        sseReply(res, { content: `advice from ${body.model}` })
      })
    })
    await listen(server)
    cleanups.push(() => new Promise(r => server.close(r)))
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`

    const now = Date.now()
    const advProviders = [{
      id: 'pA', name: 'A', protocol: 'openai', baseUrl, apiKey: 'k',
      models: ['worker', 'adv-primary', 'adv-cooling', 'adv-slow', 'adv-fast', 'codex/gpt-6.2-sol', 'glm-5.3-flash'],
    }]

    // --- Scenario 1: ordered allowlist ---
    // adv-primary + adv-cooling are cooling; adv-slow is faster-ignored even though adv-fast has better ewma.
    fs.writeFileSync(env.healthStore, JSON.stringify({
      'pA::adv-primary': { status: 'error', lastError: '429 quota', cooldownUntil: now + 120_000, cooldownKind: 'quota_exhausted' },
      'pA::adv-cooling': { status: 'error', lastError: '429 quota', cooldownUntil: now + 120_000, cooldownKind: 'quota_exhausted' },
      'pA::adv-slow': { status: 'ok', ewmaMs: 5000 },
      'pA::adv-fast': { status: 'ok', ewmaMs: 100 },
    }))
    workerTurn = 0
    calls.length = 0
    const rAllow = await runSupplierAgent({
      ref: 'pA::worker',
      advisorRef: 'pA::adv-primary',
      advisorFallbackPolicy: 'allowlist',
      advisorFallbackAllowlist: ['pA::adv-cooling', 'pA::adv-slow', 'pA::adv-fast'],
      autoFallback: false,
      task: 'ordered allowlist fallback',
      cwd: env.workDir,
      mode: 'read_only',
      mcpServers: [],
      providers: advProviders,
      sessionsDir: env.sessionsDir,
      healthStore: env.healthStore,
      auditLog: env.auditLog,
      retryBackoffsMs: [],
      maxAutoContinues: 0,
    })
    assert.equal(calls.includes('adv-fast'), false, 'must honor array order, not reorder by latency')
    assert.equal(calls.includes('adv-slow'), true, 'first healthy allowlisted model in order must be used')
    const sAllow = getAgentSession(rAllow.sessionId, { sessionsDir: env.sessionsDir })
    const hAllow = sAllow.advisorHistory[0]
    assert.equal(hAllow.fallbackUsed, true)
    assert.equal(hAllow.advisorRef, 'pA::adv-slow')
    assert.equal(hAllow.fallbackReason, 'cooling')
    assert.equal(hAllow.requestAttempts, 2, 'logical attempts include primary + fallback')
    assert.equal(hAllow.actualRequestAttempts, 1, 'only the real fallback request reached the network')
    assert.ok(Array.isArray(hAllow.skippedRefs) && hAllow.skippedRefs.some(s => s.ref === 'pA::adv-cooling' && s.reason === 'cooling'))
    assert.ok(hAllow.contextFiles.includes('src/app.js'))
    assert.equal(hAllow.contextFiles.some(f => f.includes('ctx-ext')), false, 'external scratch files must be filtered from contextFiles')
    // S3: a bare filename mentioned in the question (no attached code/diff) must NOT count as reviewed.
    assert.deepEqual(hAllow.reviewedFiles, [], 'verbal filename mention without code/diff evidence is not review coverage')

    // --- Scenario 2: never downgrade to a weak worker model ---
    // Provider pool deliberately has ONLY the worker, the (cooling) strong advisor, and a weak flash model.
    const weakProviders = [{
      id: 'pA', name: 'A', protocol: 'openai', baseUrl, apiKey: 'k',
      models: ['worker', 'codex/gpt-6.2-sol', 'glm-5.3-flash'],
    }]
    fs.writeFileSync(env.healthStore, JSON.stringify({
      'pA::codex/gpt-6.2-sol': { status: 'error', lastError: '429 quota', cooldownUntil: now + 120_000, cooldownKind: 'quota_exhausted' },
    }))
    workerTurn = 0
    calls.length = 0
    lastToolOutput = ''
    const rWeak = await runSupplierAgent({
      ref: 'pA::worker',
      advisorRef: 'pA::codex/gpt-6.2-sol',
      advisorFallbackPolicy: 'auto',
      autoFallback: false,
      task: 'never downgrade weak advisor',
      cwd: env.workDir,
      mode: 'read_only',
      mcpServers: [],
      providers: weakProviders,
      sessionsDir: env.sessionsDir,
      healthStore: env.healthStore,
      auditLog: env.auditLog,
      retryBackoffsMs: [],
      maxAutoContinues: 0,
    })
    assert.equal(calls.includes('glm-5.3-flash'), false, 'a weak/low-tier worker must never be promoted to strong advisor')
    const sWeak = getAgentSession(rWeak.sessionId, { sessionsDir: env.sessionsDir })
    assert.equal(sWeak.advisorHistory[0].ok, false)
    assert.equal(sWeak.advisorHistory[0].reasonCode, 'advisor_unavailable')
    assert.match(lastToolOutput, /advisor_unavailable/)

    // --- Scenario 3 (S5): an unlabelled ordinary model must NOT be auto-selected as strong advisor ---
    const generalProviders = [{
      id: 'pA', name: 'A', protocol: 'openai', baseUrl, apiKey: 'k',
      models: ['worker', 'codex/gpt-6.2-sol', 'general-model'],
    }]
    fs.writeFileSync(env.healthStore, JSON.stringify({
      'pA::codex/gpt-6.2-sol': { status: 'error', lastError: '429 quota', cooldownUntil: now + 120_000, cooldownKind: 'quota_exhausted' },
    }))
    workerTurn = 0
    calls.length = 0
    lastToolOutput = ''
    const rGeneral = await runSupplierAgent({
      ref: 'pA::worker',
      advisorRef: 'pA::codex/gpt-6.2-sol',
      advisorFallbackPolicy: 'auto',
      autoFallback: false,
      task: 'never auto-select unqualified general model',
      cwd: env.workDir,
      mode: 'read_only',
      mcpServers: [],
      providers: generalProviders,
      sessionsDir: env.sessionsDir,
      healthStore: env.healthStore,
      auditLog: env.auditLog,
      retryBackoffsMs: [],
      maxAutoContinues: 0,
    })
    assert.equal(calls.includes('general-model'), false, 'unqualified ordinary model must not be chosen as strong advisor')
    const sGeneral = getAgentSession(rGeneral.sessionId, { sessionsDir: env.sessionsDir })
    assert.equal(sGeneral.advisorHistory[0].ok, false)
    assert.equal(sGeneral.advisorHistory[0].reasonCode, 'advisor_unavailable')
  })

  it('business filesModified excludes EXTERNAL scratch helpers while a passing test stays non-stale', async () => {
    const env = makeTempEnv('agy-v194-scratch-')
    fs.mkdirSync(path.join(env.workDir, 'tools'), { recursive: true })
    fs.writeFileSync(path.join(env.workDir, 'tools', 'test-ok.cjs'), 'console.log("all good"); process.exit(0);\n', 'utf8')
    const extScratchDir = path.join(os.tmpdir(), `agy-v194-ext-${process.pid}`)
    const extScratch = path.join(extScratchDir, 'brain', 'conv-1', 'scratch', 'analyze.mjs').replace(/\\/g, '/')
    cleanups.push(() => fs.rmSync(env.dir, { recursive: true, force: true }))
    cleanups.push(() => fs.rmSync(extScratchDir, { recursive: true, force: true }))

    let workerTurn = 0
    const writeArgs = JSON.stringify({ path: extScratch, content: '// temp analysis script' })
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (body.model !== 'worker') { sseReply(res, { content: 'n/a' }); return }
        workerTurn++
        if (workerTurn === 1) {
          sseReply(res, { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'run_command', arguments: '{"command":"node tools/test-ok.cjs"}' } }] }, 'tool_calls')
          return
        }
        if (workerTurn === 2) {
          sseReply(res, { tool_calls: [{ index: 0, id: 'c2', type: 'function', function: { name: 'write_file', arguments: writeArgs } }] }, 'tool_calls')
          return
        }
        sseReply(res, { content: 'Business changes done and tests passed.' })
      })
    })
    await listen(server)
    cleanups.push(() => new Promise(r => server.close(r)))
    const providers = [{ id: 'pA', name: 'A', protocol: 'openai', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'k', models: ['worker'] }]

    const result = await runSupplierAgent({
      ref: 'pA::worker',
      task: 'run test then write external scratch',
      cwd: env.workDir,
      mode: 'workspace_write',
      allowCommands: true,
      allowExternalPaths: true,
      advisorRef: 'none',
      autoFallback: false,
      mcpServers: [],
      providers,
      sessionsDir: env.sessionsDir,
      healthStore: env.healthStore,
      auditLog: env.auditLog,
      retryBackoffsMs: [],
      maxAutoContinues: 0,
    })
    assert.equal(result.filesModified.some(f => f.includes('analyze.mjs')), false, 'external scratch helper must not appear in business filesModified')
    assert.equal(result.verification.checks.test, 'passed')
    assert.equal(result.verification.overall, 'passed', 'external scratch write must not falsely stale the passing test')
  })

  it('blank wrap_up summary triggers exactly ONE bounded retry; still-blank becomes incomplete/wrap_up_summary_failed', async () => {
    const env = makeTempEnv('agy-v194-wrap-')
    fs.mkdirSync(env.sessionsDir, { recursive: true })
    fs.mkdirSync(env.workDir, { recursive: true })
    cleanups.push(() => fs.rmSync(env.dir, { recursive: true, force: true }))

    let mode = 'retry_ok'
    let wrapCalls = 0
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        wrapCalls++
        if (mode === 'retry_ok' && wrapCalls >= 2) {
          sseReply(res, { content: '补交成功：已完成全部工作并记录验证结果。' })
          return
        }
        // blank / empty wrap summary (single packet failure)
        sseReply(res, { content: '' })
      })
    })
    await listen(server)
    cleanups.push(() => new Promise(r => server.close(r)))
    const providers = [{ id: 'pA', name: 'A', protocol: 'openai', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'k', models: ['worker'] }]

    const runWithWrapInbox = async sessionId => {
      fs.writeFileSync(
        path.join(env.sessionsDir, `${sessionId}.inbox.jsonl`),
        `${JSON.stringify({ messageId: 'm_wrap_1', message: '请立即收尾并给出最终报告。', priority: 'wrap_up' })}\n`,
        'utf8',
      )
      return runSupplierAgent({
        ref: 'pA::worker',
        sessionId,
        task: 'wrap retry test',
        cwd: env.workDir,
        mode: 'read_only',
        advisorRef: 'none',
        autoFallback: false,
        maxTurns: 5,
        mcpServers: [],
        providers,
        sessionsDir: env.sessionsDir,
        healthStore: env.healthStore,
        auditLog: env.auditLog,
        retryBackoffsMs: [],
        maxAutoContinues: 0,
      })
    }

    // Retry succeeds -> completed
    mode = 'retry_ok'
    wrapCalls = 0
    const ok = await runWithWrapInbox('sa_wrap194_ok')
    assert.equal(wrapCalls, 2, 'only ONE bounded retry (2 total summary calls)')
    assert.equal(ok.status, 'completed')
    assert.equal(ok.stopReason, 'wrap_up_message')
    assert.equal(ok.summaryStatus, 'ok')
    assert.match(ok.answer, /补交成功/)

    // Retry still blank -> incomplete + wrap_up_summary_failed, and still only ONE retry
    mode = 'retry_blank'
    wrapCalls = 0
    const blank = await runWithWrapInbox('sa_wrap194_blank')
    assert.equal(wrapCalls, 2, 'must not retry more than once')
    assert.equal(blank.status, 'incomplete')
    assert.equal(blank.stopReason, 'wrap_up_summary_failed')
    assert.equal(blank.summaryStatus, 'failed')
    assert.match(blank.answer, /补交/)
  })

  it('startSupplierAgent immediate receipt carries full advisor status (incl. disabled reason)', async () => {
    const env = makeTempEnv('agy-v194-start-')
    fs.mkdirSync(env.workDir, { recursive: true })
    cleanups.push(() => fs.rmSync(env.dir, { recursive: true, force: true }))
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        JSON.parse(Buffer.concat(chunks).toString('utf8'))
        sseReply(res, { content: 'worker final answer' })
      })
    })
    await listen(server)
    cleanups.push(() => new Promise(r => server.close(r)))
    const providers = [{
      id: 'pA', name: 'A', protocol: 'openai', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'k',
      models: ['worker', 'adv-good', 'codex/gpt-6.2-sol', 'codex/gpt-6.3-astra'],
    }]
    const base = {
      task: 'start receipt',
      cwd: env.workDir,
      mode: 'read_only',
      mcpServers: [],
      providers,
      sessionsDir: env.sessionsDir,
      healthStore: env.healthStore,
      auditLog: env.auditLog,
    }

    // same_as_worker
    const sameWorker = await startSupplierAgent({ ...base, ref: 'pA::worker', advisorRef: 'pA::worker' })
    assert.equal(sameWorker.advisorEnabled, false)
    assert.equal(sameWorker.advisorDisabledReason, 'same_as_worker')
    assert.ok('advisorSource' in sameWorker)
    assert.equal(typeof sameWorker.advisorMaxUses, 'number')
    assert.ok('advisorFallbackPolicy' in sameWorker, 'start receipt must expose advisorFallbackPolicy')

    // same_quota_group
    const sameGroup = await startSupplierAgent({ ...base, ref: 'pA::codex/gpt-6.2-sol', advisorRef: 'pA::codex/gpt-6.3-astra' })
    assert.equal(sameGroup.advisorEnabled, false)
    assert.equal(sameGroup.advisorDisabledReason, 'same_quota_group')

    // enabled
    const enabled = await startSupplierAgent({ ...base, ref: 'pA::worker', advisorRef: 'pA::adv-good' })
    assert.equal(enabled.advisorEnabled, true)
    assert.equal(enabled.advisorRef, 'pA::adv-good')
    assert.ok('advisorFallbackPolicy' in enabled)

    await waitSupplierAgents({
      sessionIds: [sameWorker.sessionId, sameGroup.sessionId, enabled.sessionId],
      waitAll: true,
      timeoutMs: 8000,
      sessionsDir: env.sessionsDir,
    })
  })

  it('reviewedFiles require substantive code/diff evidence (verbal mention alone is not coverage) and stale on later edit', async () => {
    const env = makeTempEnv('agy-v194-review-')
    fs.mkdirSync(env.workDir, { recursive: true })
    cleanups.push(() => fs.rmSync(env.dir, { recursive: true, force: true }))

    let scenario = 'verbal'
    let workerTurn = 0
    const diffCtx = 'diff --git a/src/app.js b/src/app.js\n@@ -1,2 +1,4 @@\n+import { login } from "src/auth.js"\n const a = 1\n+const b = 2\n'
    const longProseCtx = 'Please look carefully at the architecture around src/auth.js because we recently refactored the session flow and want to make sure the retry backoff and error handling remain solid across multiple user accounts and network drops without introducing regressions.'
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (body.model !== 'worker') { sseReply(res, { content: 'advisor review advice' }); return }
        workerTurn++
        const askArgs = scenario === 'verbal'
          ? JSON.stringify({ question: 'Please review src/app.js', category: 'review' })
          : (scenario === 'prose'
            ? JSON.stringify({ question: 'Please review auth', context: longProseCtx, category: 'review' })
            : JSON.stringify({ question: 'Please review this change', context: diffCtx, category: 'review' }))
        if (workerTurn === 1) {
          sseReply(res, { tool_calls: [{ index: 0, id: 'r1', type: 'function', function: { name: 'ask_advisor', arguments: askArgs } }] }, 'tool_calls')
          return
        }
        if (scenario === 'diff_then_edit' && workerTurn === 2) {
          sseReply(res, { tool_calls: [{ index: 0, id: 'r2', type: 'function', function: { name: 'write_file', arguments: '{"path":"src/app.js","content":"const a = 1\\nconst b = 2\\n"}' } }] }, 'tool_calls')
          return
        }
        sseReply(res, { content: 'worker finished' })
      })
    })
    await listen(server)
    cleanups.push(() => new Promise(r => server.close(r)))
    const providers = [{
      id: 'pA', name: 'A', protocol: 'openai', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'k',
      models: ['worker', 'gpt-6.2-sol'],
    }]
    const runOne = sessionId => runSupplierAgent({
      ref: 'pA::worker',
      sessionId,
      advisorRef: 'pA::gpt-6.2-sol',
      autoFallback: false,
      task: 'review evidence test',
      cwd: env.workDir,
      mode: 'workspace_write',
      mcpServers: [],
      providers,
      sessionsDir: env.sessionsDir,
      healthStore: env.healthStore,
      auditLog: env.auditLog,
      retryBackoffsMs: [],
      maxAutoContinues: 0,
    })

    // A. Verbal filename mention only -> contextFiles records it, reviewedFiles MUST be empty.
    scenario = 'verbal'; workerTurn = 0
    const rA = await runOne('sa_review_verbal')
    const sA = getAgentSession(rA.sessionId, { sessionsDir: env.sessionsDir })
    assert.ok(sA.advisorHistory[0].contextFiles.includes('src/app.js'))
    assert.deepEqual(sA.advisorHistory[0].reviewedFiles, [], 'verbal mention without code/diff is not review coverage')
    assert.deepEqual(summarizeAdvisorReviewScope(sA).coveredFiles, [])

    // A2. S3-R1: Long natural-language prose (>=160 chars) mentioning src/auth.js without code/diff -> NOT coverage.
    scenario = 'prose'; workerTurn = 0
    const rP = await runOne('sa_review_prose')
    const sP = getAgentSession(rP.sessionId, { sessionsDir: env.sessionsDir })
    assert.ok(sP.advisorHistory[0].contextFiles.includes('src/auth.js'))
    assert.deepEqual(sP.advisorHistory[0].reviewedFiles, [], 'long prose without code/diff must NOT generate reviewedFiles')
    assert.deepEqual(summarizeAdvisorReviewScope(sP).coveredFiles, [])

    // B. Substantive diff attached -> reviewedFiles contains ONLY src/app.js (NOT imported src/auth.js, NOT a/src/app.js).
    scenario = 'diff'; workerTurn = 0
    const rB = await runOne('sa_review_diff')
    const sB = getAgentSession(rB.sessionId, { sessionsDir: env.sessionsDir })
    assert.deepEqual(sB.advisorHistory[0].reviewedFiles.map(rf => rf.path), ['src/app.js'])
    assert.deepEqual(summarizeAdvisorReviewScope(sB).coveredFiles, ['src/app.js'])

    // C. Diff reviewed, then the business file is edited again -> review coverage invalidated.
    scenario = 'diff_then_edit'; workerTurn = 0
    const rC = await runOne('sa_review_stale')
    const sC = getAgentSession(rC.sessionId, { sessionsDir: env.sessionsDir })
    assert.equal(sC.advisorHistory[0].reviewedFiles[0].revision, 0)
    assert.equal(sC.verificationDetails.revision, 1)
    // S2: env.workDir lives under os.tmpdir(); a real business edit inside it MUST stay in filesModified.
    assert.ok(rC.filesModified.includes('src/app.js'), 'business file in a tmp-based workspace must remain in filesModified')
    assert.equal(summarizeAdvisorReviewScope(sC).coveredFiles.includes('src/app.js'), false, 'review invalidated after later edit')
  })

  it('S1-R1 / S2-R1 / S4-R1: unconfirmed never clears failed, scratch-hosted workspace keeps parity, mixed ok/success false wins', () => {
    // S1-R1: Same-target same-revision explicit failed followed by unconfirmed must remain failed (never pass).
    const dUnconfAfterFail = inferVerificationDetails([
      { tool: 'run_command', args: { command: 'node --test' }, ok: true },
      { tool: 'mcp_call_tool', args: { tool: 'lvai_error_list', viPath: 'Main.vi' }, ok: true, output: '{"ok":true,"errors":3}' },
      { tool: 'mcp_call_tool', args: { tool: 'lvai_error_list', viPath: 'Main.vi' }, ok: true, output: '{"ok":true}' },
    ])
    assert.equal(dUnconfAfterFail.checks.domain, 'failed')
    assert.equal(dUnconfAfterFail.overall, 'failed')

    // S2-R1: Workspace located inside Antigravity scratch treats absolute & relative in-workspace paths identically (false).
    const scratchWs = 'C:/Users/u/.gemini/antigravity/brain/conv-1/scratch/repo'
    assert.equal(isScratchArtifactPath(`${scratchWs}/src/app.js`, scratchWs), false)
    assert.equal(isScratchArtifactPath('src/app.js', scratchWs), false)
    assert.equal(isScratchArtifactPath('C:/Users/u/.gemini/antigravity/brain/conv-1/scratch/outside.py', scratchWs), true)

    // S4-R1: Explicit false wins when wrapper mixes ok:true + success:false (or ok:false + success:true).
    assert.equal(parseMcpDomainCheck('lvai_error_list', true, '{"ok":true,"success":false,"errors":0}').status, 'failed')
    assert.equal(parseMcpDomainCheck('lvai_error_list', true, '{"ok":false,"success":true,"errors":0}').status, 'failed')
  })

  it('worker autoFallback re-evaluates advisor same_as_worker conflict against the new model', async () => {
    const env = makeTempEnv('agy-v194-fb-')
    fs.mkdirSync(env.workDir, { recursive: true })
    cleanups.push(() => fs.rmSync(env.dir, { recursive: true, force: true }))
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (body.model === 'flaky') {
          res.writeHead(503, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { code: 503, message: 'no_available_account overloaded' } }))
          return
        }
        sseReply(res, { content: 'recovered on fallback model' })
      })
    })
    await listen(server)
    cleanups.push(() => new Promise(r => server.close(r)))
    const providers = [{
      id: 'pA', name: 'A', protocol: 'openai', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'k',
      models: ['flaky', 'codex/gpt-6.2-sol'],
    }]
    const res = await runSupplierAgent({
      ref: 'pA::flaky',
      advisorRef: 'pA::codex/gpt-6.2-sol',
      autoFallback: true,
      task: 'autoFallback advisor re-eval',
      cwd: env.workDir,
      mode: 'read_only',
      mcpServers: [],
      providers,
      sessionsDir: env.sessionsDir,
      healthStore: env.healthStore,
      auditLog: env.auditLog,
      retryBackoffsMs: [],
      maxAutoContinues: 0,
    })
    assert.equal(res.fallbackFrom, 'pA::flaky')
    assert.equal(res.ref, 'pA::codex/gpt-6.2-sol')
    const s = getAgentSession(res.sessionId, { sessionsDir: env.sessionsDir })
    assert.equal(s.advisorEnabled, false, 'advisor must be disabled after the worker fell back onto the advisor model')
    assert.equal(s.advisorDisabledReason, 'same_as_worker')
  })

  it('supplier_agent_wait merges mixed waiting_advisor + incomplete hints into one nextAction', async () => {
    const env = makeTempEnv('agy-v194-wait-')
    fs.mkdirSync(env.sessionsDir, { recursive: true })
    cleanups.push(() => fs.rmSync(env.dir, { recursive: true, force: true }))
    const now = Date.now()

    fs.writeFileSync(path.join(env.sessionsDir, 'sa_wait_adv.json'), JSON.stringify({
      id: 'sa_wait_adv', status: 'waiting_advisor', ownerPid: process.pid,
      ref: 'pA::worker', mode: 'read_only', cwd: env.workDir, protocol: 'openai',
      currentTurn: 1, modelTurns: 1, toolTrace: [],
      advisorRequest: { question: '需要主代理拍板 A 还是 B？', urgency: 'decision', requestedAt: now },
      lastAnswer: '等待主代理答复', createdAt: now - 5000, updatedAt: now,
    }))
    fs.writeFileSync(path.join(env.sessionsDir, 'sa_inc.json'), JSON.stringify({
      id: 'sa_inc', status: 'incomplete', ownerPid: process.pid,
      ref: 'pA::worker', mode: 'read_only', cwd: env.workDir, protocol: 'openai',
      currentTurn: 2, modelTurns: 2, toolTrace: [], summaryStatus: 'failed',
      lastAnswer: '', createdAt: now - 5000, updatedAt: now,
    }))

    const client = createMcpClient({
      AGY_SUPPLIER_SESSIONS_DIR: env.sessionsDir,
      AGY_SUPPLIER_DATA_DIR: path.join(env.dir, 'data'),
      AGY_SUPPLIER_LOCAL_STORE: path.join(env.dir, 'local.json'),
      AGY_SUPPLIER_SHARED_STORE: path.join(env.dir, 'shared-missing.json'),
    })
    cleanups.push(() => client.close())
    await client.request('initialize', { protocolVersion: '2024-11-05' })
    const resp = await client.request('tools/call', {
      name: 'supplier_agent_wait',
      arguments: { sessionIds: ['sa_wait_adv', 'sa_inc'], waitAll: true, timeoutMs: 1500 },
    })
    const data = JSON.parse(resp.result.content[0].text)
    assert.ok(Array.isArray(data.waitingAdvisorIds) && data.waitingAdvisorIds.includes('sa_wait_adv'))
    assert.ok(Array.isArray(data.incompleteIds) && data.incompleteIds.includes('sa_inc'))
    assert.equal(typeof data.nextAction, 'string')
    assert.match(data.nextAction, /waiting_advisor/)
    assert.match(data.nextAction, /incomplete/)
  })
})

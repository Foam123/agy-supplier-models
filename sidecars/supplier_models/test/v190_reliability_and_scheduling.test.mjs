import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  buildVerificationId,
  clearMemorySessionsForTest,
  continueSupplierAgent,
  detectMalformedFinalAnswer,
  getAgentSession,
  inferVerificationDetails,
  inferVerificationStatus,
  mergeSupplierAgentWorktree,
  pauseAndSummarizeSupplierAgent,
  resolveAdvisorConfig,
  runSupplierAgent,
  sendSupplierAgentMessage,
  startSupplierAgent,
  summarizeWorkerDiagnostics,
  waitSupplierAgents,
} from '../agent.mjs'
import {
  getEffectiveHealthEntry,
  isCoolingDown,
  loadHealthStore,
  parseCooldownInfo,
  parseCooldownUntil,
  pickFallbackModel,
  recordFailure,
  recordTaskOutcome,
  summarizeHealthTelemetry,
} from '../health.mjs'

function sseReply(res, delta, finishReason = 'stop') {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`)
  res.end('data: [DONE]\n\n')
}

function makeTempEnv(prefix = 'agy-v190-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  return {
    dir,
    sessionsDir: path.join(dir, 'sessions'),
    healthStore: path.join(dir, 'health.json'),
    auditLog: path.join(dir, 'audit.jsonl'),
    workDir: path.join(dir, 'work'),
  }
}

describe('v1.9.0 reliability, token optimization, in-flight messaging, and quota scheduling', () => {
  const cleanups = []

  afterEach(async () => {
    clearMemorySessionsForTest()
    while (cleanups.length) {
      const fn = cleanups.pop()
      try { await fn() } catch {}
    }
  })

  it('detects malformed final answers without false positives on code-quoted DSML and infers verification status', () => {
    assert.equal(detectMalformedFinalAnswer('').malformed, true)
    assert.equal(detectMalformedFinalAnswer('   \n  ').reason, 'empty_answer')
    assert.equal(
      detectMalformedFinalAnswer('<｜DSML｜ calls>\n<｜DSML｜ invoke name="list_dir">\n</｜DSML｜ invoke>\n</｜DSML｜ calls>').reason,
      'raw_tool_markup',
    )
    assert.equal(
      detectMalformedFinalAnswer('<tool_call>{"name":"read_file"}</tool_call>').reason,
      'raw_tool_markup',
    )
    // Legitimate code review discussing DSML markup inside prose / code blocks must NOT false-positive.
    assert.equal(
      detectMalformedFinalAnswer('在 `agent.mjs` 中修复了模型输出 `<｜DSML｜ calls>` 原始标签时误判完成的问题，并补充了单测验证。').malformed,
      false,
    )
    assert.equal(detectMalformedFinalAnswer('OK').malformed, false)

    assert.equal(inferVerificationStatus([]), 'not_run')
    assert.equal(inferVerificationStatus([{ tool: 'run_command', args: { command: 'node --test' }, ok: true }]), 'passed')
    assert.equal(inferVerificationStatus([
      { tool: 'run_command', args: { command: 'node --test' }, ok: true },
      { tool: 'run_command', args: { command: 'pytest -q' }, ok: false },
    ]), 'failed')
  })

  it('prevents false completed on soft-timeout summary failure & raw DSML, preserves uncompacted context, and recovers via continue', async () => {
    const env = makeTempEnv('agy-v190-false-complete-')
    fs.mkdirSync(env.workDir, { recursive: true })
    fs.writeFileSync(path.join(env.workDir, 'a.txt'), 'hello world\n', 'utf8')
    cleanups.push(() => fs.rmSync(env.dir, { recursive: true, force: true }))

    let mode = 'soft_fail'
    let reqCount = 0
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', async () => {
        reqCount++
        if (mode === 'soft_fail') {
          if (reqCount === 1) {
            await new Promise(r => setTimeout(r, 2650))
            sseReply(res, {
              content: 'Still applying the fix.',
              tool_calls: [{ index: 0, id: 'tc1', type: 'function', function: { name: 'list_dir', arguments: '{"path":"."}' } }],
            }, 'tool_calls')
            return
          }
          if (reqCount === 2) {
            // Soft-timeout wrap-up fails with HTTP 400
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: { message: 'Summary temporarily unavailable' } }))
            return
          }
          // Continue recovery succeeds
          sseReply(res, { content: 'Recovered full summary: inspected a.txt and verified directory contents.' })
          return
        }
        if (mode === 'dsml_auto_recover') {
          if (reqCount === 1) {
            sseReply(res, { content: '<｜DSML｜ calls>\n<｜DSML｜ invoke name="list_dir">\n</｜DSML｜ invoke>\n</｜DSML｜ calls>' })
            return
          }
          sseReply(res, { content: '自动补交后的有效完整交付报告。' })
          return
        }
        // Always returns raw DSML even on recovery
        sseReply(res, { content: '<｜DSML｜ calls><｜DSML｜ invoke name="list_dir"/></｜DSML｜ calls>' })
      })
    })
    await new Promise(r => server.listen(0, '127.0.0.1', r))
    cleanups.push(() => new Promise(r => server.close(r)))
    const providers = [{
      id: 'mock',
      name: 'Mock',
      protocol: 'openai',
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      apiKey: 'sk-test',
      models: ['worker'],
    }]

    // 1. Soft-timeout wrap-up fails -> MUST be incomplete, NOT completed with prior progress text!
    const r1 = await runSupplierAgent({
      ref: 'mock::worker',
      task: 'Inspect workdir',
      cwd: env.workDir,
      mode: 'read_only',
      allowWeb: false,
      advisorRef: 'none',
      autoFallback: false,
      mcpServers: [],
      timeoutMs: 5000,
      softWrapReserveMs: 2500,
      retryBackoffsMs: [],
      maxAutoContinues: 0,
      providers,
      sessionsDir: env.sessionsDir,
      healthStore: env.healthStore,
      auditLog: env.auditLog,
    })
    assert.equal(r1.status, 'incomplete')
    assert.equal(r1.summaryStatus, 'failed')
    assert.equal(r1.deliveryQuality, 'incomplete')
    assert.notEqual(r1.answer, 'Still applying the fix.')
    // Verify context was NOT prematurely archived/compacted
    const diskRaw = JSON.parse(fs.readFileSync(path.join(env.sessionsDir, `${r1.sessionId}.json`), 'utf8'))
    assert.equal(diskRaw.status, 'incomplete')
    assert.equal(diskRaw.preserveContextForSummary, true)
    assert.ok(Array.isArray(diskRaw.protocolMessages) && diskRaw.protocolMessages.length >= 3)

    // Continue with disableTools recovers cleanly into completed
    const recovered = await continueSupplierAgent({
      sessionId: r1.sessionId,
      prompt: '请补交最终报告',
      disableTools: true,
      providers,
      sessionsDir: env.sessionsDir,
      healthStore: env.healthStore,
      auditLog: env.auditLog,
    })
    assert.equal(recovered.status, 'completed')
    assert.match(recovered.answer, /Recovered full summary/)

    // 2. Raw DSML triggers 1 automatic no-tool recovery turn -> succeeds cleanly
    mode = 'dsml_auto_recover'
    reqCount = 0
    const r2 = await runSupplierAgent({
      ref: 'mock::worker',
      task: 'Check files',
      cwd: env.workDir,
      mode: 'read_only',
      allowWeb: false,
      advisorRef: 'none',
      autoFallback: false,
      mcpServers: [],
      providers,
      sessionsDir: env.sessionsDir,
      healthStore: env.healthStore,
      auditLog: env.auditLog,
    })
    assert.equal(reqCount, 2)
    assert.equal(r2.status, 'completed')
    assert.match(r2.answer, /自动补交后/)

    // 3. Persistent raw DSML even after recovery -> incomplete, never completed
    mode = 'dsml_always'
    reqCount = 0
    const r3 = await runSupplierAgent({
      ref: 'mock::worker',
      task: 'Check files',
      cwd: env.workDir,
      mode: 'read_only',
      allowWeb: false,
      advisorRef: 'none',
      autoFallback: false,
      mcpServers: [],
      providers,
      sessionsDir: env.sessionsDir,
      healthStore: env.healthStore,
      auditLog: env.auditLog,
    })
    assert.equal(r3.status, 'incomplete')
    assert.equal(r3.stopReason, 'raw_tool_markup')
  })

  it('handles pause-and-summarize with single owning-process summary, preserves uncompacted early context, prevents duplicate triggers, and reports busy cross-process honestly', async () => {
    const env = makeTempEnv('agy-v190-pause-sum-')
    fs.mkdirSync(env.workDir, { recursive: true })
    const largeMarker = 'UNIQUE_EARLY_EVIDENCE_' + 'X'.repeat(800)
    fs.writeFileSync(path.join(env.workDir, 'evidence.txt'), largeMarker, 'utf8')
    cleanups.push(() => fs.rmSync(env.dir, { recursive: true, force: true }))

    let callNum = 0
    let summaryCalls = 0
    let seenLargeMarkerInSummary = false
    let openSlowRes = null
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        callNum++
        if (callNum === 1) {
          sseReply(res, {
            tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"evidence.txt"}' } }],
          }, 'tool_calls')
          return
        }
        if (body.tools && body.tools.length > 0) {
          // Turn 2: slow open stream waiting for pause-and-summarize
          openSlowRes = res
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: 'thinking...' }, finish_reason: null }] })}\n\n`)
          res.flushHeaders?.()
          return
        }
        // Summary turn (tools omitted / empty)
        summaryCalls++
        const serialized = JSON.stringify(body.messages || [])
        seenLargeMarkerInSummary = serialized.includes(largeMarker)
        sseReply(res, { content: '阶段性总结：已完整读取 evidence.txt 并保留全部早期上下文。' })
      })
    })
    await new Promise(r => server.listen(0, '127.0.0.1', r))
    cleanups.push(() => {
      try { openSlowRes?.end() } catch {}
      return new Promise(r => server.close(r))
    })
    const providers = [{
      id: 'mock',
      name: 'Mock',
      protocol: 'openai',
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      apiKey: 'sk-test',
      models: ['worker'],
    }]

    const started = await startSupplierAgent({
      ref: 'mock::worker',
      task: 'Read evidence.txt then analyze deeply',
      cwd: env.workDir,
      mode: 'read_only',
      allowWeb: false,
      advisorRef: 'none',
      autoFallback: false,
      mcpServers: [],
      providers,
      sessionsDir: env.sessionsDir,
      healthStore: env.healthStore,
      auditLog: env.auditLog,
    })

    // Wait until turn 2 stream is open
    const deadline = Date.now() + 3000
    while (callNum < 2 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 30))
    }
    assert.equal(callNum, 2)

    // Fire pause-and-summarize twice concurrently to verify single summary execution & idempotency
    const [p1, p2] = await Promise.all([
      pauseAndSummarizeSupplierAgent(started.sessionId, {
        requestId: 'req_once',
        async: false,
        providers,
        sessionsDir: env.sessionsDir,
        healthStore: env.healthStore,
        auditLog: env.auditLog,
      }),
      pauseAndSummarizeSupplierAgent(started.sessionId, {
        requestId: 'req_once',
        async: false,
        providers,
        sessionsDir: env.sessionsDir,
        healthStore: env.healthStore,
        auditLog: env.auditLog,
      }),
    ])
    assert.equal(summaryCalls, 1, 'pause-and-summarize must only trigger one summary call')
    assert.equal(seenLargeMarkerInSummary, true, 'early tool output must NOT be archived/truncated before summarizing')
    assert.equal(p1.ok, true)
    assert.equal(p1.status, 'completed')
    assert.match(p1.answer, /阶段性总结/)
    assert.equal(p2.ok, true)
    assert.equal(p2.status, 'completed')

    // Calling pause-and-summarize on an already-completed worker preserves existing answer
    const p3 = await pauseAndSummarizeSupplierAgent(started.sessionId, {
      providers,
      sessionsDir: env.sessionsDir,
      healthStore: env.healthStore,
      auditLog: env.auditLog,
    })
    assert.equal(p3.alreadyCompleted, true)
    assert.equal(summaryCalls, 1)

    // Cross-process unresponsive running session returns honest pending diagnostic instead of ok:true + crash
    fs.mkdirSync(env.sessionsDir, { recursive: true })
    fs.writeFileSync(path.join(env.sessionsDir, 'sa_remote_busy.json'), JSON.stringify({
      id: 'sa_remote_busy',
      status: 'running',
      ownerPid: process.pid, // alive PID, not in runningTasks -> simulates another live process
      runEpoch: 2,
      ref: 'mock::worker',
      mode: 'read_only',
      cwd: env.workDir,
      protocol: 'openai',
      toolTrace: [],
      protocolMessages: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }))
    const remoteRes = await pauseAndSummarizeSupplierAgent('sa_remote_busy', {
      waitForAckMs: 250,
      providers,
      sessionsDir: env.sessionsDir,
      healthStore: env.healthStore,
      auditLog: env.auditLog,
    })
    assert.equal(remoteRes.ok, false)
    assert.equal(remoteRes.pending, true)
    assert.equal(remoteRes.blocker, 'owning_process_busy')
  })

  it('delivers in-flight messages with receipts and supports priority=wrap_up smooth completion', async () => {
    const env = makeTempEnv('agy-v190-msg-')
    fs.mkdirSync(env.workDir, { recursive: true })
    fs.writeFileSync(path.join(env.workDir, 'doc.txt'), 'content', 'utf8')
    cleanups.push(() => fs.rmSync(env.dir, { recursive: true, force: true }))

    let turn = 0
    const seenMessages = []
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        seenMessages.push(JSON.stringify(body.messages || []))
        turn++
        if (turn === 1) {
          await new Promise(r => setTimeout(r, 150))
          sseReply(res, {
            tool_calls: [{ index: 0, id: 't1', type: 'function', function: { name: 'read_file', arguments: '{"path":"doc.txt"}' } }],
          }, 'tool_calls')
          return
        }
        if (turn === 2 && body.tools && body.tools.length > 0) {
          await new Promise(r => setTimeout(r, 150))
          sseReply(res, {
            tool_calls: [{ index: 0, id: 't2', type: 'function', function: { name: 'list_dir', arguments: '{"path":"."}' } }],
          }, 'tool_calls')
          return
        }
        // Summary / wrap_up turn (tools=[])
        sseReply(res, { content: '已按运行中指令收尾，交付最终调研报告。' })
      })
    })
    await new Promise(r => server.listen(0, '127.0.0.1', r))
    cleanups.push(() => new Promise(r => server.close(r)))
    const providers = [{
      id: 'mock',
      name: 'Mock',
      protocol: 'openai',
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      apiKey: 'sk-test',
      models: ['worker'],
    }]

    const started = await startSupplierAgent({
      ref: 'mock::worker',
      task: 'Inspect doc.txt',
      cwd: env.workDir,
      mode: 'read_only',
      allowWeb: false,
      advisorRef: 'none',
      autoFallback: false,
      mcpServers: [],
      providers,
      sessionsDir: env.sessionsDir,
      healthStore: env.healthStore,
      auditLog: env.auditLog,
    })

    // Send high-priority guidance while turn 1 is in flight
    const m1 = sendSupplierAgentMessage(started.sessionId, {
      message: '重点关注 doc.txt 的格式约束',
      priority: 'high',
      sessionsDir: env.sessionsDir,
    })
    assert.equal(m1.ok, true)
    assert.equal(m1.priority, 'high')

    // Wait briefly until turn 2 starts, then send wrap_up
    const t0 = Date.now()
    while (turn < 2 && Date.now() - t0 < 2000) {
      await new Promise(r => setTimeout(r, 30))
    }
    const m2 = sendSupplierAgentMessage(started.sessionId, {
      message: '资料已足够，停止搜索并直接整理最终报告。',
      priority: 'wrap_up',
      sessionsDir: env.sessionsDir,
    })
    assert.equal(m2.ok, true)
    assert.equal(m2.priority, 'wrap_up')

    const waited = await waitSupplierAgents({
      sessionIds: [started.sessionId],
      waitAll: true,
      timeoutMs: 5000,
      sessionsDir: env.sessionsDir,
    })
    const item = waited.results[0]
    assert.equal(item.status, 'completed')
    assert.equal(item.stopReason, 'wrap_up_message')
    assert.match(item.answer, /已按运行中指令收尾/)
    assert.ok(item.ackedMessages?.some(r => r.messageId === m1.messageId))
    assert.ok(item.ackedMessages?.some(r => r.messageId === m2.messageId))
    assert.ok(seenMessages.some(s => s.includes('重点关注 doc.txt 的格式约束')))
  })

  it('wakes waitAll immediately on waiting_advisor, compacts running wait payloads, separates modelTurns vs toolCallCount, and flags over-research', async () => {
    const env = makeTempEnv('agy-v190-wait-')
    fs.mkdirSync(env.sessionsDir, { recursive: true })
    cleanups.push(() => fs.rmSync(env.dir, { recursive: true, force: true }))

    const hugeDiff = '+'.repeat(15_000)
    const now = Date.now()
    // Busy worker with huge fileDiffs + 2 model turns + 5 tool calls
    fs.writeFileSync(path.join(env.sessionsDir, 'sa_busy.json'), JSON.stringify({
      id: 'sa_busy',
      status: 'running',
      ownerPid: process.pid,
      ref: 'mock::worker',
      mode: 'workspace_write',
      cwd: env.workDir,
      protocol: 'openai',
      currentTurn: 2,
      modelTurns: 2,
      maxTurns: 30,
      lastTool: 'edit_file',
      live: { turn: 2, phase: 'thinking', thinking: 'T'.repeat(5000), text: 'P'.repeat(5000) },
      toolTrace: [
        { turn: 1, tool: 'read_file', ok: true, ms: 5, summary: 'read a' },
        { turn: 1, tool: 'read_file', ok: true, ms: 5, summary: 'read b' },
        { turn: 2, tool: 'edit_file', ok: true, ms: 5, summary: 'edit a' },
        { turn: 2, tool: 'edit_file', ok: true, ms: 5, summary: 'edit b' },
        { turn: 2, tool: 'run_command', ok: true, ms: 5, summary: 'test' },
      ],
      filesModified: ['src/app.js'],
      fileDiffs: [{ path: 'src/app.js', diff: hugeDiff }],
      lastAnswer: 'Old huge previous answer '.repeat(200),
      createdAt: now - 10_000,
      updatedAt: now,
    }))
    fs.writeFileSync(path.join(env.sessionsDir, 'sa_flip.json'), JSON.stringify({
      id: 'sa_flip',
      status: 'running',
      ownerPid: process.pid,
      ref: 'mock::worker',
      mode: 'read_only',
      cwd: env.workDir,
      protocol: 'openai',
      currentTurn: 1,
      modelTurns: 1,
      toolTrace: [],
      createdAt: now - 5_000,
      updatedAt: now,
    }))

    // Flip sa_flip into waiting_advisor after 120ms while sa_busy stays running
    setTimeout(() => {
      fs.writeFileSync(path.join(env.sessionsDir, 'sa_flip.json'), JSON.stringify({
        id: 'sa_flip',
        status: 'waiting_advisor',
        ownerPid: process.pid,
        ref: 'mock::worker',
        mode: 'read_only',
        cwd: env.workDir,
        protocol: 'openai',
        currentTurn: 1,
        modelTurns: 1,
        toolTrace: [],
        advisorRequest: { question: '需要确认方案 A 还是 B？', urgency: 'decision', requestedAt: Date.now() },
        lastAnswer: '等待主代理答复',
        createdAt: now - 5_000,
        updatedAt: Date.now(),
      }))
    }, 120)

    const t0 = Date.now()
    const wCompact = await waitSupplierAgents({
      sessionIds: ['sa_busy', 'sa_flip'],
      waitAll: true,
      wakeOnAdvisor: true,
      timeoutMs: 2500,
      crossProcessPollMs: 40,
      sessionsDir: env.sessionsDir,
    })
    const waitedMs = Date.now() - t0
    assert.ok(waitedMs < 1200, `waitAll should wake immediately on waiting_advisor (took ${waitedMs}ms)`)
    assert.equal(wCompact.needsInput, true)
    assert.equal(wCompact.timedOut, false)
    assert.deepEqual(wCompact.waitingAdvisorIds, ['sa_flip'])

    const busyCompact = wCompact.results.find(r => r.sessionId === 'sa_busy')
    assert.equal(busyCompact.modelTurns, 2)
    assert.equal(busyCompact.turnsCompleted, 2, 'turnsCompleted must reflect modelTurns, not toolTrace.length')
    assert.equal(busyCompact.toolCallCount, 5)
    assert.equal('fileDiffs' in busyCompact, false, 'compact running wait must omit heavy fileDiffs')
    assert.equal(busyCompact.fileDiffCount, 1)
    assert.equal(busyCompact.hasPendingDiffs, true)
    assert.equal('answer' in busyCompact, false, 'compact running wait must omit stale lastAnswer')

    // Compare compact vs minimal vs full serialized payload size
    const wMinimal = await waitSupplierAgents({
      sessionIds: ['sa_busy'],
      waitAll: true,
      detail: 'minimal',
      timeoutMs: 1000,
      crossProcessPollMs: 200,
      sessionsDir: env.sessionsDir,
    })
    const wFull = await waitSupplierAgents({
      sessionIds: ['sa_busy'],
      waitAll: true,
      detail: 'full',
      timeoutMs: 1000,
      crossProcessPollMs: 200,
      sessionsDir: env.sessionsDir,
    })
    const bytesMinimal = Buffer.byteLength(JSON.stringify(wMinimal))
    const bytesCompact = Buffer.byteLength(JSON.stringify(busyCompact))
    const bytesFull = Buffer.byteLength(JSON.stringify(wFull))
    assert.ok(bytesCompact < bytesFull * 0.25, `compact (${bytesCompact}B) must be dramatically smaller than full (${bytesFull}B)`)
    assert.ok(bytesMinimal < bytesFull * 0.2, `minimal (${bytesMinimal}B) must be ultra-lean`)
    assert.equal(wFull.results[0].fileDiffs.length, 1)

    // Over-research diminishing-returns detection
    const researchTrace = []
    for (let i = 0; i < 28; i++) {
      researchTrace.push({
        turn: Math.floor(i / 2) + 1,
        tool: 'web_fetch',
        args: { url: `https://docs.example.com/page-${i % 8}` },
        ok: true,
        ms: 100,
        summary: `fetched page-${i % 8}`,
      })
    }
    const diag = summarizeWorkerDiagnostics({ status: 'running', toolTrace: researchTrace, updatedAt: Date.now() })
    assert.equal(diag.researchMetrics.webFetchCount, 28)
    assert.equal(diag.researchMetrics.uniqueHosts, 1)
    assert.ok(diag.researchMetrics.duplicateUrlRate > 0.6)
    assert.ok(diag.signals.some(s => s.includes('调研重复抓取偏高')))
    assert.ok(diag.signals.some(s => s.includes('调研收益下降')))
  })

  it('parses long 429 reset windows before truncation, enforces shared codex quota groups without cross-account leakage, queues concurrent codex workers, and records telemetry', async () => {
    const env = makeTempEnv('agy-v190-quota-')
    fs.mkdirSync(env.workDir, { recursive: true })
    cleanups.push(() => fs.rmSync(env.dir, { recursive: true, force: true }))

    const now = 1797765813 * 1000 - 15235 * 1000
    for (const n of [15235, 17636, 17647]) {
      const errJson = 'HTTP 429: ' + 'padding '.repeat(50) + JSON.stringify({
        error: { code: 'insufficient_quota', resets_at: Math.floor(now / 1000) + n, resets_in_seconds: n, limit_window_minutes: 300 },
      })
      const info = parseCooldownInfo(errJson, now)
      assert.equal(Math.round((info.cooldownUntil - now) / 1000), n)
      assert.equal(info.cooldownKind, 'quota_exhausted')
      assert.equal(info.limitWindowMinutes, 300)
      assert.equal(parseCooldownUntil(errJson, now), info.cooldownUntil)
    }

    // Record failure with >300-char error body on provA::codex/gpt-6.3-astra
    const longQuotaErr = `HTTP 429 upstream gateway verbose error header ${'x'.repeat(320)} {"error":{"code":"insufficient_quota","resets_in_seconds":15235,"limit_window_minutes":300}}`
    recordFailure('provA::codex/gpt-6.3-astra', longQuotaErr, env.healthStore)

    // Same-provider sibling codex/gpt-6.2-sol MUST share cooldown; different provider provB MUST NOT!
    const siblingCd = isCoolingDown('provA::codex/gpt-6.2-sol', env.healthStore)
    assert.equal(siblingCd.cooling, true)
    assert.ok(siblingCd.remainingMs > 14_000 * 1000, 'must preserve full ~4.2h reset window even after 300-char lastError truncation')
    assert.equal(siblingCd.sharedFromRef, 'provA::codex/gpt-6.3-astra')

    const otherAccountCd = isCoolingDown('provB::codex/gpt-6.3-astra', env.healthStore)
    assert.equal(otherAccountCd.cooling, false, 'different provider/account must remain independent')

    // pickFallbackModel skips sibling provA::codex/gpt-6.2-sol and picks non-codex healthy model
    const fb = pickFallbackModel('provA::codex/gpt-6.3-astra', [
      { id: 'provA', models: ['codex/gpt-6.3-astra', 'codex/gpt-6.2-sol', 'group/deepseek-v4-flash'] },
    ], { storePath: env.healthStore })
    assert.equal(fb.ref, 'provA::group/deepseek-v4-flash')

    // Explicit pinned model (autoFallback=false) refuses silent swap and reports recovery time
    const mockProviders = [
      { id: 'provA', name: 'A', protocol: 'openai', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', models: ['codex/gpt-6.2-sol', 'group/deepseek-v4-flash'] },
    ]
    await assert.rejects(
      startSupplierAgent({
        ref: 'provA::codex/gpt-6.2-sol',
        task: 'Pinned test',
        cwd: env.workDir,
        autoFallback: false,
        providers: mockProviders,
        sessionsDir: env.sessionsDir,
        healthStore: env.healthStore,
      }),
      /冷却中.*未自动切换/,
    )

    // Concurrency queueing for same-provider codex/* (limit = 1)
    let codexCalls = 0
    let releaseFirst = null
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', async () => {
        codexCalls++
        if (codexCalls === 1) {
          await new Promise(r => { releaseFirst = r })
          sseReply(res, { content: 'First codex worker done.' })
          return
        }
        sseReply(res, { content: 'Second codex worker done after queue release.' })
      })
    })
    await new Promise(r => server.listen(0, '127.0.0.1', r))
    cleanups.push(() => new Promise(r => server.close(r)))
    const liveProviders = [{
      id: 'provC',
      name: 'C',
      protocol: 'openai',
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      apiKey: 'sk-c',
      models: ['codex/gpt-6.2-sol', 'codex/gpt-6.3-astra'],
    }]

    const w1 = await startSupplierAgent({
      ref: 'provC::codex/gpt-6.2-sol',
      task: 'Heavy codex task 1',
      cwd: env.workDir,
      allowWeb: false,
      advisorRef: 'none',
      autoFallback: false,
      mcpServers: [],
      providers: liveProviders,
      sessionsDir: env.sessionsDir,
      healthStore: env.healthStore,
      auditLog: env.auditLog,
      queuePollMs: 60,
    })
    assert.equal(w1.status, 'running')

    const w2 = await startSupplierAgent({
      ref: 'provC::codex/gpt-6.3-astra',
      task: 'Heavy codex task 2',
      cwd: env.workDir,
      allowWeb: false,
      advisorRef: 'none',
      autoFallback: false,
      mcpServers: [],
      providers: liveProviders,
      sessionsDir: env.sessionsDir,
      healthStore: env.healthStore,
      auditLog: env.auditLog,
      queuePollMs: 60,
    })
    assert.equal(w2.status, 'queued')
    assert.equal(w2.queueInfo.reason, 'quota_group_concurrency')
    assert.deepEqual(w2.queueInfo.aheadSessionIds, [w1.sessionId])

    // Release worker 1 -> worker 2 automatically dequeues and completes!
    while (!releaseFirst) await new Promise(r => setTimeout(r, 20))
    releaseFirst()
    const allDone = await waitSupplierAgents({
      sessionIds: [w1.sessionId, w2.sessionId],
      waitAll: true,
      timeoutMs: 5000,
      sessionsDir: env.sessionsDir,
    })
    assert.equal(allDone.allSucceeded, true)
    assert.equal(allDone.results.find(r => r.sessionId === w2.sessionId).status, 'completed')

    // Telemetry aggregation
    recordTaskOutcome('provC::codex/gpt-6.2-sol', { status: 'incomplete', durationMs: 3000, inputTokens: 1000, outputTokens: 200 }, env.healthStore)
    const tele = summarizeHealthTelemetry(env.healthStore)
    assert.ok(tele.totals.tasks >= 3)
    assert.ok(tele.activeQuotaGroups.some(g => g.quotaGroup === 'provA::codex'))
    const eff = getEffectiveHealthEntry('provA::codex/gpt-6.2-sol', undefined, { storePath: env.healthStore })
    assert.equal(eff.cooling, false) // undefined store returns non-cooling safely
  })

  it('v1.9.1: does not count empty reasoning-only ask_advisor reply as success, respects advisorFallbackPolicy (strict/same_provider/allowlist), and emits handoff receipts', async () => {
    const env = makeTempEnv('agy-v191-adv-')
    fs.mkdirSync(env.workDir, { recursive: true })
    cleanups.push(() => fs.rmSync(env.dir, { recursive: true, force: true }))

    let scenario = 'empty_advisor'
    let workerTurn = 0
    const modelCalls = []
    let receivedByWorker = ''
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        modelCalls.push(body.model)
        if (body.model === 'preferred') {
          if (scenario === 'empty_advisor') {
            sseReply(res, { reasoning_content: 'only reasoning, no final content' })
            return
          }
          res.writeHead(429, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'rate limit on preferred' } }))
          return
        }
        if (body.model === 'same-prov-alt' || body.model === 'other-prov-alt') {
          sseReply(res, { content: `fallback advice from ${body.model}` })
          return
        }
        // worker model
        workerTurn++
        if (workerTurn === 1) {
          if (scenario === 'workspace_handoff') {
            sseReply(res, {
              tool_calls: [{ index: 0, id: 'w1', type: 'function', function: { name: 'write_file', arguments: '{"path":"out.txt","content":"v191"}' } }],
            }, 'tool_calls')
            return
          }
          sseReply(res, {
            tool_calls: [{ index: 0, id: 'a1', type: 'function', function: { name: 'ask_advisor', arguments: '{"question":"Review design","category":"review"}' } }],
          }, 'tool_calls')
          return
        }
        receivedByWorker = String(body.messages.at(-1)?.content || '')
        sseReply(res, { content: 'Worker finished cleanly.' })
      })
    })
    await new Promise(r => server.listen(0, '127.0.0.1', r))
    cleanups.push(() => new Promise(r => server.close(r)))
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`
    const providers = [
      { id: 'pA', name: 'A', protocol: 'openai', baseUrl, apiKey: 'kA', models: ['worker', 'preferred', 'same-prov-alt'] },
      { id: 'pB', name: 'B', protocol: 'openai', baseUrl, apiKey: 'kB', models: ['other-prov-alt'] },
    ]

    // 1. Reasoning-only empty advisor response MUST NOT increment advisorUses or record ok=true
    const rEmpty = await runSupplierAgent({
      ref: 'pA::worker',
      advisorRef: 'pA::preferred',
      advisorMaxUses: 1,
      autoFallback: false,
      task: 'Test empty advisor',
      cwd: env.workDir,
      mode: 'read_only',
      allowWeb: false,
      mcpServers: [],
      providers,
      sessionsDir: env.sessionsDir,
      healthStore: env.healthStore,
      auditLog: env.auditLog,
      retryBackoffsMs: [],
      maxAutoContinues: 0,
    })
    const sEmpty = getAgentSession(rEmpty.sessionId, { sessionsDir: env.sessionsDir })
    assert.deepEqual(modelCalls, ['worker', 'preferred', 'worker'])
    assert.match(receivedByWorker, /未返回有效正文建议/)
    assert.equal(sEmpty.advisorUses, 0, 'empty reply must not burn effective advisorUses')
    assert.equal(sEmpty.advisorAttempts, 1)
    assert.equal(sEmpty.advisorFailedUses, 1)
    assert.equal(sEmpty.advisorHistory[0].ok, false)
    assert.equal(sEmpty.advisorHistory[0].emptyReply, true)

    // 2. Explicit pinned advisor + autoFallback=false -> default strict MUST NOT fall back to alternate
    scenario = 'rate_limit'
    workerTurn = 0
    modelCalls.length = 0
    const rStrict = await runSupplierAgent({
      ref: 'pA::worker',
      advisorRef: 'pA::preferred',
      advisorMaxUses: 1,
      autoFallback: false,
      task: 'Test strict advisor',
      cwd: env.workDir,
      mode: 'read_only',
      allowWeb: false,
      mcpServers: [],
      providers,
      sessionsDir: env.sessionsDir,
      healthStore: env.healthStore,
      auditLog: env.auditLog,
      retryBackoffsMs: [],
      maxAutoContinues: 0,
    })
    const sStrict = getAgentSession(rStrict.sessionId, { sessionsDir: env.sessionsDir })
    assert.deepEqual(modelCalls, ['worker', 'preferred', 'worker'], 'strict policy must NEVER route to alternate model')
    assert.equal(sStrict.advisorUses, 0)
    assert.equal(sStrict.advisorFailedUses, 1)
    assert.equal(sStrict.advisorHistory[0].ok, false)

    // 3. advisorFallbackPolicy='same_provider' falls back ONLY within pA
    workerTurn = 0
    modelCalls.length = 0
    const rSameProv = await runSupplierAgent({
      ref: 'pA::worker',
      advisorRef: 'pA::preferred',
      advisorFallbackPolicy: 'same_provider',
      advisorMaxUses: 1,
      autoFallback: false,
      task: 'Test same_provider fallback',
      cwd: env.workDir,
      mode: 'read_only',
      allowWeb: false,
      mcpServers: [],
      providers,
      sessionsDir: env.sessionsDir,
      healthStore: env.healthStore,
      auditLog: env.auditLog,
      retryBackoffsMs: [],
      maxAutoContinues: 0,
    })
    const sSameProv = getAgentSession(rSameProv.sessionId, { sessionsDir: env.sessionsDir })
    assert.deepEqual(modelCalls, ['worker', 'same-prov-alt', 'worker'], 'cooling preferred advisor skips wasted 429 and falls back within same provider')
    assert.equal(sSameProv.advisorUses, 1)
    assert.equal(sSameProv.advisorHistory[0].advisorRef, 'pA::same-prov-alt')
    assert.equal(sSameProv.advisorHistory[0].fallbackUsed, true)

    // 4. advisorFallbackPolicy='allowlist' falls back ONLY to allowlisted ref
    workerTurn = 0
    modelCalls.length = 0
    const rAllow = await runSupplierAgent({
      ref: 'pA::worker',
      advisorRef: 'pA::preferred',
      advisorFallbackPolicy: 'allowlist',
      advisorFallbackAllowlist: ['pB::other-prov-alt'],
      advisorMaxUses: 1,
      autoFallback: false,
      task: 'Test allowlist fallback',
      cwd: env.workDir,
      mode: 'read_only',
      allowWeb: false,
      mcpServers: [],
      providers,
      sessionsDir: env.sessionsDir,
      healthStore: env.healthStore,
      auditLog: env.auditLog,
      retryBackoffsMs: [],
      maxAutoContinues: 0,
    })
    const sAllow = getAgentSession(rAllow.sessionId, { sessionsDir: env.sessionsDir })
    assert.deepEqual(modelCalls, ['worker', 'other-prov-alt', 'worker'], 'cooling preferred advisor skips wasted 429 and falls back to allowlisted model')
    assert.equal(sAllow.advisorUses, 1)
    assert.equal(sAllow.advisorHistory[0].advisorRef, 'pB::other-prov-alt')

    // 5. Non-isolated workspace_write delivery emits structured handoff receipt on wait
    scenario = 'workspace_handoff'
    workerTurn = 0
    const startedWs = await startSupplierAgent({
      ref: 'pA::worker',
      advisorRef: 'none',
      task: 'Write out.txt',
      cwd: env.workDir,
      mode: 'workspace_write',
      allowWeb: false,
      mcpServers: [],
      providers,
      sessionsDir: env.sessionsDir,
      healthStore: env.healthStore,
      auditLog: env.auditLog,
    })
    const waitedWs = await waitSupplierAgents({
      sessionIds: [startedWs.sessionId],
      waitAll: true,
      timeoutMs: 5000,
      sessionsDir: env.sessionsDir,
    })
    const wsItem = waitedWs.results[0]
    assert.equal(wsItem.status, 'completed')
    assert.equal(wsItem.handoff?.event, 'worker_workspace_delivered')
    assert.ok(wsItem.handoff.filesChanged.includes('out.txt'))
    assert.equal(wsItem.handoff.workspaceId, env.workDir)
  })

  it('v1.9.2: per-check verification details, stale-after-edit, echo filter, and compact merge receipt', async () => {
    const run = (command, ok) => ({ tool: 'run_command', args: { command }, ok })
    const edit = file => ({ tool: 'write_file', args: { path: file }, ok: true })

    // 1. Same check retry supersedes prior failure
    const dRetry = inferVerificationDetails([run('node --test', false), run('node --test', true)])
    assert.equal(dRetry.overall, 'passed')
    assert.equal(dRetry.checks.test, 'passed')

    // 2. Passing build does NOT clear failing test suite
    const dMixed = inferVerificationDetails([run('node --test', false), run('npm run build', true)])
    assert.equal(dMixed.overall, 'failed')
    assert.equal(dMixed.checks.test, 'failed')
    assert.equal(dMixed.checks.build, 'passed')

    // 3. Subsequent source edit invalidates earlier passed test
    const dStale = inferVerificationDetails([run('pytest', true), edit('src/main.py')])
    assert.equal(dStale.overall, 'stale')
    assert.equal(dStale.stale, true)
    assert.equal(dStale.checks.test, 'stale')
    assert.notEqual(inferVerificationStatus([run('pytest', true), edit('src/main.py')]), 'passed')

    // 4. Echoing a test command does NOT count as running tests
    const dEcho = inferVerificationDetails([run('echo npm test', true), run('printf "pytest"', true)])
    assert.equal(dEcho.overall, 'not_run')
    assert.equal(inferVerificationStatus([run('echo npm test', true)]), 'not_run')

    // 5. Stable verificationId matches across wait and merge
    const vid = buildVerificationId('sa_v192', dRetry)
    assert.equal(vid, 'ver:sa_v192:r0:passed')

    // 6. mergeSupplierAgentWorktree omits heavy patchPreview by default and keeps compact structured handoff
    const { execFileSync } = await import('node:child_process')
    const env = makeTempEnv('v192-merge-')
    cleanups.push(() => fs.rmSync(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
    fs.mkdirSync(env.sessionsDir, { recursive: true })
    const repo = path.join(env.dir, 'repo')
    const wt = path.join(env.dir, 'wt')
    fs.mkdirSync(repo, { recursive: true })
    execFileSync('git', ['init'], { cwd: repo, windowsHide: true })
    execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: repo, windowsHide: true })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, windowsHide: true })
    fs.writeFileSync(path.join(repo, 'big.txt'), 'line0\n', 'utf8')
    execFileSync('git', ['add', '-A'], { cwd: repo, windowsHide: true })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, windowsHide: true })
    const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8', windowsHide: true }).trim()
    execFileSync('git', ['worktree', 'add', '--detach', wt, baseCommit], { cwd: repo, windowsHide: true })
    fs.writeFileSync(path.join(wt, 'big.txt'), `${'long-content-line\n'.repeat(300)}`, 'utf8')

    const sid = 'sa_compact_merge'
    fs.writeFileSync(path.join(env.sessionsDir, `${sid}.json`), JSON.stringify({
      id: sid,
      ref: 'pA::worker',
      role: 'dev',
      cwd: repo,
      mode: 'workspace_write',
      status: 'completed',
      verificationStatus: 'passed',
      verificationId: 'ver:sa_compact_merge:r1:passed',
      verificationDetails: { revision: 1, checks: { test: 'passed', build: 'not_run', lint: 'not_run', typecheck: 'not_run' }, stale: false, overall: 'passed' },
      worktree: { repoRoot: repo, worktreePath: wt, baseCommit, status: 'active' },
      filesModified: ['big.txt'],
      createdAt: Date.now() - 1000,
      updatedAt: Date.now(),
    }))

    const dry = await mergeSupplierAgentWorktree(sid, { dryRun: true, sessionsDir: env.sessionsDir })
    assert.equal(dry.ok, true)
    assert.ok(typeof dry.patchPreview === 'string' && dry.patchPreview.length > 1000, 'dryRun keeps patchPreview')

    const applied = await mergeSupplierAgentWorktree(sid, { dryRun: false, cleanup: true, sessionsDir: env.sessionsDir })
    assert.equal(applied.ok, true)
    assert.equal(applied.applied, true)
    assert.equal('patchPreview' in applied, false, 'applied merge omits heavy patchPreview by default')
    assert.equal(applied.patchOmittedOnApply, true)
    assert.ok(applied.patchPreviewChars > 1000)
    assert.equal(applied.handoff?.event, 'worker_merge_applied')
    assert.equal(applied.handoff?.verificationId, 'ver:sa_compact_merge:r1:passed')
    assert.equal(applied.handoff?.workspaceId, repo)
    assert.ok(Buffer.byteLength(JSON.stringify(applied)) < 1500, 'compact merge receipt stays well below host truncation threshold')
  })

  it('v1.9.3: fixes verification scripts/compound/cross-suite, advisor receipt/same-quota-group, empty-reply health, fallback failure attribution, soft nudge, and partial delivery handoff', async () => {
    const run = (command, ok = true) => ({ tool: 'run_command', args: { command }, ok })

    // 1. Project scripts & Windows venv python are recognized
    const dScripts = inferVerificationDetails([
      run('node tools/test-electrical.cjs', true),
      run('node tools/check-version.cjs --strict-docs', true),
      run('.venv\\Scripts\\python.exe tools/test_cad.py', true),
    ])
    assert.equal(dScripts.checks.test, 'passed')
    assert.equal(dScripts.overall, 'passed')

    // 2. Compound command ';' does NOT falsely mark earlier failed test as passed
    const dSemi = inferVerificationDetails([run('npm test ; npm run build', true)])
    assert.equal(dSemi.checks.test, 'not_run')
    assert.equal(dSemi.checks.build, 'passed')
    assert.equal(dSemi.unconfirmedCount, 1)

    // 3. Compound '&&' failure does NOT fabricate 'failed' on subsequent unrun build
    const dAndFail = inferVerificationDetails([run('npm test && npm run build', false)])
    assert.equal(dAndFail.checks.test, 'failed')
    assert.equal(dAndFail.checks.build, 'not_run')
    assert.equal(dAndFail.unconfirmedCount, 1)

    // 4. Quoted operator text inside echo is not split into a fake test command
    const dQuoted = inferVerificationDetails([run('echo "a && pytest"', true)])
    assert.equal(dQuoted.overall, 'not_run')

    // 5. Cross-suite failure isolation: passing suite B does NOT erase failed suite A
    const dCross = inferVerificationDetails([
      run('node tools/test-electrical.cjs', false),
      run('node tools/test-core.cjs', true),
    ])
    assert.equal(dCross.checks.test, 'failed')
    assert.ok(Array.isArray(dCross.failedTargets) && dCross.failedTargets.some(t => t.includes('test-electrical.cjs')))
    const dCrossFixed = inferVerificationDetails([
      run('node tools/test-electrical.cjs', false),
      run('node tools/test-core.cjs', true),
      run('node tools/test-electrical.cjs', true),
    ])
    assert.equal(dCrossFixed.checks.test, 'passed')

    // 6. resolveAdvisorConfig distinguishes explicit_none, global_disabled, standalone, role, same_as_worker, and same_quota_group
    const fakeProviders = [
      { id: 'pA', name: 'A', protocol: 'openai', models: ['worker', 'codex/gpt-6.2-sol', 'codex/gpt-6.3-astra', 'adv-alt'] },
    ]
    const rNone = resolveAdvisorConfig({ advisorRef: 'none', selfRef: 'pA::worker', providers: fakeProviders })
    assert.equal(rNone.advisorEnabled, false)
    assert.equal(rNone.advisorSource, 'explicit')
    assert.equal(rNone.advisorDisabledReason, 'explicit_none')

    const rRole = resolveAdvisorConfig({
      selfRef: 'pA::worker',
      mixCfg: { advisorEnabled: true, teamworkRoles: { '顾问': 'pA::codex/gpt-6.2-sol' } },
      providers: fakeProviders,
    })
    assert.equal(rRole.advisorEnabled, true)
    assert.equal(rRole.advisorSource, 'role')
    assert.equal(rRole.advisorRef, 'pA::codex/gpt-6.2-sol')

    const rSameWorker = resolveAdvisorConfig({
      advisorRef: 'pA::codex/gpt-6.2-sol',
      selfRef: 'pA::codex/gpt-6.2-sol',
      providers: fakeProviders,
    })
    assert.equal(rSameWorker.advisorEnabled, false)
    assert.equal(rSameWorker.advisorDisabledReason, 'same_as_worker')

    const rSameGroup = resolveAdvisorConfig({
      advisorRef: 'pA::codex/gpt-6.3-astra',
      selfRef: 'pA::codex/gpt-6.2-sol',
      providers: fakeProviders,
    })
    assert.equal(rSameGroup.advisorEnabled, false)
    assert.equal(rSameGroup.advisorDisabledReason, 'same_quota_group')

    // 7. Mock server tests: empty-reply does NOT recordSuccess, dual fallback failure preserves triedRefs & fallbackUsed,
    //    and 2x same-target verification failure injects 1-time soft nudge
    const env = makeTempEnv('v193-adv-')
    fs.mkdirSync(env.workDir, { recursive: true })
    const { execFileSync } = await import('node:child_process')
    let scenario = ''
    let workerTurn = 0
    const seenToolOutputs = []
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (body.model === 'adv-empty') {
          sseReply(res, { reasoning_content: 'thinking only' })
          return
        }
        if (body.model === 'adv-fail-1' || body.model === 'adv-fail-2') {
          res.writeHead(429, { 'content-type': 'text/plain' })
          res.end('429 rate_limit')
          return
        }
        if (scenario === 'empty_health') {
          workerTurn++
          if (workerTurn === 1) {
            sseReply(res, {
              tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'ask_advisor', arguments: '{"question":"check architecture","category":"architecture"}' } }],
            }, 'tool_calls')
            return
          }
          sseReply(res, { content: 'done after empty advisor' })
          return
        }
        if (scenario === 'dual_fail') {
          workerTurn++
          if (workerTurn === 1) {
            sseReply(res, {
              tool_calls: [{ index: 0, id: 'c2', type: 'function', function: { name: 'ask_advisor', arguments: '{"question":"need help","category":"debugging"}' } }],
            }, 'tool_calls')
            return
          }
          sseReply(res, { content: 'done after dual fail' })
          return
        }
        if (scenario === 'soft_nudge') {
          workerTurn++
          const lastToolMsg = [...(body.messages || [])].reverse().find(m => m.role === 'tool')
          if (lastToolMsg) seenToolOutputs.push(String(lastToolMsg.content || ''))
          if (workerTurn === 1 || workerTurn === 2 || workerTurn === 3) {
            sseReply(res, {
              tool_calls: [{ index: 0, id: `cmd_${workerTurn}`, type: 'function', function: { name: 'run_command', arguments: '{"command":"node tools/test-fail.cjs"}' } }],
            }, 'tool_calls')
            return
          }
          sseReply(res, { content: 'finished after soft nudge' })
        }
      })
    })
    await new Promise(r => server.listen(0, '127.0.0.1', r))
    cleanups.push(() => new Promise(r => server.close(r)))
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`
    const providers = [
      { id: 'pA', name: 'A', protocol: 'openai', baseUrl, apiKey: 'k', models: ['worker', 'adv-empty', 'adv-fail-1', 'adv-fail-2'] },
    ]

    // 7a. Empty advisor reply must NOT call recordSuccess
    scenario = 'empty_health'
    workerTurn = 0
    await runSupplierAgent({
      ref: 'pA::worker',
      task: 'check empty advisor health',
      cwd: env.workDir,
      mode: 'read_only',
      advisorRef: 'pA::adv-empty',
      advisorFallbackPolicy: 'strict',
      providers,
      healthStore: env.healthStore,
      sessionsDir: env.sessionsDir,
      autoFallback: false,
      timeoutMs: 30_000,
    })
    const healthAfterEmpty = loadHealthStore(env.healthStore)
    assert.equal(healthAfterEmpty['pA::adv-empty']?.okCount || 0, 0, 'empty reply must not increment okCount')

    // 7b. Primary + fallback both fail -> advisorHistory keeps fallbackUsed=true, last advisorRef, and triedRefs
    scenario = 'dual_fail'
    workerTurn = 0
    const resDualFail = await runSupplierAgent({
      ref: 'pA::worker',
      task: 'check dual fail attribution',
      cwd: env.workDir,
      mode: 'read_only',
      advisorRef: 'pA::adv-fail-1',
      advisorFallbackPolicy: 'allowlist',
      advisorFallbackAllowlist: ['pA::adv-fail-2'],
      providers,
      healthStore: env.healthStore,
      sessionsDir: env.sessionsDir,
      autoFallback: false,
      timeoutMs: 30_000,
    })
    const sessDual = getAgentSession(resDualFail.sessionId, { sessionsDir: env.sessionsDir })
    assert.equal(sessDual.advisorHistory[0].requestedRef, 'pA::adv-fail-1')
    assert.equal(sessDual.advisorHistory[0].advisorRef, 'pA::adv-fail-2')
    assert.equal(sessDual.advisorHistory[0].fallbackUsed, true)
    assert.deepEqual(sessDual.advisorHistory[0].triedRefs, ['pA::adv-fail-1', 'pA::adv-fail-2'])
    assert.equal(sessDual.advisorHistory[0].requestAttempts, 2)

    // 7c. Same-target verification failure 2x injects 1-time soft nudge (3rd failure does not re-nudge)
    fs.mkdirSync(path.join(env.workDir, 'tools'), { recursive: true })
    fs.writeFileSync(path.join(env.workDir, 'tools', 'test-fail.cjs'), 'console.error("AssertionError: boom"); process.exit(1);\n', 'utf8')
    scenario = 'soft_nudge'
    workerTurn = 0
    seenToolOutputs.length = 0
    const resNudge = await runSupplierAgent({
      ref: 'pA::worker',
      task: 'trigger soft nudge',
      cwd: env.workDir,
      mode: 'workspace_write',
      allowCommands: true,
      advisorRef: 'none',
      providers,
      healthStore: env.healthStore,
      sessionsDir: env.sessionsDir,
      autoFallback: false,
      timeoutMs: 30_000,
    })
    assert.equal(resNudge.advisorEnabled, false)
    assert.equal(resNudge.advisorDisabledReason, 'explicit_none')
    assert.equal(seenToolOutputs.length, 3)
    assert.equal(seenToolOutputs[0].includes('[排障软提醒]'), false)
    assert.equal(seenToolOutputs[1].includes('[排障软提醒]'), true)
    assert.equal(seenToolOutputs[2].includes('[排障软提醒]'), false)

    // 8. Partial delivery handoff flags when merging an errored/incomplete worker worktree
    const repo2 = path.join(path.dirname(env.workDir), 'repo-partial')
    const wt2 = path.join(path.dirname(env.workDir), 'wt-partial')
    fs.mkdirSync(repo2, { recursive: true })
    execFileSync('git', ['init'], { cwd: repo2, windowsHide: true })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo2, windowsHide: true })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo2, windowsHide: true })
    fs.writeFileSync(path.join(repo2, 'a.txt'), 'init\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repo2, windowsHide: true })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo2, windowsHide: true })
    const base2 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo2, encoding: 'utf8', windowsHide: true }).trim()
    execFileSync('git', ['worktree', 'add', '--detach', wt2, base2], { cwd: repo2, windowsHide: true })
    fs.writeFileSync(path.join(wt2, 'a.txt'), 'partial change\n', 'utf8')
    const sidPart = 'sa_partial_merge'
    fs.writeFileSync(path.join(env.sessionsDir, `${sidPart}.json`), JSON.stringify({
      id: sidPart,
      ref: 'pA::worker',
      role: 'dev',
      cwd: repo2,
      mode: 'workspace_write',
      status: 'error',
      deliveryQuality: 'incomplete',
      verificationStatus: 'not_run',
      worktree: { repoRoot: repo2, worktreePath: wt2, baseCommit: base2, status: 'active' },
      filesModified: ['a.txt'],
      createdAt: Date.now() - 1000,
      updatedAt: Date.now(),
    }))
    const mergedPart = await mergeSupplierAgentWorktree(sidPart, { dryRun: false, cleanup: true, sessionsDir: env.sessionsDir })
    assert.equal(mergedPart.ok, true)
    assert.equal(mergedPart.handoff?.sourceStatus, 'error')
    assert.equal(mergedPart.handoff?.deliveryQuality, 'incomplete')
    assert.equal(mergedPart.handoff?.partialDelivery, true)
    assert.equal(mergedPart.handoff?.needsLeadReview, true)

    // 9. summarizeAdvisorReviewScope via merge handoff only includes review-category coveredFiles (never debugging/architecture)
    const repo3 = path.join(path.dirname(env.workDir), 'repo-cat')
    const wt3 = path.join(path.dirname(env.workDir), 'wt-cat')
    fs.mkdirSync(repo3, { recursive: true })
    execFileSync('git', ['init'], { cwd: repo3, windowsHide: true })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo3, windowsHide: true })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo3, windowsHide: true })
    fs.writeFileSync(path.join(repo3, 'a.txt'), 'init\n', 'utf8')
    fs.writeFileSync(path.join(repo3, 'b.txt'), 'init\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repo3, windowsHide: true })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo3, windowsHide: true })
    const base3 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo3, encoding: 'utf8', windowsHide: true }).trim()
    execFileSync('git', ['worktree', 'add', '--detach', wt3, base3], { cwd: repo3, windowsHide: true })
    fs.writeFileSync(path.join(wt3, 'a.txt'), 'chg a\n', 'utf8')
    fs.writeFileSync(path.join(wt3, 'b.txt'), 'chg b\n', 'utf8')
    const sidCat = 'sa_cat_scope'
    fs.writeFileSync(path.join(env.sessionsDir, `${sidCat}.json`), JSON.stringify({
      id: sidCat,
      ref: 'pA::worker',
      role: 'dev',
      cwd: repo3,
      mode: 'workspace_write',
      status: 'completed',
      advisorUses: 2,
      advisorAttempts: 2,
      advisorHistory: [
        { ok: true, category: 'debugging', coveredFiles: ['a.txt', 'b.txt'] },
        { ok: true, category: 'review', coveredFiles: ['a.txt'] },
      ],
      worktree: { repoRoot: repo3, worktreePath: wt3, baseCommit: base3, status: 'active' },
      filesModified: ['a.txt', 'b.txt'],
      createdAt: Date.now() - 1000,
      updatedAt: Date.now(),
    }))
    const mergedCat = await mergeSupplierAgentWorktree(sidCat, { dryRun: false, cleanup: true, sessionsDir: env.sessionsDir })
    assert.deepEqual(mergedCat.handoff?.review?.coveredFiles, ['a.txt'], 'debugging coveredFiles must not pollute review coveredFiles')

    // 10. Bidirectional quota group: starting a codex worker queues while a codex ask_advisor call holds the slot
    let releaseAdvisor
    const advHold = new Promise(r => { releaseAdvisor = r })
    let advEntered
    const advEnteredP = new Promise(r => { advEntered = r })
    let w1Turn = 0
    const qSrv = http.createServer((req, res) => {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (body.model === 'codex/gpt-6.2-sol') {
          if ((body.messages || []).some(m => String(m?.content || '').includes('[子代理提问]'))) {
            advEntered()
            await advHold
            sseReply(res, { content: 'advisor done' })
            return
          }
          sseReply(res, { content: 'codex worker done' })
          return
        }
        w1Turn++
        if (w1Turn === 1) {
          sseReply(res, {
            tool_calls: [{ index: 0, id: 'qa1', type: 'function', function: { name: 'ask_advisor', arguments: '{"question":"q","category":"review"}' } }],
          }, 'tool_calls')
          return
        }
        sseReply(res, { content: 'worker1 done' })
      })
    })
    await new Promise(r => qSrv.listen(0, '127.0.0.1', r))
    cleanups.push(() => new Promise(r => qSrv.close(r)))
    const qProviders = [
      { id: 'pQ', name: 'Q', protocol: 'openai', baseUrl: `http://127.0.0.1:${qSrv.address().port}/v1`, apiKey: 'k', models: ['worker-free', 'codex/gpt-6.2-sol'] },
    ]
    const sAdvHolder = await startSupplierAgent({
      ref: 'pQ::worker-free',
      advisorRef: 'pQ::codex/gpt-6.2-sol',
      task: 'hold codex advisor slot',
      cwd: env.workDir,
      mode: 'read_only',
      autoFallback: false,
      providers: qProviders,
      healthStore: env.healthStore,
      sessionsDir: env.sessionsDir,
    })
    await advEnteredP
    const sCodexQueued = await startSupplierAgent({
      ref: 'pQ::codex/gpt-6.2-sol',
      advisorRef: 'none',
      task: 'should queue behind active codex advisor',
      cwd: env.workDir,
      mode: 'read_only',
      autoFallback: false,
      queuePollMs: 50,
      providers: qProviders,
      healthStore: env.healthStore,
      sessionsDir: env.sessionsDir,
    })
    assert.equal(sCodexQueued.status, 'queued', 'codex worker must queue while codex advisor holds the quota slot')
    assert.equal(sCodexQueued.queueInfo?.activeAdvisorCalls, 1)
    releaseAdvisor()
    const waitedBoth = await waitSupplierAgents({
      sessionIds: [sAdvHolder.sessionId, sCodexQueued.sessionId],
      waitAll: true,
      timeoutMs: 15_000,
      sessionsDir: env.sessionsDir,
    })
    assert.equal(waitedBoth.allSucceeded, true)
  })
})

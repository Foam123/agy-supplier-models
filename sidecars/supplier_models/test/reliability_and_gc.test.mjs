import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import {
  buildLengthContinuePrompt,
  cancelSupplierAgent,
  clearMemorySessionsForTest,
  compactSessionForArchive,
  continueSupplierAgent,
  getAgentSession,
  isLocalBudgetTimeoutError,
  listAgentSessions,
  pruneStaleLiveAskFiles,
  pruneStaleSessionFiles,
  runSupplierAgent,
  saveLiveAskRecord,
  startSupplierAgent,
  stitchContinuationText,
  waitSupplierAgents,
} from '../agent.mjs'
import { createToolExecutor, decodeShellOutput, rotateAuditLogIfNeeded } from '../agent_tools.mjs'
import {
  loadHealthStore,
  MAX_HEALTH_LATENCY_SAMPLE_MS,
  pruneOrphanHealthEntries,
  recordSuccess,
} from '../health.mjs'
import { compactTurns, loadUiState, pruneOrphanUiState, saveUiState } from '../history_store.mjs'
import { loadMixConfig, pruneOrphanMixSettings, saveMixConfig } from '../mix_settings.mjs'

describe('v1.8.5 worker timeout, wrap-up, continuation, health clamp, and storage GC', () => {
  let server
  let baseUrl
  let mode = 'normal'
  let reqCount = 0
  let lastBodies = []

  before(async () => {
    server = http.createServer(async (req, res) => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      reqCount++
      lastBodies.push(body)

      const writeSse = obj => res.write(`data: ${JSON.stringify(obj)}\n\n`)
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })

      if (mode === 'length_stitch') {
        const idx = reqCount
        if (idx === 1) {
          writeSse({ choices: [{ delta: { content: '# 报告标题\n\n第一部分内容：核心结论结束于锚点ABC' }, finish_reason: 'length' }] })
        } else {
          // Verify anchored continuation prompt was sent and intentionally overlap ending to verify dedupe
          writeSse({ choices: [{ delta: { content: '结束于锚点ABC。\n\n第二部分内容：后续建议完整收尾。' }, finish_reason: 'stop' }] })
        }
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }

      if (mode === 'soft_wrap') {
        if (!body.tools || body.tools.length === 0) {
          writeSse({ choices: [{ delta: { content: '已基于前期读取内容完成优雅收尾汇总。' }, finish_reason: 'stop' }] })
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        await new Promise(r => setTimeout(r, 700))
        writeSse({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: `call_${reqCount}`,
                type: 'function',
                function: { name: 'search_files', arguments: JSON.stringify({ query: `probe_${reqCount}` }) },
              }],
            },
            finish_reason: 'tool_calls',
          }],
        })
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }

      if (mode === 'active_sliding') {
        // Emit deltas spaced by 200ms over ~900ms total; idleTimeoutMs will be 550ms -> must NOT idle timeout!
        for (const piece of ['step1-', 'step2-', 'step3-', 'step4']) {
          await new Promise(r => setTimeout(r, 200))
          writeSse({ choices: [{ delta: { content: piece }, finish_reason: null }] })
        }
        writeSse({ choices: [{ delta: {}, finish_reason: 'stop' }] })
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }

      if (mode === 'hung_idle') {
        // Keep connection open with no data until aborted
        await new Promise(resolve => {
          req.on('close', resolve)
          res.on('close', resolve)
        })
        return
      }

      if (mode === 'async_continue') {
        await new Promise(r => setTimeout(r, 120))
        const label = reqCount === 1 ? 'initial-done' : 'continued-async-done'
        writeSse({ choices: [{ delta: { content: label }, finish_reason: 'stop' }] })
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }

      writeSse({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })
      res.write('data: [DONE]\n\n')
      res.end()
    })

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    baseUrl = `http://127.0.0.1:${server.address().port}/v1`
  })

  after(async () => {
    clearMemorySessionsForTest()
    await new Promise(resolve => server.close(resolve))
  })

  it('stitches multi-chunk length continuations with anchor prompts and deduplicates restarts', async () => {
    const prompt = buildLengthContinuePrompt('第一段结尾锚点XYZ')
    assert.match(prompt, /严禁从头重写/)
    assert.match(prompt, /第一段结尾锚点XYZ/)

    // Overlap dedupe
    assert.equal(stitchContinuationText('前半部分内容锚点1234567890', '内容锚点1234567890后半部分'), '前半部分内容锚点1234567890后半部分')

    // Full heading restart guard
    const first = `# 智绘电柜审查报告汇总\n\n${'A'.repeat(240)}`
    const rewrite = `# 智绘电柜审查报告汇总\n\n${'B'.repeat(260)}`
    assert.equal(stitchContinuationText(first, rewrite), rewrite)

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-stitch-'))
    const providers = [{ id: 'm1', name: 'Mock', protocol: 'openai', baseUrl, apiKey: 'k', models: ['fast'] }]
    mode = 'length_stitch'
    reqCount = 0
    lastBodies = []

    const res = await runSupplierAgent({
      ref: 'm1::fast',
      task: 'write long report',
      cwd: tmp,
      providers,
      sessionsDir: path.join(tmp, 'sessions'),
      healthStore: path.join(tmp, 'health.json'),
      auditLog: path.join(tmp, 'audit.jsonl'),
    })
    assert.equal(res.status, 'completed')
    assert.equal(res.autoContinues, 1)
    assert.ok(res.answer.includes('第一部分内容：核心结论'))
    assert.ok(res.answer.includes('第二部分内容：后续建议完整收尾'))
    assert.equal(res.answer.split('结束于锚点ABC').length - 1, 1)
    assert.match(JSON.stringify(lastBodies[1].messages), /严禁从头重写/)

    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('keeps active workers alive across sliding idle timeout, aborts truly hung workers, and gracefully wraps up near soft deadline', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-timeout-'))
    const healthStore = path.join(tmp, 'health.json')
    const sessionsDir = path.join(tmp, 'sessions')
    const providers = [{ id: 'm1', name: 'Mock', protocol: 'openai', baseUrl, apiKey: 'k', models: ['fast'] }]

    // 1. Active streaming beyond idleTimeoutMs completes cleanly
    mode = 'active_sliding'
    reqCount = 0
    const activeRes = await runSupplierAgent({
      ref: 'm1::fast',
      task: 'stream actively',
      cwd: tmp,
      timeoutMs: 5000,
      idleTimeoutMs: 550,
      providers,
      sessionsDir,
      healthStore,
      auditLog: path.join(tmp, 'audit.jsonl'),
    })
    assert.equal(activeRes.status, 'completed')
    assert.equal(activeRes.answer, 'step1-step2-step3-step4')

    // 2. Soft deadline triggers graceful no-tool wrap-up instead of empty abort
    mode = 'soft_wrap'
    reqCount = 0
    const wrapRes = await runSupplierAgent({
      ref: 'm1::fast',
      task: 'scan workspace until soft deadline',
      cwd: tmp,
      timeoutMs: 5000,
      idleTimeoutMs: 4000,
      softWrapReserveMs: 4700, // clamped to 50% (2500ms) -> soft deadline at 2500ms; 10x250ms triggers wrap-up!
      providers,
      sessionsDir,
      healthStore,
      auditLog: path.join(tmp, 'audit.jsonl'),
    })
    assert.equal(wrapRes.status, 'completed')
    assert.equal(wrapRes.timedOutWrapUp, true)
    assert.match(wrapRes.answer, /优雅收尾汇总/)

    // 3. Local budget timeout helper classification (never penalizes model health)
    assert.equal(isLocalBudgetTimeoutError(new Error('子 Agent 达到总运行时间上限（180 秒）')), true)
    assert.equal(isLocalBudgetTimeoutError(new Error('子 Agent 空闲超时（180 秒无新进展）')), false)

    // 4. Hung worker hits idleTimeoutMs and DOES record failure
    mode = 'hung_idle'
    reqCount = 0
    await assert.rejects(
      runSupplierAgent({
        ref: 'm1::fast',
        task: 'hang forever',
        cwd: tmp,
        timeoutMs: 5000,
        idleTimeoutMs: 600,
        providers,
        sessionsDir,
        healthStore,
        auditLog: path.join(tmp, 'audit.jsonl'),
      }),
      /空闲超时/,
    )
    const healthAfterIdle = loadHealthStore(healthStore)
    assert.equal(healthAfterIdle['m1::fast'].errorCount, 1)

    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('supports async continueSupplierAgent with waitSupplierAgents', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-async-cont-'))
    const providers = [{ id: 'm1', name: 'Mock', protocol: 'openai', baseUrl, apiKey: 'k', models: ['fast'] }]
    const sessionsDir = path.join(tmp, 'sessions')
    const healthStore = path.join(tmp, 'health.json')
    mode = 'async_continue'
    reqCount = 0

    const started = await startSupplierAgent({
      ref: 'm1::fast',
      role: 'Async Worker',
      task: 'initial pass',
      cwd: tmp,
      providers,
      sessionsDir,
      healthStore,
      auditLog: path.join(tmp, 'audit.jsonl'),
    })
    const wait1 = await waitSupplierAgents({ sessionIds: [started.sessionId], waitAll: true, timeoutMs: 5000, sessionsDir })
    assert.equal(wait1.results[0].answer, 'initial-done')

    const cont = await continueSupplierAgent({
      sessionId: started.sessionId,
      prompt: 'follow up asynchronously',
      async: true,
      providers,
      sessionsDir,
      healthStore,
      auditLog: path.join(tmp, 'audit.jsonl'),
    })
    assert.equal(cont.status, 'running')
    assert.equal(cont.sessionId, started.sessionId)

    const wait2 = await waitSupplierAgents({ sessionIds: [started.sessionId], waitAll: true, timeoutMs: 5000, sessionsDir })
    assert.equal(wait2.completedAll, true)
    assert.equal(wait2.results[0].status, 'completed')
    assert.equal(wait2.results[0].answer, 'continued-async-done')

    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('clamps outlier EWMA latencies, prunes orphan health/mix entries, and rotates oversized audit logs & sessions', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gc-'))
    const healthStore = path.join(tmp, 'health.json')
    const mixStore = path.join(tmp, 'mix.json')
    const sessionsDir = path.join(tmp, 'sessions')
    const auditLog = path.join(tmp, 'command-audit.jsonl')

    // 1. Outlier latency clamping (50 min session -> clamped to MAX_HEALTH_LATENCY_SAMPLE_MS)
    const entry = recordSuccess('live::m1', 3_071_589, healthStore)
    assert.equal(entry.latencyMs, MAX_HEALTH_LATENCY_SAMPLE_MS)
    assert.equal(entry.ewmaMs, MAX_HEALTH_LATENCY_SAMPLE_MS)
    recordSuccess('dead::old', 2000, healthStore)
    const prunedHealth = pruneOrphanHealthEntries([{ id: 'live', models: ['m1'] }], healthStore)
    assert.equal(prunedHealth.removed, 1)
    assert.ok(prunedHealth.store['live::m1'])
    assert.equal(prunedHealth.store['dead::old'], undefined)

    // 2. Orphan contextWindows pruning
    saveMixConfig({ contextWindows: { 'live::m1': 524288, 'dead::old': 524288 } }, mixStore, { skipRuleSync: true })
    const prunedMix = pruneOrphanMixSettings([{ id: 'live', models: ['m1'] }], mixStore)
    assert.equal(prunedMix.removed, 1)
    const afterMix = loadMixConfig(mixStore)
    assert.deepEqual(afterMix.contextWindows, { 'live::m1': 524288 })

    // 3. Session GC by total size cap while respecting minKeep
    fs.mkdirSync(sessionsDir, { recursive: true })
    const now = Date.now()
    for (let i = 0; i < 6; i++) {
      const f = path.join(sessionsDir, `sa_old_${i}.json`)
      fs.writeFileSync(f, 'x'.repeat(2000), 'utf8')
      const t = new Date(now - (6 - i) * 1000)
      fs.utimesSync(f, t, t)
    }
    const deleted = pruneStaleSessionFiles(sessionsDir, { maxSessions: 30, maxTotalBytes: 5000, minKeep: 2, now })
    assert.equal(deleted, 4)
    assert.equal(fs.readdirSync(sessionsDir).length, 2)

    // 4. Audit log rotation
    const lines = Array.from({ length: 120 }, (_, i) => JSON.stringify({ idx: i, cmd: 'echo ' + 'a'.repeat(50) })).join('\n') + '\n'
    fs.writeFileSync(auditLog, lines, 'utf8')
    assert.equal(rotateAuditLogIfNeeded(auditLog, { maxBytes: 1000, keepLines: 20 }), true)
    const remaining = fs.readFileSync(auditLog, 'utf8').trim().split('\n')
    assert.equal(remaining.length, 20)
    assert.equal(JSON.parse(remaining[0]).idx, 100)

    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('preserves $ replacement patterns in edit_file, decodes GBK on Windows, skips target dir, cleans orphan .cancel & ui-state, and caps history size', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hardening-'))
    const sessionsDir = path.join(tmp, 'sessions')
    const mixStore = path.join(tmp, 'mix.json')
    const uiStatePath = path.join(tmp, 'ui-state.json')
    try {
      // 1. edit_file preserves $&, $$, $', $1 literally (no JS String.replace expansion)
      fs.writeFileSync(path.join(tmp, 'script.sh'), 'echo PLACEHOLDER\n', 'utf8')
      fs.mkdirSync(path.join(tmp, 'target', 'debug'), { recursive: true })
      fs.writeFileSync(path.join(tmp, 'target', 'debug', 'huge.txt'), 'PLACEHOLDER', 'utf8')
      const exec = createToolExecutor({ cwd: tmp, mode: 'workspace_write', allowCommands: false })
      const editRes = await exec.execute('edit_file', {
        path: 'script.sh',
        target: 'PLACEHOLDER',
        replacement: '$& $$ $\' $1',
      })
      assert.equal(editRes.ok, true)
      assert.equal(fs.readFileSync(path.join(tmp, 'script.sh'), 'utf8'), 'echo $& $$ $\' $1\n')

      // 2. find_files & search_files skip Rust target/ directory
      const found = await exec.execute('find_files', { pattern: '*.txt' })
      assert.equal(found.ok, true)
      assert.equal(found.output.includes('huge.txt'), false)

      // 3. decodeShellOutput decodes GBK bytes on win32 without mojibake
      const gbkBytes = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]) // "中文" in GBK
      assert.equal(decodeShellOutput(gbkBytes, { platform: 'win32' }), '中文')

      // 4. cancelSupplierAgent does not leave orphan .cancel for non-existent sessions; GC prunes orphan .cancel
      fs.mkdirSync(sessionsDir, { recursive: true })
      fs.writeFileSync(path.join(sessionsDir, 'sa_orphan.cancel'), String(Date.now()), 'utf8')
      const cancelMissing = await cancelSupplierAgent('sa_nonexistent', { sessionsDir })
      assert.equal(cancelMissing.status, 'not_found')
      assert.equal(fs.existsSync(path.join(sessionsDir, 'sa_nonexistent.cancel')), false)
      const gcDeleted = pruneStaleSessionFiles(sessionsDir)
      assert.ok(gcDeleted >= 1)
      assert.equal(fs.existsSync(path.join(sessionsDir, 'sa_orphan.cancel')), false)

      // 5. pruneOrphanMixSettings & pruneOrphanUiState clean all stale provider refs
      saveMixConfig({
        blindReviewPreferred: ['live::m1', 'dead::old'],
        teamworkRoles: { 高级工人: 'live::m1', 旧角色: 'dead::old' },
        teamworkLead: 'dead::old',
        excludeFromAutoMix: ['dead::old'],
      }, mixStore, { skipRuleSync: true })
      const mixPrune = pruneOrphanMixSettings([{ id: 'live', models: ['m1'] }], mixStore)
      assert.equal(mixPrune.removed, 4)
      const mixAfter = loadMixConfig(mixStore)
      assert.deepEqual(mixAfter.blindReviewPreferred, ['live::m1'])
      assert.deepEqual(mixAfter.teamworkRoles, { 高级工人: 'live::m1' })
      assert.equal(mixAfter.teamworkLead, undefined)

      saveUiState({ lastSelection: 'dead::old', conversationId: 'c1', selectedRef: 'dead::old', reasoningRef: 'dead::old', reasoning: 'high' }, uiStatePath)
      saveUiState({ conversationId: 'c2', selectedRef: 'live::m1', reasoningRef: 'live::m1', reasoning: 'low' }, uiStatePath)
      const uiPrune = pruneOrphanUiState([{ id: 'live', models: ['m1'] }], uiStatePath)
      assert.equal(uiPrune.removed, 3)
      const uiAfter = loadUiState(uiStatePath)
      assert.equal(uiAfter.lastSelection, '')
      assert.deepEqual(uiAfter.selections, { c2: 'live::m1' })
      assert.deepEqual(uiAfter.reasoning, { 'live::m1': 'low' })

      // 6. compactTurns enforces per-field and total payload size budgets
      const hugeTurns = Array.from({ length: 20 }, (_, i) => ({
        id: `t_${i}`,
        prompt: 'p'.repeat(5000),
        trace: 'r'.repeat(40000),
        answer: 'a'.repeat(50000),
      }))
      const compacted = compactTurns(hugeTurns)
      assert.ok(JSON.stringify(compacted).length <= 650_000)

      // 7. compactTurns preserves head + tail tool entries (up to 120 + 1 omitted marker) instead of dropping late steps
      const manyToolsTurn = [{
        id: 't_many_tools',
        prompt: 'long task',
        answer: 'done',
        tools: Array.from({ length: 150 }, (_, i) => ({
          id: `tool_${i}`,
          name: i < 20 ? 'team_spawn_worker' : 'run_command',
          status: 'ok',
          summary: `step-${i}`,
        })),
      }]
      const keptTools = compactTurns(manyToolsTurn)[0].tools
      assert.equal(keptTools.length, 121)
      assert.equal(keptTools[0].summary, 'step-0')
      assert.equal(keptTools[19].summary, 'step-19')
      assert.match(keptTools[20].summary, /已省略中间 30 条/)
      assert.equal(keptTools[21].summary, 'step-50')
      assert.equal(keptTools[120].summary, 'step-149')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('writes streaming live updates to tiny .live.json overlay, compacts archived sessions, and prunes stale live-asks (v1.8.9)', async () => {
    clearMemorySessionsForTest()
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v189-'))
    const sessionsDir = path.join(tmp, 'sessions')
    const liveAsksDir = path.join(tmp, 'live-asks')
    try {
      // 1. Live overlay: main session stays untouched during streaming; cross-process readers see fresh .live.json; cleaned on completion
      fs.mkdirSync(sessionsDir, { recursive: true })
      const fakeId = 'sa_live_overlay_1'
      const mainFile = path.join(sessionsDir, `${fakeId}.json`)
      const liveFile = path.join(sessionsDir, `${fakeId}.live.json`)
      const t0 = Date.now() - 5000
      fs.writeFileSync(mainFile, JSON.stringify({
        id: fakeId,
        ref: 'm1::fast',
        protocol: 'openai',
        cwd: tmp,
        mode: 'read_only',
        status: 'running',
        ownerPid: process.pid,
        currentTurn: 1,
        maxTurns: 30,
        lastTool: '',
        live: { turn: 1, phase: 'connecting', thinking: '', text: '', updatedAt: t0 },
        protocolMessages: [{ role: 'user', content: 'hi' }],
        toolTrace: [],
        createdAt: t0,
        updatedAt: t0,
      }), 'utf8')
      // Prime summary & detail caches from main file first
      const listBefore = listAgentSessions({ sessionsDir })
      assert.equal(listBefore.length, 1)
      assert.equal(listBefore[0].livePhase, '请求模型…')
      const detBefore = getAgentSession(fakeId, { sessionsDir })
      assert.equal(detBefore.live.phase, 'connecting')

      // Now write only the tiny .live.json overlay (simulating streaming chunks without touching main file)
      const t1 = Date.now()
      fs.writeFileSync(liveFile, JSON.stringify({
        id: fakeId,
        status: 'running',
        ownerPid: process.pid,
        currentTurn: 2,
        maxTurns: 30,
        lastTool: 'read_file',
        live: { turn: 2, phase: 'thinking', thinking: '分析架构中...', text: '', updatedAt: t1 },
        toolCalls: 3,
        updatedAt: t1,
      }), 'utf8')

      const listAfter = listAgentSessions({ sessionsDir })
      assert.equal(listAfter.length, 1, '.live.json must not be listed as a separate session')
      assert.equal(listAfter[0].currentTurn, 2)
      assert.equal(listAfter[0].lastTool, 'read_file')
      assert.equal(listAfter[0].toolCalls, 3)
      assert.match(listAfter[0].livePhase, /思考中/)

      const detAfter = getAgentSession(fakeId, { sessionsDir })
      assert.equal(detAfter.currentTurn, 2)
      assert.equal(detAfter.live.thinking, '分析架构中...')

      // Orphan .live.json cleanup via pruneStaleSessionFiles
      fs.writeFileSync(path.join(sessionsDir, 'sa_gone.live.json'), JSON.stringify({ id: 'sa_gone' }), 'utf8')
      const gcLive = pruneStaleSessionFiles(sessionsDir, { preserveId: fakeId })
      assert.ok(gcLive >= 1)
      assert.equal(fs.existsSync(path.join(sessionsDir, 'sa_gone.live.json')), false)
      assert.equal(fs.existsSync(liveFile), true)

      // End-to-end streaming run removes .live.json once completed
      mode = 'active_sliding'
      reqCount = 0
      const providers = [{ id: 'm1', name: 'Mock', protocol: 'openai', baseUrl, apiKey: 'k', models: ['fast'] }]
      const runRes = await runSupplierAgent({
        ref: 'm1::fast',
        task: 'stream check',
        cwd: tmp,
        timeoutMs: 5000,
        idleTimeoutMs: 2000,
        providers,
        sessionsDir,
        healthStore: path.join(tmp, 'health.json'),
        auditLog: path.join(tmp, 'audit.jsonl'),
      })
      assert.equal(runRes.status, 'completed')
      assert.equal(fs.existsSync(path.join(sessionsDir, `${runRes.sessionId}.live.json`)), false)

      // 2. Archive compaction shrinks finished sessions without mutating running/waiting_advisor records
      const hugeProtocolMessages = [{ role: 'user', content: 'audit repo' }]
      for (let i = 0; i < 20; i++) {
        hugeProtocolMessages.push({ role: 'assistant', content: `step ${i}` })
        hugeProtocolMessages.push({ role: 'tool', tool_call_id: `c_${i}`, content: `TOOL_OUT_${i}_` + 'Z'.repeat(12_000) })
      }
      const hugeTurnReasonings = Array.from({ length: 12 }, (_, i) => `REASON_${i}_` + 'R'.repeat(6000))
      const hugeToolTrace = Array.from({ length: 15 }, (_, i) => ({
        turn: i + 1,
        tool: 'write_file',
        args: { path: `src/f${i}.js`, content: 'C'.repeat(4000) },
        ok: true,
        ms: 12,
        summary: `wrote f${i}`,
      }))
      const bigRecord = {
        id: 'sa_big_archive',
        protocol: 'openai',
        status: 'completed',
        protocolMessages: hugeProtocolMessages,
        turnReasonings: hugeTurnReasonings,
        toolTrace: hugeToolTrace,
      }
      const beforeBytes = JSON.stringify(bigRecord).length
      const archived = compactSessionForArchive(bigRecord)
      const afterBytes = JSON.stringify(archived).length
      assert.ok(afterBytes < beforeBytes * 0.45, `expected major archive shrink: ${beforeBytes} -> ${afterBytes}`)
      assert.equal(archived.toolTrace.length, 15, 'all toolTrace entries preserved')
      assert.ok(archived.turnReasonings[0].length <= 220, 'old turn reasoning compacted')
      assert.ok(archived.turnReasonings[11].length <= 2500 && archived.turnReasonings[11].length > 500, 'recent reasoning kept longer')
      assert.ok(archived.protocolMessages.at(-1).content.length > 10_000, 'recent tool output preserved intact')
      // Original in-memory record must not be mutated
      assert.equal(bigRecord.turnReasonings[0].length, 'REASON_0_'.length + 6000)
      // waiting_advisor must NOT be compacted
      const waitingRecord = { ...bigRecord, status: 'waiting_advisor' }
      assert.equal(compactSessionForArchive(waitingRecord), waitingRecord)

      // 3. pruneStaleLiveAskFiles removes aged records and stray .tmp while keeping active running asks
      fs.mkdirSync(liveAsksDir, { recursive: true })
      const now = Date.now()
      const oldAsk = path.join(liveAsksDir, 'tw_rev_old.json')
      fs.writeFileSync(oldAsk, JSON.stringify({ id: 'tw_rev_old', status: 'completed', updatedAt: now - 5 * 86_400_000 }), 'utf8')
      const oldTime = new Date(now - 5 * 86_400_000)
      fs.utimesSync(oldAsk, oldTime, oldTime)

      const zombieAsk = path.join(liveAsksDir, 'ask_zombie.json')
      fs.writeFileSync(zombieAsk, JSON.stringify({ id: 'ask_zombie', status: 'running', ownerPid: 9999999, updatedAt: now - 5 * 86_400_000 }), 'utf8')
      fs.utimesSync(zombieAsk, oldTime, oldTime)

      const strayTmp = path.join(liveAsksDir, 'ask_stray.json.123.tmp')
      fs.writeFileSync(strayTmp, '{}', 'utf8')
      const tmpTime = new Date(now - 10 * 60_000)
      fs.utimesSync(strayTmp, tmpTime, tmpTime)

      saveLiveAskRecord({ id: 'ask_fresh', status: 'running', updatedAt: now }, liveAsksDir)
      const askDeleted = pruneStaleLiveAskFiles(liveAsksDir, { now })
      assert.equal(askDeleted >= 2 || !fs.existsSync(oldAsk), true)
      assert.equal(fs.existsSync(oldAsk), false)
      assert.equal(fs.existsSync(zombieAsk), false)
      assert.equal(fs.existsSync(strayTmp), false)
      assert.equal(fs.existsSync(path.join(liveAsksDir, 'ask_fresh.json')), true)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})

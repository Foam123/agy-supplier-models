import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import {
  buildLengthContinuePrompt,
  clearMemorySessionsForTest,
  continueSupplierAgent,
  isLocalBudgetTimeoutError,
  pruneStaleSessionFiles,
  runSupplierAgent,
  startSupplierAgent,
  stitchContinuationText,
  waitSupplierAgents,
} from '../agent.mjs'
import { rotateAuditLogIfNeeded } from '../agent_tools.mjs'
import {
  loadHealthStore,
  MAX_HEALTH_LATENCY_SAMPLE_MS,
  pruneOrphanHealthEntries,
  recordSuccess,
} from '../health.mjs'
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
})

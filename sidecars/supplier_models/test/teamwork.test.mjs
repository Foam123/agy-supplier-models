import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import { clearMemorySessionsForTest, listAllWorkerSessions, resolveWorkerTurnLimit, runSupplierAgent } from '../agent.mjs'
import { buildMixPolicyMessage, loadMixConfig, saveMixConfig } from '../mix_settings.mjs'
import { computeCompactionBudget, inferContextWindow, publicCatalog } from '../provider.mjs'
import {
  buildTeamworkBanner,
  buildTeamworkSystemPrompt,
  createTeamworkToolBundle,
  detectTeamworkConversation,
  parseTeamworkPrompt,
  resolveTeamModelRef,
} from '../teamwork.mjs'

const HOOK_SCRIPT = fileURLToPath(new URL('../../../hooks/mix_policy_hook.mjs', import.meta.url))

function runHook(payload, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK_SCRIPT], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.on('error', reject)
    child.on('close', code => {
      let parsed = null
      try { parsed = JSON.parse(stdout || '{}') } catch {}
      resolve({ code, stdout, stderr, output: parsed })
    })
    child.stdin.end(JSON.stringify(payload))
  })
}

const SAMPLE_PROVIDERS = [
  {
    id: 'gem',
    name: 'Gemini',
    protocol: 'gemini',
    baseUrl: 'http://127.0.0.1:1/v1beta',
    apiKey: 'sk-test-1',
    models: ['gemini-4-hydrogen'],
  },
  {
    id: 'magpie',
    name: 'Magpie',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:2/v1',
    apiKey: 'sk-test-2',
    models: ['group/deepseek-v4-flash', 'auto/minimax-m4', 'auto/minimax-m3.1-flash'],
  },
]

describe('teamwork.mjs parser, free assignment resolver, and orchestration tools', () => {
  it('resolves exact refs, short names, fuzzy aliases, and 内部工人1/2/3 numbers', () => {
    assert.equal(resolveTeamModelRef('magpie::auto/minimax-m4', SAMPLE_PROVIDERS).ref, 'magpie::auto/minimax-m4')
    assert.equal(resolveTeamModelRef('deepseek-v4-flash', SAMPLE_PROVIDERS).ref, 'magpie::group/deepseek-v4-flash')
    assert.equal(resolveTeamModelRef('m4', SAMPLE_PROVIDERS).ref, 'magpie::auto/minimax-m4')
    assert.equal(resolveTeamModelRef('m3.1', SAMPLE_PROVIDERS).ref, 'magpie::auto/minimax-m3.1-flash')
    assert.equal(resolveTeamModelRef('hydrogen', SAMPLE_PROVIDERS).ref, 'gem::gemini-4-hydrogen')
    assert.equal(resolveTeamModelRef('内部工人1', SAMPLE_PROVIDERS).ref, 'magpie::group/deepseek-v4-flash')
    assert.equal(resolveTeamModelRef('内部工人2', SAMPLE_PROVIDERS).ref, 'magpie::auto/minimax-m4')
    assert.equal(resolveTeamModelRef('内部工人3', SAMPLE_PROVIDERS).ref, 'magpie::auto/minimax-m3.1-flash')

    const ambig = resolveTeamModelRef('minimax', SAMPLE_PROVIDERS)
    assert.equal(ambig.ok, false)
    assert.ok(ambig.candidates.length >= 2)
  })

  it('parses /teamwork bracket flags, role mappings, and multi-turn conversation continuity', () => {
    const parsed = parseTeamworkPrompt(
      '/teamwork [skip-interview] [lead=minimax-m4] [workers=内部工人1,内部工人3] [team=后端:deepseek-v4-flash,审查:m3.1] [reasoning=high] 重构登录接口',
      SAMPLE_PROVIDERS,
    )
    assert.equal(parsed.isTeamwork, true)
    assert.equal(parsed.skipInterview, true)
    assert.equal(parsed.leadRef, 'magpie::auto/minimax-m4')
    assert.deepEqual(parsed.workerRefs, ['magpie::group/deepseek-v4-flash', 'magpie::auto/minimax-m3.1-flash'])
    assert.equal(parsed.roleAssignments.length, 2)
    assert.equal(parsed.roleAssignments[0].role, '后端')
    assert.equal(parsed.roleAssignments[0].ref, 'magpie::group/deepseek-v4-flash')
    assert.equal(parsed.roleAssignments[1].role, '审查')
    assert.equal(parsed.roleAssignments[1].ref, 'magpie::auto/minimax-m3.1-flash')
    assert.equal(parsed.defaultReasoning, 'high')
    assert.equal(parsed.task, '重构登录接口')
    assert.equal(parsed.warnings.length, 0)

    const slashless = parseTeamworkPrompt('teamwork 你们看一下这个项目', SAMPLE_PROVIDERS)
    assert.equal(slashless.isTeamwork, true)
    assert.equal(slashless.task, '你们看一下这个项目')

    const conv1 = detectTeamworkConversation([
      { role: 'user', content: '/teamwork [team=前端:m4] 开发设置页' },
      { role: 'assistant', content: '请问需要暗黑模式吗？' },
      { role: 'user', content: '需要，开始执行吧' },
    ], SAMPLE_PROVIDERS)
    assert.equal(conv1.active, true)
    assert.equal(conv1.isTriggerTurn, false)
    assert.equal(conv1.parsed.roleAssignments[0].ref, 'magpie::auto/minimax-m4')

    const convExit = detectTeamworkConversation([
      { role: 'user', content: '/teamwork 开发设置页' },
      { role: 'assistant', content: '收到' },
      { role: 'user', content: '/teamwork-exit' },
    ], SAMPLE_PROVIDERS)
    assert.equal(convExit.active, false)
    assert.equal(convExit.exited, true)
  })

  it('persists teamworkMix/teamworkLead/teamworkRoles and triggers hook re-injection on changes', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-teamwork-mix-'))
    const mixStore = path.join(tmp, 'mix.json')
    const hookState = path.join(tmp, 'hook-state.json')
    const localCatalog = path.join(tmp, 'local.json')
    const missingShared = path.join(tmp, 'shared-missing.json')

    fs.writeFileSync(localCatalog, JSON.stringify({ providers: SAMPLE_PROVIDERS }))
    const env = {
      AGY_SUPPLIER_MIX_STORE: mixStore,
      AGY_SUPPLIER_HOOK_STATE: hookState,
      AGY_SUPPLIER_LOCAL_STORE: localCatalog,
      AGY_SUPPLIER_SHARED_STORE: missingShared,
    }

    const saved = saveMixConfig({
      teamworkMix: true,
      teamworkLead: 'magpie::auto/minimax-m4',
      teamworkPreferred: ['magpie::group/deepseek-v4-flash', 'magpie::auto/minimax-m3.1-flash'],
      teamworkRoles: { 后端: 'magpie::group/deepseek-v4-flash', 审查: 'magpie::auto/minimax-m3.1-flash' },
    }, mixStore)
    assert.equal(saved.teamworkMix, true)
    assert.equal(saved.teamworkLead, 'magpie::auto/minimax-m4')
    assert.deepEqual(saved.teamworkRoles, { 后端: 'magpie::group/deepseek-v4-flash', 审查: 'magpie::auto/minimax-m3.1-flash' })

    const loaded = loadMixConfig(mixStore)
    const msg = buildMixPolicyMessage(loaded, SAMPLE_PROVIDERS, {})
    assert.match(msg, /团队协作\(\/teamwork\)混合第三方=开启/)
    assert.match(msg, /后端 → magpie::group\/deepseek-v4-flash/)
    assert.match(msg, /直连默认团队总管.*magpie::auto\/minimax-m4/)

    const r1 = await runHook({ conversationId: 'tw-conv-1', invocationNum: 0 }, env)
    assert.equal(r1.code, 0)
    assert.equal(r1.output.injectSteps.length, 1)
    assert.match(r1.output.injectSteps[0].systemMessage.systemMessage, /团队协作\(\/teamwork\)混合第三方=开启/)

    // Changing role map must trigger fresh injection
    saveMixConfig({ teamworkRoles: { 后端: 'magpie::auto/minimax-m4' } }, mixStore)
    const r2 = await runHook({ conversationId: 'tw-conv-1', invocationNum: 0 }, env)
    assert.equal(r2.output.injectSteps.length, 1)
    assert.match(r2.output.injectSteps[0].systemMessage.systemMessage, /后端 → magpie::auto\/minimax-m4/)

    // Turning off teamworkMix notifies once
    saveMixConfig({ teamworkMix: false }, mixStore)
    const r3 = await runHook({ conversationId: 'tw-conv-1', invocationNum: 0 }, env)
    assert.match(r3.output.injectSteps[0].systemMessage.systemMessage, /已关闭/)

    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('spawns role-assigned internal workers, collects results, clamps read_only, and runs parallel review', async () => {
    clearMemorySessionsForTest()
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-teamwork-run-'))
    const workspace = path.join(tmp, 'ws')
    const sessionsDir = path.join(tmp, 'sessions')
    const healthStore = path.join(tmp, 'health.json')
    fs.mkdirSync(workspace, { recursive: true })
    fs.writeFileSync(path.join(workspace, 'hello.txt'), 'teamwork ok\n')

    const seenModels = []
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}')
        seenModels.push(parsed.model)
        const content = `Handled by ${parsed.model}`
        if (parsed.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`)
          res.end('data: [DONE]\n\n')
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }))
        }
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    const providers = [{
      id: 'mock',
      name: 'Mock',
      protocol: 'openai',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-mock',
      models: ['deepseek-v4-flash', 'minimax-m4', 'minimax-m3.1-flash'],
    }]

    try {
      const parsed = parseTeamworkPrompt('/teamwork [skip-interview] [team=后端:minimax-m4,审查:m3.1] 测试分工', providers)
      const banner = buildTeamworkBanner({
        parsed,
        leadRef: 'mock::deepseek-v4-flash',
        mixCfg: { teamworkRoles: { 前端: 'mock::deepseek-v4-flash', 后端: 'mock::deepseek-v4-flash' } },
        toolsMode: 'full',
      })
      assert.match(banner, /跳过访谈/)
      assert.match(banner, /总管: deepseek-v4-flash/)
      assert.match(banner, /后端→minimax-m4/)
      assert.match(banner, /前端→deepseek-v4-flash/)
      assert.match(banner, /权限: 联网读写/)

      const sys = buildTeamworkSystemPrompt({
        parsed,
        isTriggerTurn: true,
        leadRef: 'mock::deepseek-v4-flash',
        providers,
        healthData: {},
        mixCfg: { teamworkRoles: { 前端: 'mock::deepseek-v4-flash' } },
        toolsMode: 'web_readonly',
        hasWorkspace: true,
        cwd: workspace,
      })
      assert.match(sys, /用户本次指认角色「后端」 → `mock::minimax-m4`/)
      assert.match(sys, /skip-interview/)

      let workerChanges = 0
      const bundle = createTeamworkToolBundle({
        cwd: workspace,
        toolsMode: 'web_readonly',
        perms: { isolateWorktree: false, allowExternalPaths: false, mcpServers: [] },
        providers,
        healthStore,
        sessionsDir,
        conversationId: 'conv-tw-e2e',
        mixCfg: { teamworkRoles: { 前端: 'mock::deepseek-v4-flash' } },
        parsed,
        onWorkerChange: () => { workerChanges++ },
      })

      const listed = await bundle.execute('team_list_models', {})
      assert.equal(listed.ok, true)
      assert.equal(JSON.parse(listed.output).models.length, 3)

      // Spawn without explicit ref -> must auto-match role "后端" => minimax-m4, and clamp workspace_write -> read_only
      const spawnRes = await bundle.execute('team_spawn_worker', {
        role: '后端',
        task: '检查项目目录',
        mode: 'workspace_write',
        allowCommands: true,
      })
      assert.equal(spawnRes.ok, true)
      const spawnData = JSON.parse(spawnRes.output)
      assert.equal(spawnData.ref, 'mock::minimax-m4')
      assert.equal(spawnData.mode, 'read_only')
      assert.match(spawnData.note || '', /降级为 read_only/)

      const waitRes = await bundle.execute('team_wait_workers', { sessionIds: [spawnData.sessionId], waitAll: true })
      assert.equal(waitRes.ok, true)
      const waitData = JSON.parse(waitRes.output)
      assert.equal(waitData.completedAll, true)
      assert.equal(waitData.results[0].status, 'completed')
      assert.match(waitData.results[0].answer, /Handled by minimax-m4/)

      // Parallel review across 2 models
      const revRes = await bundle.execute('team_parallel_review', {
        refs: ['deepseek-v4-flash', 'm3.1'],
        prompt: '审查方案可行性',
      })
      assert.equal(revRes.ok, true)
      const revData = JSON.parse(revRes.output)
      assert.equal(revData.results.length, 2)
      assert.equal(revData.results.every(r => r.ok), true)

      // Merge write blocked in read_only
      const mergeBlocked = await bundle.execute('team_merge_worker', { sessionId: spawnData.sessionId, dryRun: false })
      assert.equal(mergeBlocked.ok, false)
      assert.match(mergeBlocked.output, /只读/)

      // Verify both worker session and parallel reviews appear in drawer feed under sessionsDir
      const allWorkers = listAllWorkerSessions({ limit: 10, sessionsDir })
      assert.ok(allWorkers.some(w => w.sessionId === spawnData.sessionId && w.parentConversationId === 'conv-tw-e2e'))
      assert.ok(allWorkers.some(w => w.role === 'Team Review' && w.parentConversationId === 'conv-tw-e2e'))
      assert.ok(workerChanges >= 3)
      assert.ok(seenModels.includes('minimax-m4'))
      assert.ok(seenModels.includes('deepseek-v4-flash'))
      assert.ok(seenModels.includes('minimax-m3.1-flash'))
    } finally {
      server.close()
      clearMemorySessionsForTest()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('inherits unlimited (-1) maxChatToolTurns for workers and synthesizes a final wrap-up answer on max_turns', async () => {
    assert.equal(resolveWorkerTurnLimit(undefined, { maxChatToolTurns: -1 }), -1)
    assert.equal(resolveWorkerTurnLimit(undefined, { maxChatToolTurns: 60 }), 60)
    assert.equal(resolveWorkerTurnLimit(-1, { maxChatToolTurns: 30 }), -1)
    assert.equal(resolveWorkerTurnLimit(150, { maxChatToolTurns: -1 }), 150)

    clearMemorySessionsForTest()
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-worker-wrap-'))
    const workspace = path.join(tmp, 'ws')
    const sessionsDir = path.join(tmp, 'sessions')
    const healthStore = path.join(tmp, 'health.json')
    fs.mkdirSync(workspace, { recursive: true })
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'alpha\n')
    fs.writeFileSync(path.join(workspace, 'b.txt'), 'beta\n')

    let callCount = 0
    let wrapSawEmptyTools = false
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        callCount++
        const payload = JSON.parse(body || '{}')
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        if (callCount <= 2) {
          const targetFile = callCount === 1 ? 'a.txt' : 'b.txt'
          res.write(`data: ${JSON.stringify({
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: `call_${callCount}`,
                  type: 'function',
                  function: { name: 'read_file', arguments: JSON.stringify({ path: targetFile }) },
                }],
              },
              finish_reason: null,
            }],
          })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        wrapSawEmptyTools = !payload.tools || payload.tools.length === 0
        const summary = '已读取 a.txt(alpha) 与 b.txt(beta)，完成最终汇总产出。'
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: summary }, finish_reason: null }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
        res.end('data: [DONE]\n\n')
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    const providers = [{
      id: 'mock',
      name: 'Mock',
      protocol: 'openai',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-wrap',
      models: ['deepseek-v4-flash'],
    }]

    try {
      const result = await runSupplierAgent({
        ref: 'mock::deepseek-v4-flash',
        task: '读取 a.txt 和 b.txt 并总结',
        cwd: workspace,
        mode: 'read_only',
        maxTurns: 2,
        providers,
        healthStore,
        sessionsDir,
      })
      assert.equal(result.status, 'max_turns')
      assert.equal(callCount, 3)
      assert.equal(wrapSawEmptyTools, true)
      assert.match(result.answer, /已读取 a\.txt\(alpha\) 与 b\.txt\(beta\)/)
    } finally {
      server.close()
      clearMemorySessionsForTest()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('defaults DeepSeek V4 and MiniMax M3/M4 to 1M context, persists contextWindows overrides, and scales compaction budget', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ctx-'))
    const mixStore = path.join(tmp, 'mix.json')
    try {
      const pubDefault = publicCatalog(SAMPLE_PROVIDERS)
      const magpieModels = pubDefault.find(p => p.id === 'magpie').models
      for (const m of magpieModels) {
        assert.equal(m.contextWindow, 1_000_000, `${m.model} should default to 1M context`)
      }

      const b1m = computeCompactionBudget(1_000_000)
      assert.equal(b1m.maxTotalChars, 1_200_000)
      assert.equal(b1m.keepRecent, 12)
      assert.equal(b1m.maxStaleChars, 1500)

      const saved = saveMixConfig({ contextWindows: { 'magpie::auto/minimax-m4': 524_288 } }, mixStore)
      assert.equal(saved.contextWindows['magpie::auto/minimax-m4'], 524_288)
      const loaded = loadMixConfig(mixStore)
      assert.equal(inferContextWindow({ id: 'magpie', protocol: 'openai', model: 'auto/minimax-m4' }, 'auto/minimax-m4', loaded.contextWindows), 524_288)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('forwards worker activity during team_wait_workers and team_continue_worker, and aborts cleanly on signal', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tw-act-'))
    const workspace = path.join(tmp, 'ws')
    const sessionsDir = path.join(tmp, 'sessions')
    const healthStore = path.join(tmp, 'health.json')
    fs.mkdirSync(workspace, { recursive: true })
    fs.writeFileSync(path.join(workspace, 'note.txt'), 'hello-activity', 'utf8')

    let pendingHungRes = null
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}')
        const userText = (parsed.messages || []).filter(m => m.role === 'user').map(m => String(m.content || '')).join('\n')
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (userText.includes('HANG_FOREVER')) {
          pendingHungRes = res
          res.flushHeaders?.()
          return
        }
        const chunks = userText.includes('CONTINUE_STEP')
          ? ['续跑-1 ', '续跑-2 ', '续跑完成']
          : ['进展-1 ', '进展-2 ', '进展-3 ', '全部完成']
        let idx = 0
        const sendNext = () => {
          if (res.writableEnded || res.destroyed) return
          if (idx < chunks.length) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunks[idx++] }, finish_reason: null }] })}\n\n`)
            setTimeout(sendNext, 75)
            return
          }
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
        }
        setTimeout(sendNext, 60)
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    const providers = [{
      id: 'mock',
      name: 'Mock',
      protocol: 'openai',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-act',
      models: ['deepseek-v4-flash'],
    }]

    try {
      let waitActivityCount = 0
      const ac1 = new AbortController()
      const bundle = createTeamworkToolBundle({
        cwd: workspace,
        toolsMode: 'web_readonly',
        providers,
        healthStore,
        sessionsDir,
        signal: ac1.signal,
        onActivity: () => { waitActivityCount++ },
      })

      const spawnRes = await bundle.execute('team_spawn_worker', { role: '长任务工人', task: '分步输出进展' })
      assert.equal(spawnRes.ok, true)
      const sid = JSON.parse(spawnRes.output).sessionId

      const beforeWait = waitActivityCount
      const waitRes = await bundle.execute('team_wait_workers', { sessionIds: [sid], waitAll: true, timeoutMs: 10_000 })
      assert.equal(waitRes.ok, true)
      assert.ok(waitActivityCount > beforeWait, `expected activity during team_wait_workers (${waitActivityCount} > ${beforeWait})`)

      const beforeCont = waitActivityCount
      const contRes = await bundle.execute('team_continue_worker', { sessionId: sid, prompt: 'CONTINUE_STEP 继续处理' })
      assert.equal(contRes.ok, true)
      assert.ok(waitActivityCount > beforeCont, `expected activity during team_continue_worker (${waitActivityCount} > ${beforeCont})`)

      // Abort signal immediately unblocks team_wait_workers and propagates reason
      const ac2 = new AbortController()
      const bundle2 = createTeamworkToolBundle({
        cwd: workspace,
        toolsMode: 'web_readonly',
        providers,
        healthStore,
        sessionsDir,
        signal: ac2.signal,
      })
      const hungSpawn = await bundle2.execute('team_spawn_worker', { role: '挂起工人', task: 'HANG_FOREVER' })
      const hungSid = JSON.parse(hungSpawn.output).sessionId
      setTimeout(() => ac2.abort(new Error('供应商调用空闲超时（20 分钟无进展）')), 90)
      const t0 = Date.now()
      const abortedWait = await bundle2.execute('team_wait_workers', { sessionIds: [hungSid], waitAll: true, timeoutMs: 30_000 })
      const elapsed = Date.now() - t0
      assert.equal(abortedWait.ok, false)
      assert.match(abortedWait.output, /空闲超时/)
      assert.ok(elapsed < 3000, `expected prompt abort, took ${elapsed}ms`)
      await bundle2.cancelRunningWorkers()
    } finally {
      try { pendingHungRes?.end() } catch {}
      server.close()
      clearMemorySessionsForTest()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('exposes running worker live status & timedOut=true on waitAll=false timeout, supports async team_continue_worker, trims default mcpServers, and protects pinned model from autoFallback', async () => {
    clearMemorySessionsForTest()
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tw-opt-'))
    const workspace = path.join(tmp, 'ws')
    const sessionsDir = path.join(tmp, 'sessions')
    const healthStore = path.join(tmp, 'health.json')
    fs.mkdirSync(workspace, { recursive: true })
    fs.writeFileSync(path.join(workspace, 'demo.txt'), 'hello-opt\n', 'utf8')

    let workerStage = 0
    const seenToolNamesByTask = new Map()
    const seenModels = []
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        const payload = JSON.parse(body || '{}')
        const model = payload.model
        seenModels.push(model)
        const userText = (payload.messages || []).filter(m => m.role === 'user').map(m => String(m.content || '')).join('\n')
        const toolNames = (payload.tools || []).map(t => t.function?.name).filter(Boolean)
        if (userText.includes('PINNED_404_MODEL') && model === 'kimi-k3.2-flash') {
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'model_not_found' } }))
          return
        }
        if (userText.includes('CHECK_DEFAULT_MCP')) {
          seenToolNamesByTask.set('default_mcp', toolNames)
        }
        if (userText.includes('ASYNC_CONT_FOLLOWUP')) {
          workerStage++
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          setTimeout(() => {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `ASYNC_CONT_OK_${workerStage}` }, finish_reason: null }] })}\n\n`)
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
            res.end('data: [DONE]\n\n')
          }, 120)
          return
        }
        if (userText.includes('SLOW_LIVE_WORKER')) {
          const hasToolResult = (payload.messages || []).some(m => m.role === 'tool')
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          if (!hasToolResult) {
            res.write(`data: ${JSON.stringify({
              choices: [{
                delta: {
                  tool_calls: [{
                    index: 0,
                    id: 'call_read_demo',
                    type: 'function',
                    function: { name: 'read_file', arguments: JSON.stringify({ path: 'demo.txt' }) },
                  }],
                },
                finish_reason: null,
              }],
            })}\n\n`)
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`)
            res.end('data: [DONE]\n\n')
            return
          }
          // Second turn streams slowly so team_wait_workers(waitAll=false, timeoutMs=1000) hits timeout while actively running
          const chunks = ['正在整理最终结果…', '第一部分完成…', 'SLOW_LIVE_DONE']
          let i = 0
          const send = () => {
            if (res.writableEnded || res.destroyed) return
            if (i < chunks.length) {
              res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunks[i++] }, finish_reason: null }] })}\n\n`)
              setTimeout(send, i === 1 ? 150 : 650)
              return
            }
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
            res.end('data: [DONE]\n\n')
          }
          setTimeout(send, 80)
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `OK:${model}` }, finish_reason: null }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
        res.end('data: [DONE]\n\n')
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    const providers = [{
      id: 'mock',
      name: 'Mock',
      protocol: 'openai',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-opt',
      models: ['kimi-k3.2-flash', 'deepseek-v4-flash'],
    }]

    try {
      const bundle = createTeamworkToolBundle({
        cwd: workspace,
        toolsMode: 'full',
        perms: {
          isolateWorktree: false,
          allowExternalPaths: false,
          mcpServers: ['labview-mcp_labview', 'chrome-devtools'],
        },
        providers,
        healthStore,
        sessionsDir,
        conversationId: 'conv-tw-opt',
      })

      // 1. Default team_spawn_worker does NOT inject parent mcpServers unless explicitly requested
      const mcpCheckSpawn = await bundle.execute('team_spawn_worker', {
        role: '纯代码工人',
        task: 'CHECK_DEFAULT_MCP',
        ref: 'mock::deepseek-v4-flash',
      })
      assert.equal(mcpCheckSpawn.ok, true)
      const mcpSid = JSON.parse(mcpCheckSpawn.output).sessionId
      await bundle.execute('team_wait_workers', { sessionIds: [mcpSid], waitAll: true, timeoutMs: 5000 })
      const workerTools = seenToolNamesByTask.get('default_mcp') || []
      assert.equal(workerTools.includes('mcp_call_tool'), false, 'default worker should not mount parent MCP tools')

      // 2. Explicit ref protects against silent autoFallback when model fails with 404
      const pinnedSpawn = await bundle.execute('team_spawn_worker', {
        role: '指定模型工人',
        task: 'PINNED_404_MODEL',
        ref: 'mock::kimi-k3.2-flash',
      })
      assert.equal(pinnedSpawn.ok, true)
      const pinnedSid = JSON.parse(pinnedSpawn.output).sessionId
      const pinnedWait = await bundle.execute('team_wait_workers', { sessionIds: [pinnedSid], waitAll: true, timeoutMs: 5000 })
      const pinnedResult = JSON.parse(pinnedWait.output).results[0]
      assert.equal(pinnedResult.status, 'error', 'explicitly pinned ref must not silently fallback to another model')
      assert.equal(pinnedResult.ref, 'mock::kimi-k3.2-flash')

      // 3. Running worker waitAll=false timeout sets timedOut=true and returns live progress + recentTools + idleSec
      const slowSpawn = await bundle.execute('team_spawn_worker', {
        role: '慢工出细活',
        task: 'SLOW_LIVE_WORKER',
        ref: 'mock::deepseek-v4-flash',
      })
      assert.equal(slowSpawn.ok, true)
      const slowSid = JSON.parse(slowSpawn.output).sessionId
      const partialWait = await bundle.execute('team_wait_workers', {
        sessionIds: [slowSid],
        waitAll: false,
        timeoutMs: 1000,
      })
      assert.equal(partialWait.ok, true)
      const partialData = JSON.parse(partialWait.output)
      assert.equal(partialData.timedOut, true, 'waitAll=false must report timedOut=true when zero workers settled')
      assert.equal(partialData.results[0].status, 'running')
      assert.ok(partialData.results[0].live, 'running worker result must include live snapshot')
      assert.equal(typeof partialData.results[0].idleSec, 'number')
      assert.ok(Array.isArray(partialData.results[0].recentTools) && partialData.results[0].recentTools.length >= 1)
      assert.match(partialWait.summary, /慢工出细活/)

      // Wait for completion, then test async team_continue_worker
      const doneWait = await bundle.execute('team_wait_workers', { sessionIds: [slowSid], waitAll: true, timeoutMs: 5000 })
      assert.equal(JSON.parse(doneWait.output).completedAll, true)

      const asyncCont = await bundle.execute('team_continue_worker', {
        sessionId: slowSid,
        prompt: 'ASYNC_CONT_FOLLOWUP',
        async: true,
      })
      assert.equal(asyncCont.ok, true)
      assert.match(asyncCont.summary, /已异步续跑/)
      assert.equal(JSON.parse(asyncCont.output).status, 'running')

      const contWait = await bundle.execute('team_wait_workers', { sessionIds: [slowSid], waitAll: true, timeoutMs: 5000 })
      const contData = JSON.parse(contWait.output)
      assert.equal(contData.completedAll, true)
      assert.match(contData.results[0].answer, /ASYNC_CONT_OK_1/)
    } finally {
      server.close()
      clearMemorySessionsForTest()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('injects existing conversation workers into system prompt, provides team_list_workers, and surfaces errors + availableWorkers on invalid sessionIds', async () => {
    clearMemorySessionsForTest()
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tw-list-'))
    const workspace = path.join(tmp, 'ws')
    const sessionsDir = path.join(tmp, 'sessions')
    const healthStore = path.join(tmp, 'health.json')
    fs.mkdirSync(workspace, { recursive: true })

    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'DONE_OK' }, finish_reason: null }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
        res.end('data: [DONE]\n\n')
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    const providers = [{
      id: 'mock',
      name: 'Mock',
      protocol: 'openai',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-list',
      models: ['deepseek-v4-flash'],
    }]

    try {
      const bundleTurn0 = createTeamworkToolBundle({
        cwd: workspace,
        toolsMode: 'web_readonly',
        providers,
        healthStore,
        sessionsDir,
        conversationId: 'conv-multi-turn-1',
      })
      const spawned = await bundleTurn0.execute('team_spawn_worker', {
        role: '高级工人2号 · 命令与联锁',
        task: '只读核查',
        ref: 'mock::deepseek-v4-flash',
      })
      assert.equal(spawned.ok, true)
      const sid = JSON.parse(spawned.output).sessionId
      await bundleTurn0.execute('team_wait_workers', { sessionIds: [sid], waitAll: true, timeoutMs: 5000 })

      // Next turn: system prompt automatically includes real sa_* sessionId for this conversation
      const sysTurn1 = buildTeamworkSystemPrompt({
        parsed: parseTeamworkPrompt('/teamwork 复查', providers),
        isTriggerTurn: false,
        leadRef: 'mock::deepseek-v4-flash',
        providers,
        healthData: {},
        mixCfg: {},
        toolsMode: 'full',
        hasWorkspace: true,
        cwd: workspace,
        conversationId: 'conv-multi-turn-1',
        sessionsDir,
      })
      assert.match(sysTurn1, new RegExp(sid))
      assert.match(sysTurn1, /高级工人2号 · 命令与联锁/)
      assert.match(sysTurn1, /team_list_workers/)

      // New bundle on Turn 1 can discover prior workers via team_list_workers
      const bundleTurn1 = createTeamworkToolBundle({
        cwd: workspace,
        toolsMode: 'full',
        providers,
        healthStore,
        sessionsDir,
        conversationId: 'conv-multi-turn-1',
      })
      const listed = await bundleTurn1.execute('team_list_workers', {})
      assert.equal(listed.ok, true)
      const listedData = JSON.parse(listed.output)
      assert.equal(listedData.total, 1)
      assert.equal(listedData.workers[0].sessionId, sid)

      // Passing role names instead of real sessionIds to team_wait_workers fails explicitly with availableWorkers
      const badWait = await bundleTurn1.execute('team_wait_workers', {
        sessionIds: ['高级工人2号 · 命令与联锁'],
        waitAll: false,
      })
      assert.equal(badWait.ok, false)
      assert.match(badWait.summary, /未找到指定 sessionId/)
      const badWaitData = JSON.parse(badWait.output)
      assert.deepEqual(badWaitData.notFoundIds, ['高级工人2号 · 命令与联锁'])
      assert.equal(badWaitData.availableWorkers[0].sessionId, sid)

      // Partial not_found surfaces in summary & output
      const mixedWait = await bundleTurn1.execute('team_wait_workers', {
        sessionIds: [sid, 'sa_missing_999'],
        waitAll: true,
      })
      assert.equal(mixedWait.ok, true)
      assert.match(mixedWait.summary, /无效 ID 1/)
      assert.deepEqual(JSON.parse(mixedWait.output).notFoundIds, ['sa_missing_999'])

      // team_cancel_worker & team_continue_worker return ok=false + availableWorkers on missing sessionId
      const badCancel = await bundleTurn1.execute('team_cancel_worker', { sessionId: '高级工人2号 · 命令与联锁' })
      assert.equal(badCancel.ok, false)
      assert.equal(JSON.parse(badCancel.output).availableWorkers[0].sessionId, sid)

      const badCont = await bundleTurn1.execute('team_continue_worker', { sessionId: 'sa_missing_999', prompt: '继续' })
      assert.equal(badCont.ok, false)
      assert.equal(JSON.parse(badCont.output).availableWorkers[0].sessionId, sid)
    } finally {
      server.close()
      clearMemorySessionsForTest()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('exposes live thinking/tool diagnostics to Lead without imposing hard turn caps, and lets Lead pause-and-summarize a running worker via team_cancel_worker(requestSummary=true)', async () => {
    clearMemorySessionsForTest()
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tw-lead-ctrl-'))
    const workspace = path.join(tmp, 'ws')
    const sessionsDir = path.join(tmp, 'sessions')
    const healthStore = path.join(tmp, 'health.json')
    fs.mkdirSync(workspace, { recursive: true })
    fs.writeFileSync(path.join(workspace, 'f1.txt'), 'alpha\nbeta\n', 'utf8')

    let callNum = 0
    let pendingSlowRes = null
    let summarySawEmptyTools = false
    let resumeSawTools = false
    const seenToolResults = []
    const seenSystems = []
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        callNum++
        const payload = JSON.parse(body || '{}')
        const sysMsg = (payload.messages || []).find(m => m.role === 'system')?.content || ''
        seenSystems.push(sysMsg)
        for (const m of (payload.messages || [])) {
          if (m.role === 'tool') seenToolResults.push(String(m.content || ''))
        }
        const userMsgs = (payload.messages || []).filter(m => m.role === 'user').map(m => String(m.content || ''))
        const latestUser = userMsgs[userMsgs.length - 1] || ''
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        if (latestUser.includes('阶段性总结')) {
          summarySawEmptyTools = !payload.tools || payload.tools.length === 0
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '【阶段总结】已确认 f1.txt 为 alpha/beta，待验证项：边界路径。' }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        if (latestUser.includes('继续深挖')) {
          resumeSawTools = Array.isArray(payload.tools) && payload.tools.length > 0
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '【续跑完成】边界路径核查完毕。' }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        if (callNum <= 2) {
          // Hallucinate unknown tool Task twice to verify Available tools hint + diagnostic signal
          res.write(`data: ${JSON.stringify({
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: `bad_call_${callNum}`,
                  type: 'function',
                  function: { name: 'Task', arguments: JSON.stringify({ query: `sub-${callNum}` }) },
                }],
              },
              finish_reason: null,
            }],
          })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        if (callNum === 3) {
          res.write(`data: ${JSON.stringify({
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: 'read_f1',
                  type: 'function',
                  function: { name: 'read_file', arguments: JSON.stringify({ path: 'f1.txt' }) },
                }],
              },
              finish_reason: null,
            }],
          })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        // Turn 4: stream reasoning and stay open so Lead can inspect live thinking + diagnostics and decide to pause & summarize
        pendingSlowRes = res
        res.write(`data: ${JSON.stringify({
          choices: [{
            delta: { reasoning_content: 'We already confirmed P0 finding in f1.txt (alpha/beta), now checking extra details...' },
            finish_reason: null,
          }],
        })}\n\n`)
        res.flushHeaders?.()
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    const providers = [{
      id: 'mock',
      name: 'Mock',
      protocol: 'openai',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-ctrl',
      models: ['kimi-k3.2-flash'],
    }]

    try {
      const bundle = createTeamworkToolBundle({
        cwd: workspace,
        toolsMode: 'web_readonly',
        providers,
        healthStore,
        sessionsDir,
        conversationId: 'conv-lead-ctrl',
        mixCfg: { maxChatToolTurns: -1 },
      })

      const spawnRes = await bundle.execute('team_spawn_worker', {
        role: '高级工人2号 · 深度审查',
        task: '深度检查 f1.txt',
        ref: 'mock::kimi-k3.2-flash',
      })
      assert.equal(spawnRes.ok, true)
      const sid = JSON.parse(spawnRes.output).sessionId

      // Wait briefly until worker reaches turn 4 thinking phase
      const waitSnap = await bundle.execute('team_wait_workers', {
        sessionIds: [sid],
        waitAll: false,
        timeoutMs: 1000,
      })
      assert.equal(waitSnap.ok, true)
      const waitItem = JSON.parse(waitSnap.output).results[0]
      assert.equal(waitItem.status, 'running')
      assert.equal(waitItem.maxTurns, -1, 'must respect user console unlimited setting (-1) with no hidden hard cap')
      assert.match(waitItem.live?.recentThinking || '', /confirmed P0 finding/)
      assert.ok(waitItem.toolBreakdown?.Task === 2)
      assert.ok((waitItem.signals || []).some(s => s.includes('调用未声明工具 2 次')))

      // Lead inspects worker via team_list_workers(sessionId) and sees live thinking & diagnostics
      const detailRes = await bundle.execute('team_list_workers', { sessionId: sid })
      assert.equal(detailRes.ok, true)
      const detail = JSON.parse(detailRes.output).workers[0]
      assert.match(detail.recentThinking || '', /confirmed P0 finding/)
      assert.equal(detail.toolBreakdown?.read_file, 1)
      assert.ok(seenToolResults.some(t => t.includes('Available tools:') && t.includes('read_file')))
      assert.ok(seenSystems.some(s => s.includes('工具纠偏')))

      // Lead autonomously decides to pause & request a tool-free checkpoint summary
      const pauseSum = await bundle.execute('team_cancel_worker', {
        sessionId: sid,
        requestSummary: true,
      })
      assert.equal(pauseSum.ok, true)
      assert.match(pauseSum.summary, /已暂停并获取阶段总结/)
      const sumData = JSON.parse(pauseSum.output)
      assert.equal(sumData.stoppedAndSummarized, true)
      assert.equal(summarySawEmptyTools, true)
      assert.match(sumData.answer, /【阶段总结】/)

      // Context and unlimited maxTurns are preserved so Lead can still continue the worker afterwards
      const contRes = await bundle.execute('team_continue_worker', {
        sessionId: sid,
        prompt: '继续深挖边界路径',
      })
      assert.equal(contRes.ok, true)
      assert.equal(resumeSawTools, true)
      assert.match(JSON.parse(contRes.output).answer, /【续跑完成】/)
    } finally {
      try { pendingSlowRes?.end() } catch {}
      server.close()
      clearMemorySessionsForTest()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('keeps read_only workers alive on turn end while cancelling unclosed workspace_write workers via reconcileRunningWorkersOnTurnEnd', async () => {
    clearMemorySessionsForTest()
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tw-keep-ro-'))
    const workspace = path.join(tmp, 'ws')
    const sessionsDir = path.join(tmp, 'sessions')
    const healthStore = path.join(tmp, 'health.json')
    fs.mkdirSync(workspace, { recursive: true })

    const openRes = []
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'working...' }, finish_reason: null }] })}\n\n`)
        res.flushHeaders?.()
        openRes.push(res)
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    const providers = [{
      id: 'mock',
      name: 'Mock',
      protocol: 'openai',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-ro',
      models: ['deepseek-v4-flash'],
    }]

    try {
      const bundle = createTeamworkToolBundle({
        cwd: workspace,
        toolsMode: 'full',
        perms: { isolateWorktree: false },
        providers,
        healthStore,
        sessionsDir,
        conversationId: 'conv-keep-ro',
      })
      const roSpawn = await bundle.execute('team_spawn_worker', { role: '只读研究员', task: '深查日志', mode: 'read_only' })
      const rwSpawn = await bundle.execute('team_spawn_worker', { role: '代码写手', task: '改文件', mode: 'workspace_write', isolateWorktree: false })
      const roSid = JSON.parse(roSpawn.output).sessionId
      const rwSid = JSON.parse(rwSpawn.output).sessionId

      const rec = await bundle.reconcileRunningWorkersOnTurnEnd()
      assert.deepEqual(rec.cancelledWritable, [rwSid])
      assert.equal(rec.keptReadOnly.length, 1)
      assert.equal(rec.keptReadOnly[0].sessionId, roSid)
      assert.equal(bundle.getWorkerStatus(roSid)?.status, 'running')
      assert.equal(bundle.getWorkerStatus(rwSid)?.status, 'cancelled')

      // Cleanup kept worker
      await bundle.cancelRunningWorkers()
    } finally {
      for (const r of openRes) { try { r.end() } catch {} }
      server.close()
      clearMemorySessionsForTest()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('supports dual-layer advisor strategy: ask_advisor (strong model + maxUses + no self-consult) and ask_main_agent (waiting_advisor -> continue resume)', async () => {
    clearMemorySessionsForTest()
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tw-advisor-'))
    const workspace = path.join(tmp, 'ws')
    const sessionsDir = path.join(tmp, 'sessions')
    const healthStore = path.join(tmp, 'health.json')
    fs.mkdirSync(workspace, { recursive: true })

    let workerStep = 0
    let advisorCalls = 0
    let selfWorkerSawAskAdvisor = null
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        const payload = JSON.parse(body || '{}')
        const model = payload.model
        const toolNames = (payload.tools || []).map(t => t.function?.name).filter(Boolean)
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })

        if (model === 'gpt-6.2-sol') {
          if (toolNames.length > 0) {
            // Spawned as a worker itself -> must NOT have ask_advisor (self-consult guard)
            selfWorkerSawAskAdvisor = toolNames.includes('ask_advisor')
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Advisor self-check done' }, finish_reason: null }] })}\n\n`)
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
            res.end('data: [DONE]\n\n')
            return
          }
          advisorCalls++
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '顾问建议：请采用状态机方案并先加单测保护。' }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }

        const userMsgs = (payload.messages || []).filter(m => m.role === 'user').map(m => String(m.content || ''))
        const latestUser = userMsgs[userMsgs.length - 1] || ''
        if (latestUser.includes('主代理拍板：选方案A')) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '已按主代理拍板的方案A与顾问建议完成全部任务。' }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }

        workerStep++
        if (workerStep === 1) {
          assert.ok(toolNames.includes('ask_advisor'), 'worker should receive ask_advisor tool')
          assert.ok(toolNames.includes('ask_main_agent'), 'worker should receive ask_main_agent tool')
          const advToolDef = (payload.tools || []).find(t => t.function?.name === 'ask_advisor')
          const sysMsg = (payload.messages || []).find(m => m.role === 'system')?.content || ''
          assert.match(String(advToolDef?.function?.description || ''), /dedicated advisor model/)
          assert.match(String(advToolDef?.function?.description || ''), /explicitly instructs you to consult the advisor/)
          assert.match(String(sysMsg), /explicitly instructs you to consult the advisor/)
          res.write(`data: ${JSON.stringify({
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: 'adv_1',
                  type: 'function',
                  function: { name: 'ask_advisor', arguments: JSON.stringify({ question: '联锁状态机怎么拆最安全？', category: 'architecture' }) },
                }],
              },
              finish_reason: null,
            }],
          })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        if (workerStep === 2) {
          // Try exceeding advisorMaxUses=1 -> should get quota message
          res.write(`data: ${JSON.stringify({
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: 'adv_2',
                  type: 'function',
                  function: { name: 'ask_advisor', arguments: JSON.stringify({ question: '再问一次' }) },
                }],
              },
              finish_reason: null,
            }],
          })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        // Step 3: escalate ambiguity to main agent via ask_main_agent
        const lastToolMsg = (payload.messages || []).filter(m => m.role === 'tool').pop()
        assert.match(String(lastToolMsg?.content || ''), /顾问咨询次数已用完/)
        res.write(`data: ${JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: 'ask_main_1',
                type: 'function',
                function: {
                  name: 'ask_main_agent',
                  arguments: JSON.stringify({
                    question: '旧接口需要保持向下兼容还是直接切换？',
                    options: ['方案A：保持兼容', '方案B：直接切换'],
                    urgency: 'decision',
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

    const providers = [{
      id: 'mock',
      name: 'Mock',
      protocol: 'openai',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-adv',
      models: ['deepseek-v4-flash', 'gpt-6.2-sol'],
    }]

    try {
      const bundle = createTeamworkToolBundle({
        cwd: workspace,
        toolsMode: 'web_readonly',
        providers,
        healthStore,
        sessionsDir,
        conversationId: 'conv-advisor-e2e',
        mixCfg: { teamworkRoles: { 顾问: 'mock::gpt-6.2-sol' } },
      })

      // 1. Self-consultation guard: when worker IS the advisor model, ask_advisor is omitted
      const selfSpawn = await bundle.execute('team_spawn_worker', {
        role: '顾问自跑',
        task: '自查',
        ref: 'mock::gpt-6.2-sol',
      })
      const selfSid = JSON.parse(selfSpawn.output).sessionId
      await bundle.execute('team_wait_workers', { sessionIds: [selfSid], waitAll: true, timeoutMs: 5000 })
      assert.equal(selfWorkerSawAskAdvisor, false)

      // 2. Normal worker auto-inherits 顾问 role -> calls ask_advisor -> hits maxUses=1 -> escalates via ask_main_agent
      const spawnRes = await bundle.execute('team_spawn_worker', {
        role: '高级工人',
        task: '改造联锁状态机',
        ref: 'mock::deepseek-v4-flash',
        advisorMaxUses: 1,
      })
      assert.equal(spawnRes.ok, true)
      const sid = JSON.parse(spawnRes.output).sessionId

      const waitRes = await bundle.execute('team_wait_workers', { sessionIds: [sid], waitAll: true, timeoutMs: 5000 })
      assert.equal(waitRes.ok, true)
      assert.match(waitRes.summary, /待主控答复 1/)
      const waitData = JSON.parse(waitRes.output)
      assert.deepEqual(waitData.waitingAdvisorIds, [sid])
      assert.equal(waitData.results[0].status, 'waiting_advisor')
      assert.equal(waitData.results[0].advisorUses, 1)
      assert.equal(waitData.results[0].advisorMaxUses, 1)
      assert.match(waitData.results[0].advisorRequest.question, /旧接口需要保持向下兼容/)
      assert.equal(advisorCalls, 1)

      // 3. Lead replies and resumes worker to completion
      const contRes = await bundle.execute('team_continue_worker', {
        sessionId: sid,
        prompt: '主代理拍板：选方案A，保持兼容。',
      })
      assert.equal(contRes.ok, true)
      const contData = JSON.parse(contRes.output)
      assert.equal(contData.status, 'completed')
      assert.match(contData.answer, /按主代理拍板的方案A/)
    } finally {
      server.close()
      clearMemorySessionsForTest()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('intercepts hallucinated ask_advisor calls when advisorRef="none" with fallback guidance against retrying or escalating', async () => {
    clearMemorySessionsForTest()
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tw-adv-disabled-'))
    const workspace = path.join(tmp, 'ws')
    const sessionsDir = path.join(tmp, 'sessions')
    const healthStore = path.join(tmp, 'health.json')
    fs.mkdirSync(workspace, { recursive: true })

    let step = 0
    let observedToolError = ''
    let sawAskAdvisorInSchema = null
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        const payload = JSON.parse(body || '{}')
        const toolNames = (payload.tools || []).map(t => t.function?.name).filter(Boolean)
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        step++
        if (step === 1) {
          sawAskAdvisorInSchema = toolNames.includes('ask_advisor')
          const sysMsg = (payload.messages || []).find(m => m.role === 'system')?.content || ''
          assert.match(String(sysMsg), /do NOT call `ask_main_agent` merely because an optional\/disabled tool/i)
          res.write(`data: ${JSON.stringify({
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: 'hallucinated_adv_1',
                  type: 'function',
                  function: { name: 'ask_advisor', arguments: JSON.stringify({ question: '测试强行调用禁用顾问' }) },
                }],
              },
              finish_reason: null,
            }],
          })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        const lastToolMsg = (payload.messages || []).filter(m => m.role === 'tool').pop()
        observedToolError = String(lastToolMsg?.content || '')
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '顾问已禁用，已按降级指引自行完成任务。' }, finish_reason: null }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
        res.end('data: [DONE]\n\n')
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    const providers = [{
      id: 'mock',
      name: 'Mock',
      protocol: 'openai',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-adv',
      models: ['minimax-m3.1-flash', 'gpt-6.2-sol'],
    }]

    try {
      const bundle = createTeamworkToolBundle({
        cwd: workspace,
        toolsMode: 'web_readonly',
        providers,
        healthStore,
        sessionsDir,
        conversationId: 'conv-advisor-disabled',
        mixCfg: { teamworkRoles: { 顾问: 'mock::gpt-6.2-sol' } },
      })

      const spawnRes = await bundle.execute('team_spawn_worker', {
        role: 'C组禁用验证',
        task: '请尝试调用 ask_advisor 并完成任务',
        ref: 'mock::minimax-m3.1-flash',
        advisorRef: 'none',
      })
      assert.equal(spawnRes.ok, true)
      const sid = JSON.parse(spawnRes.output).sessionId
      const waitRes = await bundle.execute('team_wait_workers', { sessionIds: [sid], waitAll: true, timeoutMs: 5000 })
      const waitData = JSON.parse(waitRes.output)
      assert.equal(sawAskAdvisorInSchema, false)
      assert.match(observedToolError, /已禁用第三方顾问模型/)
      assert.match(observedToolError, /请勿再次调用 ask_advisor/)
      assert.match(observedToolError, /不要仅因顾问不可用而调用 ask_main_agent/)
      assert.equal(waitData.results[0].status, 'completed')
      assert.equal((waitData.waitingAdvisorIds || []).length, 0)
    } finally {
      server.close()
      clearMemorySessionsForTest()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('supports delegation/handoff requests via ask_main_agent(urgency="delegate", proposedSubtasks) and flat peer spawning with disableTools wrap-up', async () => {
    clearMemorySessionsForTest()
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tw-delegate-'))
    const workspace = path.join(tmp, 'ws')
    const sessionsDir = path.join(tmp, 'sessions')
    const healthStore = path.join(tmp, 'health.json')
    fs.mkdirSync(workspace, { recursive: true })

    let sawDelegateSchema = false
    let sawDistinctionPrompt = false
    let handoffWrapSawNoTools = null
    let peerWorkerRan = false

    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        const payload = JSON.parse(body || '{}')
        const sysMsg = (payload.messages || []).find(m => m.role === 'system')?.content || ''
        const users = (payload.messages || []).filter(m => m.role === 'user').map(m => String(m.content || ''))
        const lastUser = users[users.length - 1] || ''
        const tools = payload.tools || []
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })

        if (lastUser.includes('接手剩余 3 个 VI')) {
          peerWorkerRan = true
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '平级接力工人已在干净上下文中完成剩余 3 个 VI。' }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }

        if (lastUser.includes('批准串行接力，请输出交接摘要')) {
          handoffWrapSawNoTools = tools.length === 0
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '交接摘要：前 2 个 VI 已验收通过，剩余 3 个 VI 待新工人处理。' }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }

        const askMainDef = tools.find(t => t.function?.name === 'ask_main_agent')
        if (askMainDef?.function?.parameters?.properties?.urgency?.enum?.includes('delegate')
          && askMainDef?.function?.parameters?.properties?.proposedSubtasks
          && askMainDef?.function?.parameters?.properties?.delegateMode) {
          sawDelegateSchema = true
        }
        if (/Distinguish escalation paths cleanly/.test(sysMsg) && /ask_advisor/.test(sysMsg) && /urgency `"delegate"`/.test(sysMsg)) {
          sawDistinctionPrompt = true
        }

        res.write(`data: ${JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: 'ask_main_delegate_1',
                type: 'function',
                function: {
                  name: 'ask_main_agent',
                  arguments: JSON.stringify({
                    urgency: 'delegate',
                    delegateMode: 'handoff',
                    question: '前 2 个核心 VI 已完成但上下文较重，申请由干净上下文新工人接力剩余 3 个 VI。',
                    context: '已完成 UI_Auto_Cycle_FGV.vi 与 UI_SubMain_Update_States_PLC.vi。',
                    proposedSubtasks: [
                      {
                        role: 'LabVIEW 剩余 VI 接力工人',
                        mode: 'workspace_write',
                        files: ['UI_Format_SubMain_Diag.vi', 'UI_SG_Eval_Motors_Coverage.vi', 'UI_Compute_Safety_Gates.vi'],
                        task: '按审查报告修复第 3-5 个 VI 并校验图标与 execState',
                        reason: '独占 LabVIEW 须串行，且新上下文可清空前 80 轮调试负担',
                      },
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

    const providers = [{
      id: 'mock',
      name: 'Mock',
      protocol: 'openai',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-del',
      models: ['deepseek-v4-flash', 'gpt-6.2-sol'],
    }]

    try {
      const bundle = createTeamworkToolBundle({
        cwd: workspace,
        toolsMode: 'full',
        providers,
        healthStore,
        sessionsDir,
        conversationId: 'conv-delegate-handoff',
        mixCfg: { teamworkRoles: { 顾问: 'mock::gpt-6.2-sol' } },
      })

      const spawnRes = await bundle.execute('team_spawn_worker', {
        role: 'LabVIEW 修复工人',
        task: '串行修复 5 个 VI',
        ref: 'mock::deepseek-v4-flash',
        mode: 'workspace_write',
        isolateWorktree: false,
      })
      assert.equal(spawnRes.ok, true)
      const sid1 = JSON.parse(spawnRes.output).sessionId

      const waitRes = await bundle.execute('team_wait_workers', { sessionIds: [sid1], waitAll: true, timeoutMs: 5000 })
      assert.equal(waitRes.ok, true)
      assert.match(waitRes.summary, /待审批拆分 1/)
      const waitData = JSON.parse(waitRes.output)
      assert.equal(sawDelegateSchema, true)
      assert.equal(sawDistinctionPrompt, true)
      assert.deepEqual(waitData.waitingAdvisorIds, [sid1])
      assert.deepEqual(waitData.delegateRequestIds, [sid1])
      assert.match(waitData.delegateGuidance || '', /proposedSubtasks/)
      const reqObj = waitData.results[0].advisorRequest
      assert.equal(reqObj.urgency, 'delegate')
      assert.equal(reqObj.delegateMode, 'handoff')
      assert.equal(reqObj.proposedSubtasks.length, 1)
      assert.equal(reqObj.proposedSubtasks[0].role, 'LabVIEW 剩余 VI 接力工人')
      assert.deepEqual(reqObj.proposedSubtasks[0].files, ['UI_Format_SubMain_Diag.vi', 'UI_SG_Eval_Motors_Coverage.vi', 'UI_Compute_Safety_Gates.vi'])

      // Lead approves serial handoff: wrap up original worker with disableTools=true
      const wrapRes = await bundle.execute('team_continue_worker', {
        sessionId: sid1,
        disableTools: true,
        prompt: '批准串行接力，请输出交接摘要后结束。',
      })
      assert.equal(wrapRes.ok, true)
      assert.equal(handoffWrapSawNoTools, true)
      const wrapData = JSON.parse(wrapRes.output)
      assert.equal(wrapData.status, 'completed')
      assert.match(wrapData.answer, /交接摘要/)

      // Lead spawns a flat peer worker with clean context
      const peerSpawn = await bundle.execute('team_spawn_worker', {
        role: 'LabVIEW 剩余 VI 接力工人',
        task: `接手剩余 3 个 VI。上游交接：${wrapData.answer}`,
        ref: 'mock::deepseek-v4-flash',
        mode: 'workspace_write',
        isolateWorktree: false,
      })
      const sid2 = JSON.parse(peerSpawn.output).sessionId
      const peerWait = await bundle.execute('team_wait_workers', { sessionIds: [sid2], waitAll: true, timeoutMs: 5000 })
      const peerData = JSON.parse(peerWait.output)
      assert.equal(peerWorkerRan, true)
      assert.equal(peerData.results[0].status, 'completed')
      assert.match(peerData.results[0].answer, /干净上下文中完成剩余 3 个 VI/)
    } finally {
      server.close()
      clearMemorySessionsForTest()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('injects Jev routing instructions into Lead prompt only when jev MCP is mounted while keeping workers free of jev', () => {
    const providers = [{
      id: 'p1',
      name: 'Magpie',
      protocol: 'openai',
      baseUrl: 'https://example.invalid/v1',
      apiKey: 'sk-test',
      models: ['group/deepseek-v4-flash', 'codex/gpt-6.2-sol'],
    }]
    const withoutJev = buildTeamworkSystemPrompt({
      providers,
      mixCfg: { mcpServers: ['labview-mcp_labview', 'agy-mnemon_mnemon'] },
      mcpServers: [{ id: 'labview-mcp_labview', alias: 'labview' }],
    })
    assert.doesNotMatch(withoutJev, /jev_decide/)

    const withJev = buildTeamworkSystemPrompt({
      providers,
      mixCfg: { mcpServers: ['jev', 'agy-mnemon_mnemon'] },
      mcpServers: [{ id: 'jev', alias: 'jev' }, { id: 'agy-mnemon_mnemon', alias: 'mnemon' }],
    })
    assert.match(withJev, /Jev 智能选模与定档/)
    assert.match(withJev, /jev_decide/)
    assert.match(withJev, /切勿把 `jev` 传入工人的 `mcpServers`/)
  })
})

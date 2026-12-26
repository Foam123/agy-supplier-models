import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  buildMixPolicyMessage,
  loadMixConfig,
  recordConversationWorkspace,
  listRecentConversations,
  resolveConversationForWorkspace,
  resolveImplicitConversation,
  resolveWorkspaceForConversation,
  saveActiveConversation,
  saveActiveWorkspace,
  saveMixConfig,
  syncExecutorRuleFile,
} from '../mix_settings.mjs'

const HOOK_PATH = fileURLToPath(new URL('../../../hooks/mix_policy_hook.mjs', import.meta.url))

function runHook(inputObj, envOverrides) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...envOverrides },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.on('error', reject)
    child.on('exit', code => {
      try {
        resolve({ code, stderr, output: JSON.parse(stdout || '{}') })
      } catch (err) {
        reject(new Error(`Hook stdout not JSON (${stdout}): ${err.message}`))
      }
    })
    child.stdin.end(JSON.stringify(inputObj))
  })
}

describe('mix_settings.mjs and PreInvocation mix_policy_hook.mjs', () => {
  it('persists mix config and builds redacted autonomous policy directives', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mix-'))
    const store = path.join(tmp, 'mix-settings.json')

    assert.deepEqual(loadMixConfig(store), { blindReviewMix: false, swarmMix: false, chatToolsMode: 'web_readonly', updatedAt: '' })
    const saved = saveMixConfig({ blindReviewMix: true, swarmMix: false }, store)
    assert.equal(saved.blindReviewMix, true)
    assert.equal(saved.swarmMix, false)
    assert.ok(saved.updatedAt)

    const catalog = [{
      id: 'p1', name: 'WorkBuddy', protocol: 'openai',
      baseUrl: 'http://127.0.0.1:9999/v1', apiKey: 'sk-never-leak-this-secret',
      models: ['glm-5.3', 'kimi-k3.1-pro'],
    }]
    assert.equal(buildMixPolicyMessage({ blindReviewMix: false, swarmMix: false }, catalog), '')
    const msg = buildMixPolicyMessage(saved, catalog)
    assert.match(msg, /glm-5\.3/)
    assert.match(msg, /supplier_parallel/)
    assert.match(msg, /自行判断/)
    assert.equal(msg.includes('sk-never-leak'), false)

    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('injects policy on activation, avoids duplicates, updates on toggle, and notifies on deactivation', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-'))
    const mixStore = path.join(tmp, 'mix.json')
    const hookState = path.join(tmp, 'hook-state.json')
    const localCatalog = path.join(tmp, 'local.json')
    const missingShared = path.join(tmp, 'shared-missing.json')

    fs.writeFileSync(localCatalog, JSON.stringify({
      providers: [{
        id: 'wb', name: 'WorkBuddy', protocol: 'openai',
        baseUrl: 'http://127.0.0.1:8317/v1', apiKey: 'sk-hook-secret-1234',
        models: ['glm-5.3', 'deepseek-v4.1-flash'],
      }],
    }))

    const env = {
      AGY_SUPPLIER_MIX_STORE: mixStore,
      AGY_SUPPLIER_HOOK_STATE: hookState,
      AGY_SUPPLIER_LOCAL_STORE: localCatalog,
      AGY_SUPPLIER_SHARED_STORE: missingShared,
    }

    // 1. Both switches off -> {}
    const r0 = await runHook({ conversationId: 'conv-1', invocationNum: 0 }, env)
    assert.equal(r0.code, 0)
    assert.deepEqual(r0.output, {})

    // 2. Enable blindReviewMix -> injects directive without leaking key on invocationNum 0
    saveMixConfig({ blindReviewMix: true, swarmMix: false }, mixStore)
    const rFollowUp = await runHook({ conversationId: 'conv-1', invocationNum: 1 }, env)
    assert.deepEqual(rFollowUp.output, {})

    const r1 = await runHook({ conversationId: 'conv-1', invocationNum: 0 }, env)
    assert.equal(r1.code, 0)
    assert.equal(r1.output.injectSteps.length, 1)
    const injected1 = r1.output.injectSteps[0].systemMessage.systemMessage
    assert.match(injected1, /多模型并发盲评混合第三方=开启/)
    assert.match(injected1, /supplier_parallel/)
    assert.equal(injected1.includes('sk-hook-secret'), false)

    // 3. Same conversation & unchanged state -> {} (no spam)
    const r2 = await runHook({ conversationId: 'conv-1', invocationNum: 0 }, env)
    assert.deepEqual(r2.output, {})

    // 4. Enable swarmMix too -> injects updated directive
    saveMixConfig({ blindReviewMix: true, swarmMix: true }, mixStore)
    const r3 = await runHook({ conversationId: 'conv-1', invocationNum: 0 }, env)
    const injected3 = r3.output.injectSteps[0].systemMessage.systemMessage
    assert.match(injected3, /蜂群模式混合启用第三方=开启/)
    assert.match(injected3, /supplier_agent_run/)

    // 5. Turn both off -> injects one-time deactivation notice, then {}
    saveMixConfig({ blindReviewMix: false, swarmMix: false }, mixStore)
    const r4 = await runHook({ conversationId: 'conv-1', invocationNum: 0 }, env)
    assert.match(r4.output.injectSteps[0].systemMessage.systemMessage, /已关闭/)
    const r5 = await runHook({ conversationId: 'conv-1', invocationNum: 0 }, env)
    assert.deepEqual(r5.output, {})

    const hooksJson = JSON.parse(fs.readFileSync(new URL('../../../hooks.json', import.meta.url), 'utf8'))
    assert.equal(hooksJson['agy-supplier-mix-policy'].enabled, true)

    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('respects blindReviewPreferred, swarmPreferred, excludeFromAutoMix, and re-injects when presets change', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-preset-'))
    const mixStore = path.join(tmp, 'mix.json')
    const hookState = path.join(tmp, 'hook-state.json')
    const localCatalog = path.join(tmp, 'local.json')
    const missingShared = path.join(tmp, 'shared-missing.json')

    fs.writeFileSync(localCatalog, JSON.stringify({
      providers: [{
        id: 'gw', name: 'Gateway', protocol: 'openai',
        baseUrl: 'http://127.0.0.1:9000/v1', apiKey: 'sk-preset-secret',
        models: ['model-pro', 'model-fast', 'model-mid', 'model-lite'],
      }],
    }))

    const env = {
      AGY_SUPPLIER_MIX_STORE: mixStore,
      AGY_SUPPLIER_HOOK_STATE: hookState,
      AGY_SUPPLIER_LOCAL_STORE: localCatalog,
      AGY_SUPPLIER_SHARED_STORE: missingShared,
    }

    saveMixConfig({
      blindReviewMix: true,
      swarmMix: true,
      blindReviewPreferred: ['gw::model-pro', 'gw::model-mid'],
      swarmPreferred: ['gw::model-fast', 'gw::model-mid'],
      excludeFromAutoMix: ['gw::model-lite'],
    }, mixStore)

    const r1 = await runHook({ conversationId: 'conv-p', invocationNum: 0 }, env)
    const msg1 = r1.output.injectSteps[0].systemMessage.systemMessage
    assert.match(msg1, /盲评首选优先级.*1\) gw::model-pro → 2\) gw::model-mid/)
    assert.match(msg1, /蜂群首选优先级.*1\) gw::model-fast → 2\) gw::model-mid/)
    assert.match(msg1, /仅手动点名可用（已移出自动调度）：gw::model-lite/)
    const catalogLine = msg1.split('\n').find(l => l.startsWith('- Gateway'))
    assert.ok(catalogLine)
    assert.equal(catalogLine.includes('gw::model-lite'), false)

    saveMixConfig({ blindReviewPreferred: ['gw::model-mid', 'gw::model-pro'] }, mixStore)
    const r2 = await runHook({ conversationId: 'conv-p', invocationNum: 0 }, env)
    const msg2 = r2.output.injectSteps[0].systemMessage.systemMessage
    assert.match(msg2, /1\) gw::model-mid → 2\) gw::model-pro/)

    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('syncs and removes zero-hook AGENTS.md rule file when orchestratorExecutor is set or cleared', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rule-'))
    const store = path.join(tmp, 'mix.json')
    const rulePath = path.join(tmp, 'rules', 'AGENTS.md')

    saveMixConfig({ orchestratorExecutor: 'prov_42c8cfeeef70::glm-5.3', orchestratorExecutorReasoning: 'high' }, store, { rulePath })
    assert.equal(fs.existsSync(rulePath), true)
    const content = fs.readFileSync(rulePath, 'utf8')
    assert.match(content, /prov_42c8cfeeef70::glm-5\.3/)
    assert.match(content, /思考强度：`high`/)
    assert.match(content, /reasoning: "high"/)
    assert.match(content, /supplier_agent_run/)

    saveMixConfig({ orchestratorExecutorReasoning: '' }, store, { rulePath })
    const noEffortContent = fs.readFileSync(rulePath, 'utf8')
    assert.doesNotMatch(noEffortContent, /reasoning:/)

    saveMixConfig({ orchestratorExecutor: '' }, store, { rulePath })
    assert.equal(fs.existsSync(rulePath), false)

    const direct = syncExecutorRuleFile({ orchestratorExecutor: 'wb::m1', orchestratorExecutorReasoning: 'invalid' }, rulePath)
    assert.equal(direct.active, true)
    assert.equal(fs.existsSync(rulePath), true)
    assert.doesNotMatch(fs.readFileSync(rulePath, 'utf8'), /invalid/)

    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('resolveImplicitConversation only binds when exactly one conversation is active', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-implicit-'))
    const bindingsPath = path.join(tmp, 'active-bindings.json')
    const activeConversationPath = path.join(tmp, 'active-conversation.json')
    const wsA = path.join(tmp, 'A')
    const wsB = path.join(tmp, 'B')
    const opts = { bindingsPath, activeConversationPath }
    try {
      // Nothing recorded -> empty, not ambiguous
      assert.deepEqual(resolveImplicitConversation(opts), { conversationId: '', ambiguous: false, source: 'global', candidates: [] })

      // Single active chat -> binds with or without cwd
      recordConversationWorkspace({ conversationId: 'conv-one', cwd: wsA }, bindingsPath)
      saveActiveConversation('conv-one', activeConversationPath)
      assert.equal(resolveImplicitConversation(opts).conversationId, 'conv-one')
      assert.equal(resolveImplicitConversation({ ...opts, cwd: wsA }).conversationId, 'conv-one')

      // Second chat in another workspace -> global ambiguous, per-workspace still exact
      recordConversationWorkspace({ conversationId: 'conv-two', cwd: wsB }, bindingsPath)
      const g = resolveImplicitConversation(opts)
      assert.equal(g.ambiguous, true)
      assert.deepEqual(new Set(g.candidates), new Set(['conv-one', 'conv-two']))
      assert.equal(resolveImplicitConversation({ ...opts, cwd: wsA }).conversationId, 'conv-one')
      assert.equal(resolveImplicitConversation({ ...opts, cwd: `${wsB}${path.sep}` }).conversationId, 'conv-two')

      // Third chat in workspace A -> workspace A ambiguous
      recordConversationWorkspace({ conversationId: 'conv-three', cwd: wsA }, bindingsPath)
      const a = resolveImplicitConversation({ ...opts, cwd: wsA })
      assert.equal(a.ambiguous, true)
      assert.equal(a.conversationId, '')

      // After the activity window passes, nothing counts as active any more
      const later = Date.now() + 16 * 60_000
      assert.equal(listRecentConversations({ ...opts, now: later }).length, 0)
      assert.equal(resolveImplicitConversation({ ...opts, now: later }).ambiguous, false)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('keeps concurrent conversation<->workspace bindings isolated and prevents cross-chat clobbering', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bind-'))
    const bindingsStore = path.join(tmp, 'active-bindings.json')
    const convStore = path.join(tmp, 'active-conversation.json')
    const wsStore = path.join(tmp, 'active-workspace.json')

    const prevBindings = process.env.AGY_SUPPLIER_ACTIVE_BINDINGS_STORE
    const prevConv = process.env.AGY_SUPPLIER_ACTIVE_CONVERSATION_STORE
    const prevWs = process.env.AGY_SUPPLIER_ACTIVE_WORKSPACE_STORE
    const prevEnvConv = process.env.ANTIGRAVITY_CONVERSATION_ID
    const prevMix = process.env.AGY_SUPPLIER_MIX_STORE
    const wsA = path.join(tmp, 'AZToolbox')
    const wsB = path.join(tmp, '585-ICES')
    fs.mkdirSync(wsA, { recursive: true })
    fs.mkdirSync(wsB, { recursive: true })

    try {
      process.env.AGY_SUPPLIER_ACTIVE_BINDINGS_STORE = bindingsStore
      process.env.AGY_SUPPLIER_ACTIVE_CONVERSATION_STORE = convStore
      process.env.AGY_SUPPLIER_ACTIVE_WORKSPACE_STORE = wsStore
      process.env.AGY_SUPPLIER_MIX_STORE = path.join(tmp, 'mix.json')
      delete process.env.ANTIGRAVITY_CONVERSATION_ID

      // Record both chats' bindings
      assert.equal(recordConversationWorkspace({ conversationId: 'conv-az-1111', cwd: wsA }, bindingsStore), true)
      assert.equal(recordConversationWorkspace({ conversationId: 'conv-ices-2222', cwd: wsB }, bindingsStore), true)

      // Even after trailing slash / file URI normalization, both resolve independently
      assert.equal(resolveConversationForWorkspace(wsA, bindingsStore), 'conv-az-1111')
      assert.equal(resolveConversationForWorkspace(wsB, bindingsStore), 'conv-ices-2222')
      assert.equal(resolveWorkspaceForConversation('conv-az-1111', bindingsStore), wsA)
      assert.equal(resolveWorkspaceForConversation('conv-ices-2222', bindingsStore), wsB)
      if (process.platform === 'win32') {
        const uriA = `file:///${wsA.replace(/\\/g, '/')}/`
        assert.equal(resolveConversationForWorkspace(uriA, bindingsStore), 'conv-az-1111')
      }

      // Simulate Chat B clobbering both global singletons right before Chat A spawns a worker
      saveActiveConversation('conv-ices-2222', convStore)
      saveActiveWorkspace(wsB, wsStore)

      const { createAgentSession } = await import('../agent.mjs')
      const providers = [{
        id: 'mock', name: 'Mock', protocol: 'openai',
        baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'sk-test', models: ['m1'],
      }]

      // Case 1: explicit cwd of Chat A (no conversationId) -> binds to Chat A, NOT Chat B
      const s1 = await createAgentSession({
        ref: 'mock::m1', task: 'test', cwd: wsA, mode: 'read_only', providers,
      })
      assert.equal(s1.parentConversationId, 'conv-az-1111')
      assert.equal(s1.cwd, wsA)

      // Case 2: explicit conversationId of Chat A (no cwd) -> uses Chat A workspace, NOT Chat B
      const s2 = await createAgentSession({
        ref: 'mock::m1', task: 'test', conversationId: 'conv-az-1111', mode: 'read_only', providers,
      })
      assert.equal(s2.parentConversationId, 'conv-az-1111')
      assert.equal(s2.cwd, wsA)

      // Case 3: neither conversationId nor cwd while 2 chats are active -> refuse to guess (no wrong-workspace worker)
      await assert.rejects(
        () => createAgentSession({ ref: 'mock::m1', task: 'test', mode: 'read_only', providers }),
        /补传 conversationId/,
      )

      // Case 4: a second chat opens in the SAME workspace A; cwd given, no conversationId -> unbound + warning, not misbound
      assert.equal(recordConversationWorkspace({ conversationId: 'conv-az-3333', cwd: wsA }, bindingsStore), true)
      const s4 = await createAgentSession({ ref: 'mock::m1', task: 'test', cwd: wsA, mode: 'read_only', providers })
      assert.equal(s4.parentConversationId, '')
      assert.equal(s4.cwd, wsA)
      assert.ok(s4.guardrailWarnings.some(w => /未绑定/.test(w)))

      // Case 5: explicit conversationId still wins in the shared workspace
      const s5 = await createAgentSession({ ref: 'mock::m1', task: 'test', conversationId: 'conv-az-3333', mode: 'read_only', providers })
      assert.equal(s5.parentConversationId, 'conv-az-3333')
      assert.equal(s5.cwd, wsA)
      assert.equal(s5.guardrailWarnings.length, 0)
    } finally {
      if (prevBindings === undefined) delete process.env.AGY_SUPPLIER_ACTIVE_BINDINGS_STORE
      else process.env.AGY_SUPPLIER_ACTIVE_BINDINGS_STORE = prevBindings
      if (prevConv === undefined) delete process.env.AGY_SUPPLIER_ACTIVE_CONVERSATION_STORE
      else process.env.AGY_SUPPLIER_ACTIVE_CONVERSATION_STORE = prevConv
      if (prevWs === undefined) delete process.env.AGY_SUPPLIER_ACTIVE_WORKSPACE_STORE
      else process.env.AGY_SUPPLIER_ACTIVE_WORKSPACE_STORE = prevWs
      if (prevEnvConv === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID
      else process.env.ANTIGRAVITY_CONVERSATION_ID = prevEnvConv
      if (prevMix === undefined) delete process.env.AGY_SUPPLIER_MIX_STORE
      else process.env.AGY_SUPPLIER_MIX_STORE = prevMix
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})

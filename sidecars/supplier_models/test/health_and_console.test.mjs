import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import {
  isCoolingDown,
  loadHealthStore,
  normalizeFamily,
  parseCooldownUntil,
  pickFallbackModel,
  recordFailure,
  recordSuccess,
  resetHealth,
} from '../health.mjs'
import { SIDE_PANEL_HTML } from '../main.mjs'
import { renderConsoleAppHtml } from '../console_app.mjs'
import { buildMixPolicyMessage, loadMixConfig, saveMixConfig } from '../mix_settings.mjs'
import { probeModel } from '../provider.mjs'

describe('health.mjs circuit breaker, EWMA latency, fallback, and console UI', () => {
  let server
  let baseUrl = ''

  before(async () => {
    server = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}')
        if (parsed.model === 'kimi-k3.1-pro') {
          res.writeHead(503, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            error: {
              code: 503,
              message: '无可用账号: 最早恢复=2026-11-29 01:41:44',
              type: 'no_available_account',
            },
          }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    baseUrl = `http://127.0.0.1:${server.address().port}`
  })

  after(async () => {
    await new Promise(resolve => server.close(resolve))
  })

  it('parses Chinese cooldown timestamps, Retry-After, and consecutive failures', () => {
    const now = Date.parse('2026-11-29T00:10:00')
    const ts1 = parseCooldownUntil('HTTP 503: 无可用账号，最早恢复=2026-11-29 01:41:44', now)
    assert.equal(ts1, Date.parse('2026-11-29T01:41:44'))

    const ts2 = parseCooldownUntil('HTTP 429 retry-after: 45', now)
    assert.equal(ts2, now + 45_000)

    const ts3 = parseCooldownUntil('HTTP 503 overloaded', now)
    assert.equal(ts3, now + 300_000)
    assert.equal(parseCooldownUntil('HTTP 404: JoyCode is switched off in Magpie', now), now + 300_000)

    assert.equal(parseCooldownUntil('invalid JSON body', now), 0)
  })

  it('tracks EWMA latency, prefers same-family healthy fallback, and supports resetHealth', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hlth-'))
    const store = path.join(tmp, 'health.json')

    recordSuccess('p2::kimi-k31', 1000, store)
    recordSuccess('p2::kimi-k31', 500, store)
    const entry = loadHealthStore(store)['p2::kimi-k31']
    assert.equal(entry.status, 'ok')
    assert.equal(entry.ewmaMs, 850)
    assert.equal(entry.okCount, 2)

    recordFailure('p1::kimi-k3.1-pro', 'HTTP 503: no_available_account', store)
    assert.equal(isCoolingDown('p1::kimi-k3.1-pro', store).cooling, true)

    assert.equal(normalizeFamily('kimi-k3.1-pro'), 'kimi')
    assert.equal(normalizeFamily('kimi-k31'), 'kimi')

    const providers = [
      { id: 'p1', name: 'WB', protocol: 'openai', baseUrl: `${baseUrl}/v1`, apiKey: 'k1', models: ['kimi-k3.1-pro', 'glm-5.3'] },
      { id: 'p2', name: 'BD', protocol: 'openai', baseUrl: `${baseUrl}/v1`, apiKey: 'k2', models: ['kimi-k31'] },
    ]
    const fb = pickFallbackModel('p1::kimi-k3.1-pro', providers, { storePath: store })
    assert.equal(fb.ref, 'p2::kimi-k31')

    const dsProviders = [
      { id: 'm', name: 'Magpie', protocol: 'openai', baseUrl: `${baseUrl}/v1`, apiKey: 'k1', models: ['group/deepseek-v4-flash', 'joycode/deepseek-v4.1-flash', 'auto/minimax-m4'] },
    ]
    recordSuccess('m::auto/minimax-m4', 1500, store)
    recordFailure('m::joycode/deepseek-v4.1-flash', 'HTTP 404: JoyCode is switched off', store)
    const rawStore = loadHealthStore(store)
    rawStore['m::joycode/deepseek-v4.1-flash'].cooldownUntil = 0
    rawStore['m::joycode/deepseek-v4.1-flash'].status = 'error'
    fs.writeFileSync(store, JSON.stringify(rawStore, null, 2), 'utf8')
    const fb2 = pickFallbackModel('m::group/deepseek-v4-flash', dsProviders, { storePath: store })
    assert.equal(fb2.ref, 'm::auto/minimax-m4')

    resetHealth('p1::kimi-k3.1-pro', store)
    assert.equal(isCoolingDown('p1::kimi-k3.1-pro', store).cooling, false)
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('probes models via probeModel and annotates cooldown/latency in buildMixPolicyMessage', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-probe-'))
    const store = path.join(tmp, 'health.json')
    const providers = [
      { id: 'p1', name: 'WB', protocol: 'openai', baseUrl: `${baseUrl}/v1`, apiKey: 'k1', models: ['kimi-k3.1-pro', 'glm-5.3'] },
    ]

    const okProbe = await probeModel('p1::glm-5.3', { providers, healthStore: store })
    assert.equal(okProbe.ok, true)
    const badProbe = await probeModel('p1::kimi-k3.1-pro', { providers, healthStore: store })
    assert.equal(badProbe.ok, false)

    const policy = buildMixPolicyMessage({ blindReviewMix: true, swarmMix: true }, providers, loadHealthStore(store))
    assert.match(policy, /glm-5\.3 \(p1::glm-5\.3\) \[~/)
    assert.match(policy, /kimi-k3\.1-pro \(p1::kimi-k3\.1-pro\) \[冷却中/)

    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('renders unified interactive console HTML safely with preload, token header, and controls', () => {
    assert.equal(SIDE_PANEL_HTML.includes('.innerHTML'), false)
    assert.ok(SIDE_PANEL_HTML.includes('/preload.js'))
    assert.ok(SIDE_PANEL_HTML.includes('x-sidecar-token'))
    assert.ok(SIDE_PANEL_HTML.includes('/api/mix'))
    assert.ok(SIDE_PANEL_HTML.includes('/api/probe'))
    assert.ok(SIDE_PANEL_HTML.includes('/api/health/reset'))
    assert.ok(SIDE_PANEL_HTML.includes('/api/workspace'))
    assert.ok(SIDE_PANEL_HTML.includes('/api/ssh/push'))
    assert.ok(SIDE_PANEL_HTML.includes('remoteContext'))
    assert.ok(SIDE_PANEL_HTML.includes('orchestratorExecutor'))
    assert.ok(SIDE_PANEL_HTML.includes('orchestratorExecutorReasoning'))
    assert.ok(SIDE_PANEL_HTML.includes('不限'))
    assert.ok(SIDE_PANEL_HTML.includes('/api/session/merge-worktree'))
    assert.ok(SIDE_PANEL_HTML.includes('orchBox'))
    assert.equal(SIDE_PANEL_HTML.includes('<select'), false)
    assert.ok(SIDE_PANEL_HTML.includes('onWorkspaceChange'))
    assert.ok(SIDE_PANEL_HTML.includes('完整对话'))
    assert.ok(SIDE_PANEL_HTML.includes('工具轨迹'))
    assert.ok(SIDE_PANEL_HTML.includes('实时输出'))

    assert.ok(SIDE_PANEL_HTML.includes('双层顾问策略'))
    assert.ok(SIDE_PANEL_HTML.includes('advisorEnabled'))
    assert.ok(SIDE_PANEL_HTML.includes('advisorRef'))
    assert.ok(SIDE_PANEL_HTML.includes('advisorReasoning'))
    assert.ok(SIDE_PANEL_HTML.includes('advisorMaxUses'))
    assert.ok(SIDE_PANEL_HTML.includes('enableAskMain'))

    const sideScript = SIDE_PANEL_HTML.match(/<script>([\s\S]*)<\/script>/)?.[1] || ''
    assert.doesNotThrow(() => new Function(sideScript))
    assert.equal(/\/\^codex\/\/i/.test(sideScript), false, 'escaped regex in template literal must not collapse into division by i')

    const consoleHtml = renderConsoleAppHtml('1.9.0')
    assert.equal(consoleHtml.includes('.innerHTML'), false)
    assert.ok(consoleHtml.includes('完整对话'))
    assert.ok(consoleHtml.includes('工具轨迹'))
    assert.ok(consoleHtml.includes('refreshExpandedDetails'))
    assert.ok(consoleHtml.includes('app_session_cancel'))
    assert.ok(consoleHtml.includes('双层顾问策略'))
    assert.ok(consoleHtml.includes('advisorEnabled'))
    assert.ok(consoleHtml.includes('advisorMaxUses'))
    assert.ok(consoleHtml.includes('enableAskMain'))
    const appScript = consoleHtml.match(/<script>([\s\S]*)<\/script>/)?.[1] || ''
    assert.doesNotThrow(() => new Function(appScript))
    assert.equal(/\/\^codex\/\/i/.test(appScript), false, 'escaped regex in template literal must not collapse into division by i')

    // Execute console_app render() against a lightweight mock DOM with codex quota groups & telemetry to prove zero runtime ReferenceError/TypeError.
    const mockEls = new Map()
    const makeMockEl = (tag = 'div', id = '') => {
      const el = {
        tagName: tag.toUpperCase(),
        id,
        className: '',
        textContent: '',
        value: '',
        disabled: false,
        checked: false,
        title: '',
        type: '',
        style: {},
        dataset: {},
        children: [],
        append(...items) { this.children.push(...items) },
        appendChild(item) { this.children.push(item); return item },
        replaceChildren(...items) { this.children = [...items] },
        addEventListener() {},
        setAttribute() {},
        getAttribute() { return null },
        querySelectorAll() { return [] },
        classList: { add() {}, remove() {}, toggle() {} },
      }
      if (id) mockEls.set(id, el)
      return el
    }
    for (const m of consoleHtml.matchAll(/\bid="([^"]+)"/g)) makeMockEl('div', m[1])
    const renderFn = new Function('window', 'document', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'ResizeObserver', `${appScript}\n;return renderAll;`)
    const runRender = renderFn(
      { parent: { postMessage() {} }, addEventListener() {} },
      {
        documentElement: { setAttribute() {}, style: { setProperty() {} }, scrollHeight: 800, scrollWidth: 600 },
        body: { scrollHeight: 800, scrollWidth: 600 },
        getElementById: id => mockEls.get(id) || makeMockEl('div', id),
        createElement: tag => makeMockEl(tag),
        createTextNode: s => ({ textContent: String(s) }),
      },
      () => 1,
      () => {},
      () => 1,
      () => {},
      fn => { fn(); return 1 },
      class { observe() {} },
    )
    assert.doesNotThrow(() => runRender({
      version: '1.9.1',
      providers: 1,
      models: 2,
      activeWorkspace: 'H:\\Study\\2026\\AI Test',
      mixConfig: { teamworkMix: true, contextWindows: {} },
      effectivePermissions: { allowExternalPaths: true },
      availableMcpServers: [],
      catalog: [{
        id: 'provA',
        name: 'Magpie',
        protocol: 'openai',
        models: [
          { ref: 'provA::codex/gpt-6.3-astra', model: 'codex/gpt-6.3-astra', contextWindow: 400000 },
          { ref: 'provA::codex/gpt-6.2-sol', model: 'codex/gpt-6.2-sol', contextWindow: 400000 },
        ],
      }],
      health: {
        'provA::codex/gpt-6.3-astra': { status: 'cooldown', cooldownUntil: Date.now() + 15_000_000, ewmaMs: 1200, taskStats: { total: 4, completed: 3 } },
        __quotaGroups: { 'provA::codex': { cooldownUntil: Date.now() + 15_000_000, sourceRef: 'provA::codex/gpt-6.3-astra' } },
      },
      telemetry: { totals: { tasks: 4, completed: 3, completionRatePct: 75, inputTokens: 120000, outputTokens: 15000, durationMs: 60000 } },
      sessions: [{ sessionId: 'sa_1', ref: 'provA::codex/gpt-6.2-sol', status: 'queued', modelTurns: 0, toolCalls: 0, filesModified: [], createdAt: Date.now() }],
    }))
    assert.ok(mockEls.get('healthList').children.length >= 3, 'render() must populate healthList including telemetry and shared quota cooldown rows')

    const tmpMix = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-adv-mix-'))
    const mixFile = path.join(tmpMix, 'mix.json')
    try {
      const saved = saveMixConfig({
        advisorEnabled: false,
        advisorRef: 'p1::gpt-6.2-sol',
        advisorReasoning: 'xhigh',
        advisorMaxUses: 5,
        enableAskMain: false,
      }, mixFile, { skipRuleSync: true })
      assert.equal(saved.advisorEnabled, false)
      assert.equal(saved.advisorRef, 'p1::gpt-6.2-sol')
      assert.equal(saved.advisorReasoning, 'xhigh')
      assert.equal(saved.advisorMaxUses, 5)
      assert.equal(saved.enableAskMain, false)
      const reloaded = loadMixConfig(mixFile)
      assert.equal(reloaded.advisorEnabled, false)
      assert.equal(reloaded.advisorRef, 'p1::gpt-6.2-sol')
      assert.equal(reloaded.advisorReasoning, 'xhigh')
      assert.equal(reloaded.advisorMaxUses, 5)
      assert.equal(reloaded.enableAskMain, false)
    } finally {
      fs.rmSync(tmpMix, { recursive: true, force: true })
    }
  })
})

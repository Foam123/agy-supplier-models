import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { after, before, describe, it } from 'node:test'
import { buildMnemonDirectContext, buildPluginsAndSkillsDirectContext, compactProtocolToolOutputs, createSupplierInjector, openLocalLink, parseWorkspacePath, readLocalImageDataUrl, resolveLocalLinkTarget, resolveMaxChatToolTurns, targetPage } from '../injector.mjs'
import { loadConversationHistory, loadUiState, saveConversationHistory, saveUiState } from '../history_store.mjs'
import { SIDE_PANEL_HTML, snapshotCoreFiles } from '../main.mjs'

const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

function makeWsFrame(str) {
  const payload = Buffer.from(str, 'utf8')
  const len = payload.length
  let header
  if (len < 126) header = Buffer.from([0x81, len])
  else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x81; header[1] = 126; header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

function attachWs(socket, onMessage) {
  let buf = Buffer.alloc(0)
  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk])
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f
      const masked = (buf[1] & 0x80) !== 0
      let len = buf[1] & 0x7f
      let offset = 2
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); offset = 4 }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); offset = 10 }
      const maskLen = masked ? 4 : 0
      if (buf.length < offset + maskLen + len) return
      let data = buf.subarray(offset + maskLen, offset + maskLen + len)
      if (masked) {
        const mask = buf.subarray(offset, offset + 4)
        const out = Buffer.alloc(len)
        for (let i = 0; i < len; i++) out[i] = data[i] ^ mask[i % 4]
        data = out
      }
      buf = buf.subarray(offset + maskLen + len)
      if (opcode === 8) { socket.end(); return }
      if (opcode === 1) onMessage(data.toString('utf8'))
    }
  })
  return {
    send: obj => {
      if (!socket.destroyed) socket.write(makeWsFrame(JSON.stringify(obj)))
    },
  }
}

describe('injector.mjs CDP orchestration and main.mjs Web UI safety', () => {
  let tmpAppData = ''
  let prevAppData
  let provServer
  let provPort = 0
  let cdpServer
  let cdpPort = 0
  let wsClient = null
  let delayDeltaEval = false
  const evalLog = []
  let injector = null
  let openAbortRes = null
  let mixStorePath = ''

  before(async () => {
    tmpAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inj-test-'))
    const agyDir = path.join(tmpAppData, 'Antigravity')
    fs.mkdirSync(agyDir, { recursive: true })
    prevAppData = process.env.APPDATA
    process.env.APPDATA = tmpAppData

    provServer = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}')
        const firstUser = parsed.messages?.find(m => m.role === 'user')
        const text = typeof firstUser?.content === 'string'
          ? firstUser.content
          : (Array.isArray(firstUser?.content) ? firstUser.content.find(p => p.type === 'text')?.text || '' : '')
        if (text === 'vision-ok') {
          const hasImg = Array.isArray(firstUser?.content) && firstUser.content.some(p => p.type === 'image_url')
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write(`data: {"choices":[{"delta":{"content":"vision:${hasImg}"}}]}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        if (text === 'vision-fallback') {
          const hasImg = Array.isArray(firstUser?.content) && firstUser.content.some(p => p.type === 'image_url')
          if (hasImg) {
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: { message: 'This model does not support image_url vision input' } }))
            return
          }
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write('data: {"choices":[{"delta":{"content":"vision-text-fallback-ok"}}]}\n\n')
          res.end('data: [DONE]\n\n')
          return
        }
        if (text === 'tools-chat') {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          if (!parsed.messages.some(m => m.role === 'tool')) {
            res.end('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"chat_tc1","function":{"name":"read_file","arguments":"{\\"path\\":\\"hello.txt\\"}"}}]}}]}\n\ndata: [DONE]\n\n')
            return
          }
          const toolContent = parsed.messages.at(-1)?.content || ''
          res.write(`data: {"choices":[{"delta":{"content":"File says: ${toolContent.includes('WORLD_FROM_FILE') ? 'OK' : 'NO'}"}}]}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        if (text === 'tools-limit-wrap') {
          const sysMsg = parsed.messages.find(m => m.role === 'system')?.content || ''
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          if (sysMsg.includes('Tool call round limit')) {
            res.write('data: {"choices":[{"delta":{"content":"Wrap-up summary from gathered tool results."}}]}\n\n')
            res.end('data: [DONE]\n\n')
            return
          }
          const turnNum = parsed.messages.filter(m => m.role === 'tool').length + 1
          res.end(`data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"limit_tc_${turnNum}","function":{"name":"read_file","arguments":"{\\"path\\":\\"hello.txt\\"}"}}]}}]}\n\ndata: [DONE]\n\n`)
          return
        }
        if (text === 'unsupported-tools') {
          if (parsed.tools?.length) {
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: { message: 'This model does not support tool_choice or tools' } }))
            return
          }
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write('data: {"choices":[{"delta":{"content":"Fallback without tools OK"}}]}\n\n')
          res.end('data: [DONE]\n\n')
          return
        }
        if (text === 'empty-drop-once') {
          const sysMsg = parsed.messages.find(m => m.role === 'system')?.content || ''
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          if (!sysMsg.includes('The previous stream ended without a response or tool call')) {
            res.write('data: {"choices":[{"delta":{"reasoning_content":"stale think"}}]}\n\n')
            res.end('data: [DONE]\n\n')
            return
          }
          res.write('data: {"choices":[{"delta":{"content":"Recovered after empty drop"}}]}\n\n')
          res.end('data: [DONE]\n\n')
          return
        }
        if (text === 'empty-drop-always') {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write('data: {"choices":[{"delta":{"reasoning_content":"stuck"}}]}\n\n')
          res.end('data: [DONE]\n\n')
          return
        }
        if (text === 'hit-length' || text === 'truncated-tool') {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          const next = parsed.messages.at(-1)?.content || ''
          const continued = next.includes('Continue the answer from where it stopped')
          const choice = continued ? { delta: { content: 'continued";' }, finish_reason: 'stop' }
            : { delta: { content: 'const value = "' }, finish_reason: 'length' }
          if (text === 'truncated-tool') {
            choice.delta.tool_calls = [{ index: 0, id: 'truncated', function: { name: 'read_file', arguments: '{' } }]
          }
          res.write(`data: ${JSON.stringify({ choices: [choice] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        if (text.startsWith('thinking-hit-length')) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          const recovered = text.includes('exhausted the output token limit while thinking')
            || text.includes('hit the max output token limit while thinking')
          const choice = recovered
            ? { delta: { content: `Recovered effort=${parsed.reasoning_effort || ''}` }, finish_reason: 'stop' }
            : { delta: { reasoning_content: 'huge thinking trace...' }, finish_reason: 'length' }
          res.write(`data: ${JSON.stringify({ choices: [choice] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        if (text === 'secret-err') {
          res.writeHead(500)
          res.end(`fail raw=sk-key/with+plus enc=${encodeURIComponent('sk-key/with+plus')}`)
          return
        }
        if (text === 'hang-for-stop') {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write('data: {"choices":[{"delta":{"content":"started"}}]}\n\n')
          openAbortRes = res
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (text === 'req1') {
          res.write('data: {"choices":[{"delta":{"reasoning_content":"r1"}}]}\n\n')
          setTimeout(() => {
            res.write('data: {"choices":[{"delta":{"content":"A1"}}]}\n\n')
            res.end('data: [DONE]\n\n')
          }, 120)
          return
        }
        if (text === 'req2') {
          res.write('data: {"choices":[{"delta":{"content":"B2"}}]}\n\n')
          setTimeout(() => res.end('data: [DONE]\n\n'), 30)
          return
        }
        res.write('data: {"choices":[{"delta":{"content":"T1"}}]}\n\n')
        res.write('data: {"choices":[{"delta":{"content":"T2"}}]}\n\n')
        res.end('data: [DONE]\n\n')
      })
    })
    await new Promise(resolve => provServer.listen(0, '127.0.0.1', resolve))
    provPort = provServer.address().port

    cdpServer = http.createServer((req, res) => {
      if (req.url === '/json/list') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([{
          id: 'page-1',
          type: 'page',
          title: 'Antigravity',
          url: 'https://127.0.0.1:443/c/conv1',
          webSocketDebuggerUrl: `ws://127.0.0.1:${cdpPort}/devtools/page/page-1`,
        }]))
        return
      }
      res.writeHead(404); res.end()
    })
    cdpServer.on('upgrade', (req, socket) => {
      const key = req.headers['sec-websocket-key']
      const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
      wsClient = attachWs(socket, raw => {
        const msg = JSON.parse(raw)
        if (msg.method === 'Runtime.evaluate') {
          const expr = msg.params.expression
          if (expr.includes('__agySupplier?.locale')) {
            wsClient.send({ id: msg.id, result: { result: { value: PKG_VERSION } } })
            return
          }
          if (expr.includes('__agySupplierHost?.delta') && delayDeltaEval) {
            setTimeout(() => {
              evalLog.push({ kind: 'delta', expr })
              wsClient.send({ id: msg.id, result: { result: { value: 1 } } })
            }, 60)
            return
          }
          if (expr.includes('__agySupplierHost?.complete')) evalLog.push({ kind: 'complete', expr })
          else if (expr.includes('__agySupplierHost?.delta')) evalLog.push({ kind: 'delta', expr })
          else if (expr.includes('__agySupplierHost?.reasoning')) evalLog.push({ kind: 'reasoning', expr })
          else if (expr.includes('__agySupplierHost?.toolEvent')) evalLog.push({ kind: 'toolEvent', expr })
          else if (expr.includes('__agySupplierHost?.error')) evalLog.push({ kind: 'error', expr })
          else if (expr.includes('__agySupplierHost?.stopped')) evalLog.push({ kind: 'stopped', expr })
          else if (expr.includes('__agySupplierHost?.hydrateHistory')) evalLog.push({ kind: 'hydrateHistory', expr })
          else if (expr.includes('__agySupplier?.hydrateUiState')) evalLog.push({ kind: 'hydrateUiState', expr })
          wsClient.send({ id: msg.id, result: { result: { value: { ok: true } } } })
          return
        }
        wsClient.send({ id: msg.id, result: {} })
      })
    })
    await new Promise(resolve => cdpServer.listen(0, '127.0.0.1', resolve))
    cdpPort = cdpServer.address().port
    const portFilePath = path.join(agyDir, 'DevToolsActivePort')
    mixStorePath = path.join(tmpAppData, 'mix-settings.json')
    fs.writeFileSync(portFilePath, `${cdpPort}\n/devtools/browser/test\n`)

    const catalog = [{
      id: 'p1', name: 'Mock', protocol: 'openai',
      baseUrl: `http://127.0.0.1:${provPort}/v1`,
      apiKey: 'sk-key/with+plus',
      models: ['m1'],
    }]
    injector = createSupplierInjector({
      getCatalog: () => catalog,
      log: () => {},
      flushIntervalMs: 15,
      portFile: portFilePath,
      mixStore: mixStorePath,
      activeWorkspaceStore: path.join(tmpAppData, 'active-ws.json'),
      hostConfigPath: path.join(tmpAppData, 'host-config.json'),
      healthStore: path.join(tmpAppData, 'health.json'),
      historyDir: path.join(tmpAppData, 'history'),
      uiStatePath: path.join(tmpAppData, 'ui-state.json'),
      auditLog: path.join(tmpAppData, 'audit.jsonl'),
    })
    for (let i = 0; i < 30 && !wsClient; i++) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.ok(wsClient, 'Mock CDP WebSocket should connect')
  })

  after(async () => {
    try { openAbortRes?.end?.() } catch {}
    injector?.stop()
    await new Promise(resolve => setTimeout(resolve, 80))
    await new Promise(resolve => cdpServer.close(resolve))
    await new Promise(resolve => provServer.close(resolve))
    if (prevAppData === undefined) delete process.env.APPDATA
    else process.env.APPDATA = prevAppData
    fs.rmSync(tmpAppData, { recursive: true, force: true })
  })

  it('keeps plugin.json, package.json, runtime.js, and injector status versions aligned', () => {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    const man = JSON.parse(fs.readFileSync(new URL('../../../plugin.json', import.meta.url), 'utf8'))
    const rt = fs.readFileSync(new URL('../runtime.js', import.meta.url), 'utf8')
    assert.equal(pkg.version, man.version)
    assert.ok(rt.includes(`const VERSION = '${pkg.version}'`))
    assert.equal(injector.status().version, pkg.version)
  })

  it('serializes delta evaluations so delta NEVER fires after complete and propagates conversationId', async () => {
    evalLog.length = 0
    delayDeltaEval = true
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_order', conversationId: 'convX', ref: 'p1::m1',
          messages: [{ role: 'user', content: 'fast' }],
        }),
      },
    })
    await new Promise(resolve => setTimeout(resolve, 180))
    delayDeltaEval = false
    const completeIdx = evalLog.findIndex(x => x.kind === 'complete')
    const lastDeltaIdx = evalLog.map(x => x.kind).lastIndexOf('delta')
    assert.ok(completeIdx !== -1)
    assert.ok(lastDeltaIdx < completeIdx, `Expected no delta after complete, got: ${evalLog.map(x => x.kind).join(',')}`)
    assert.ok(evalLog[completeIdx].expr.includes('"convX"'))
  })

  it('isolates concurrent requests so slow request keeps its own reasoning metadata', async () => {
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_slow', conversationId: 'conv1', ref: 'p1::m1', reasoning: 'high',
          messages: [{ role: 'user', content: 'req1' }],
        }),
      },
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_fast', conversationId: 'conv2', ref: 'p1::m1', reasoning: 'low',
          messages: [{ role: 'user', content: 'req2' }],
        }),
      },
    })
    await new Promise(resolve => setTimeout(resolve, 220))
    const lr = injector.status().lastRequest
    assert.equal(lr.id, 'r_slow')
    assert.equal(lr.reasoning, 'high')
    assert.equal(lr.status, 'ok')
  })

  it('redacts both raw and URL-encoded API keys in error messages', async () => {
    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_err', conversationId: 'conv1', ref: 'p1::m1',
          messages: [{ role: 'user', content: 'secret-err' }],
        }),
      },
    })
    await new Promise(resolve => setTimeout(resolve, 100))
    const errCall = evalLog.find(x => x.kind === 'error')
    assert.ok(errCall)
    assert.equal(errCall.expr.includes('sk-key'), false)
    assert.equal(errCall.expr.includes('sk-key%2F'), false)
    assert.ok(errCall.expr.includes('[REDACTED]'))
  })

  it('handles abort requests cleanly', async () => {
    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_abort', conversationId: 'conv1', ref: 'p1::m1',
          messages: [{ role: 'user', content: 'hang-for-stop' }],
        }),
      },
    })
    await new Promise(resolve => setTimeout(resolve, 40))
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({ type: 'abort', requestId: 'r_abort' }),
      },
    })
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.ok(evalLog.some(x => x.kind === 'stopped' && x.expr.includes('"r_abort"')))
  })

  it('uses safe DOM APIs (no innerHTML XSS) and renders lastRequest.error in sidecar Web UI', () => {
    assert.equal(SIDE_PANEL_HTML.includes('.innerHTML'), false)
    assert.ok(SIDE_PANEL_HTML.includes('textContent'))
    assert.ok(SIDE_PANEL_HTML.includes('lastRequest?.error'))
  })

  it('persists setMixConfig from CDP bridge and exposes it in injector.status()', async () => {
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({ type: 'setMixConfig', blindReviewMix: true, swarmMix: true }),
      },
    })
    await new Promise(resolve => setTimeout(resolve, 60))
    const saved = JSON.parse(fs.readFileSync(mixStorePath, 'utf8'))
    assert.equal(saved.blindReviewMix, true)
    assert.equal(saved.swarmMix, true)
    assert.equal(injector.status().mixConfig.blindReviewMix, true)
    assert.equal(injector.status().mixConfig.swarmMix, true)
  })

  it('runs chat-box tool loop with activeWorkspace and falls back cleanly if gateway rejects tools', async () => {
    const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-chat-ws-'))
    fs.writeFileSync(path.join(wsDir, 'hello.txt'), 'WORLD_FROM_FILE')
    injector.setWorkspace(wsDir)
    evalLog.length = 0

    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_tools', conversationId: 'convT', ref: 'p1::m1',
          toolsMode: 'web_readonly',
          messages: [{ role: 'user', content: 'tools-chat' }],
        }),
      },
    })
    await new Promise(resolve => setTimeout(resolve, 160))
    assert.ok(evalLog.some(x => x.kind === 'toolEvent' && x.expr.includes('read_file')))
    assert.ok(evalLog.some(x => x.kind === 'complete' && x.expr.includes('File says: OK')))

    // Graceful fallback when model rejects tools
    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_notool', conversationId: 'convT', ref: 'p1::m1',
          toolsMode: 'web_readonly',
          messages: [{ role: 'user', content: 'unsupported-tools' }],
        }),
      },
    })
    await new Promise(resolve => setTimeout(resolve, 140))
    assert.ok(evalLog.some(x => x.kind === 'complete' && x.expr.includes('Fallback without tools OK')))

    fs.rmSync(wsDir, { recursive: true, force: true })
  })

  it('resolves DevToolsActivePort across win32, darwin, linux, and WSL2', async () => {
    const { resolvePortFile } = await import('../injector.mjs')
    assert.equal(
      resolvePortFile({ platform: 'darwin', env: {}, home: '/Users/alice', exists: () => false }),
      path.join('/Users/alice', 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'),
    )
    assert.equal(
      resolvePortFile({ platform: 'linux', env: { XDG_CONFIG_HOME: '/home/alice/.cfg' }, home: '/home/alice', exists: () => true }),
      path.join('/home/alice/.cfg', 'Antigravity', 'DevToolsActivePort'),
    )
    assert.equal(
      resolvePortFile({
        platform: 'linux',
        env: { WSL_DISTRO_NAME: 'Ubuntu' },
        home: '/home/alice',
        exists: p => p === '/mnt/c/Users' || p.includes('aliceWin'),
        readDir: () => ['Public', 'aliceWin'],
      }),
      path.join('/mnt/c/Users', 'aliceWin', 'AppData', 'Roaming', 'Antigravity', 'DevToolsActivePort'),
    )
  })

  async function requestOutcome(text, toolsMode = 'web_readonly') {
    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: { name: '__agySupplierBridge', payload: JSON.stringify({
        type: 'complete', requestId: `r_${text}`, conversationId: 'convDrop',
        ref: 'p1::m1', toolsMode, messages: [{ role: 'user', content: text }],
      }) },
    })
    for (let attempt = 0; attempt < 100; attempt++) {
      const event = evalLog.find(x => ['complete', 'error'].includes(x.kind) && x.expr.includes(`"r_${text}"`))
      if (event) return event
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail(`No outcome for ${text}`)
  }

  it('retries a reasoning-only stream once and reports an error if no answer arrives', async () => {
    const recovered = await requestOutcome('empty-drop-once')
    assert.equal(recovered.kind, 'complete')
    assert.match(recovered.expr, /Recovered after empty drop/)
    const dropped = await requestOutcome('empty-drop-always')
    assert.equal(dropped.kind, 'error')
    assert.match(dropped.expr, /结束了响应流，但未返回回答/)
    const noTools = await requestOutcome('empty-drop-always', 'off')
    assert.equal(noTools.kind, 'error')
    assert.match(noTools.expr, /未返回回答/)
  })

  it('continues a length-limited response without executing a truncated tool call', async () => {
    const result = await requestOutcome('hit-length')
    assert.equal(result.kind, 'complete')
    assert.ok(result.expr.includes(JSON.stringify('const value = "continued";')))
    const truncated = await requestOutcome('truncated-tool')
    assert.equal(truncated.kind, 'error')
    assert.match(truncated.expr, /达到长度限制/)
    assert.ok(!evalLog.some(x => x.kind === 'toolEvent'))
  })

  it('compacts old large tool outputs and retains recent results', () => {
    const msgs = [
      { role: 'user', content: 'go' },
      ...Array.from({ length: 8 }, (_, idx) => ({
        role: 'tool',
        tool_call_id: `tc_${idx}`,
        content: `FILE_${idx}_CONTENT_` + 'x'.repeat(2000),
      })),
    ]
    const count = compactProtocolToolOutputs('openai', msgs, { maxTotalChars: 5000, keepRecent: 3, maxStaleChars: 400 })
    assert.equal(count, 5)
    assert.match(msgs[1].content, /tool output truncated/)
    assert.equal(msgs[1].content.length, 400)
    assert.equal(msgs.at(-1).content, 'FILE_7_CONTENT_' + 'x'.repeat(2000))
  })

  it('forwards image attachments and falls back cleanly to text-only if gateway rejects vision', async () => {
    const png = 'data:image/png;base64,iVBORw0KGgo='
    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_vision_ok', conversationId: 'convVis',
          ref: 'p1::m1', toolsMode: 'web_readonly',
          messages: [{ role: 'user', content: 'vision-ok', images: [png] }],
        }),
      },
    })
    for (let i = 0; i < 100 && !evalLog.some(x => x.kind === 'complete' && x.expr.includes('"r_vision_ok"')); i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const okEv = evalLog.find(x => x.kind === 'complete' && x.expr.includes('"r_vision_ok"'))
    assert.ok(okEv && okEv.expr.includes('vision:true'))

    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_vision_fb', conversationId: 'convVis',
          ref: 'p1::m1', toolsMode: 'web_readonly',
          messages: [{ role: 'user', content: 'vision-fallback', images: [png] }],
        }),
      },
    })
    for (let i = 0; i < 100 && !evalLog.some(x => x.kind === 'complete' && x.expr.includes('"r_vision_fb"')); i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const fbEv = evalLog.find(x => x.kind === 'complete' && x.expr.includes('"r_vision_fb"'))
    assert.ok(fbEv && fbEv.expr.includes('vision-text-fallback-ok'))
  })

  it('ignores atime/metadata touches in snapshotCoreFiles and only changes when content changes', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-watch-'))
    const file = path.join(tmp, 'health.mjs')
    fs.writeFileSync(file, 'export const a = 1\n')
    const s1 = snapshotCoreFiles(tmp)
    // Simulate Windows NTFS atime / metadata update without changing bytes
    const now = new Date()
    fs.utimesSync(file, new Date(now.getTime() + 5000), new Date(now.getTime() + 5000))
    const s2 = snapshotCoreFiles(tmp)
    assert.equal(s2, s1, 'metadata/atime touch must NOT trigger sidecar reload')
    fs.writeFileSync(file, 'export const a = 2\n')
    const s3 = snapshotCoreFiles(tmp)
    assert.notEqual(s3, s1, 'real content change must be detected')
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('resolves configurable maxChatToolTurns (default 30, ceiling 100) and synthesizes a wrap-up answer on limit (Issue #13)', async () => {
    const tmpCfg = path.join(tmpAppData, 'custom-config.json')
    fs.writeFileSync(tmpCfg, JSON.stringify({ maxChatToolTurns: 45 }))
    assert.equal(resolveMaxChatToolTurns({ localConfigPath: path.join(tmpAppData, 'missing.json'), env: {} }), 30)
    assert.equal(resolveMaxChatToolTurns({ localConfigPath: path.join(tmpAppData, 'missing.json'), env: { AGY_SUPPLIER_MAX_CHAT_TOOL_TURNS: '55' } }), 55)
    assert.equal(resolveMaxChatToolTurns({ localConfigPath: tmpCfg, env: { AGY_SUPPLIER_MAX_CHAT_TOOL_TURNS: '55' } }), 45)
    assert.equal(resolveMaxChatToolTurns({ mixCfg: { maxChatToolTurns: 60 }, localConfigPath: tmpCfg, env: {} }), 60)
    assert.equal(resolveMaxChatToolTurns({ mixCfg: { maxChatToolTurns: -1 }, localConfigPath: tmpCfg, env: {} }), -1)
    assert.equal(resolveMaxChatToolTurns({ payloadMax: 'unlimited', mixCfg: { maxChatToolTurns: 60 }, localConfigPath: tmpCfg, env: {} }), -1)
    assert.equal(resolveMaxChatToolTurns({ payloadMax: 999, mixCfg: { maxChatToolTurns: 60 }, localConfigPath: tmpCfg, env: {} }), 100)

    const wsDir = path.join(tmpAppData, 'ws-wrap')
    fs.mkdirSync(wsDir, { recursive: true })
    fs.writeFileSync(path.join(wsDir, 'hello.txt'), 'WORLD_FROM_FILE')
    injector.setWorkspace(wsDir)
    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_wrap_limit', conversationId: 'convWrap',
          ref: 'p1::m1', toolsMode: 'web_readonly', maxToolTurns: 2, locale: 'zh-CN',
          messages: [{ role: 'user', content: 'tools-limit-wrap' }],
        }),
      },
    })
    for (let i = 0; i < 120 && !evalLog.some(x => x.kind === 'complete' && x.expr.includes('"r_wrap_limit"')); i++) {
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    const doneEv = evalLog.find(x => x.kind === 'complete' && x.expr.includes('"r_wrap_limit"'))
    assert.ok(doneEv, 'hitting tool turn limit should complete with synthesized wrap-up instead of dropping everything')
    assert.ok(doneEv.expr.includes('Wrap-up summary from gathered tool results.'))
    assert.ok(doneEv.expr.includes('已达到本轮工具调用上限（2 轮），可回复「继续」接着执行。'))
  })

  it('persists conversation history & UI state on disk and hydrates over CDP bridge (Issue #12)', async () => {
    const hDir = path.join(tmpAppData, 'history-unit')
    const uiFile = path.join(tmpAppData, 'ui-unit.json')
    saveConversationHistory('conv-disk-1', [{ id: 't1', prompt: 'hi', answer: 'hello', at: 100 }], hDir)
    assert.equal(loadConversationHistory('conv-disk-1', hDir)[0].answer, 'hello')
    saveUiState({ conversationId: 'conv-disk-1', selectedRef: 'p1::m1', lastSelection: 'p1::m1', reasoningRef: 'p1::m1', reasoning: 'high' }, uiFile)
    const ui = loadUiState(uiFile)
    assert.equal(ui.selections['conv-disk-1'], 'p1::m1')
    assert.equal(ui.reasoning['p1::m1'], 'high')

    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: { name: '__agySupplierBridge', payload: JSON.stringify({ type: 'saveHistory', conversationId: 'convCdp', turns: [{ id: 't9', prompt: 'p9', answer: 'a9', at: 200 }] }) },
    })
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: { name: '__agySupplierBridge', payload: JSON.stringify({ type: 'saveUiState', conversationId: 'convCdp', selectedRef: 'p1::m1' }) },
    })
    await new Promise(resolve => setTimeout(resolve, 40))
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: { name: '__agySupplierBridge', payload: JSON.stringify({ type: 'loadHistory', conversationId: 'convCdp' }) },
    })
    for (let i = 0; i < 60 && !evalLog.some(x => x.kind === 'hydrateHistory'); i++) {
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    const hyd = evalLog.find(x => x.kind === 'hydrateHistory')
    assert.ok(hyd && hyd.expr.includes('"convCdp"') && hyd.expr.includes('"a9"') && hyd.expr.includes('"p1::m1"'))
  })

  it('resolves payload.cwd / file URI workspace for local file tools without requiring side panel open (Issue #14)', async () => {
    const autoDir = path.join(tmpAppData, 'auto-ws')
    fs.mkdirSync(autoDir, { recursive: true })
    fs.writeFileSync(path.join(autoDir, 'hello.txt'), 'WORLD_FROM_FILE')
    const uri = `file:///${autoDir.replace(/\\/g, '/')}`
    assert.equal(path.resolve(parseWorkspacePath(uri)), path.resolve(autoDir))

    injector.setWorkspace('')
    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_cwd_uri', conversationId: 'convCwd',
          ref: 'p1::m1', toolsMode: 'full', cwd: uri,
          messages: [{ role: 'user', content: 'tools-chat' }],
        }),
      },
    })
    for (let i = 0; i < 100 && !evalLog.some(x => x.kind === 'complete' && x.expr.includes('"r_cwd_uri"')); i++) {
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    const okEv = evalLog.find(x => x.kind === 'complete' && x.expr.includes('"r_cwd_uri"'))
    assert.ok(okEv && okEv.expr.includes('File says: OK'))

    // Full mode with no workspace anywhere -> emits helpful workspace notice instead of silent web-only confusion
    injector.setWorkspace('')
    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_no_ws', conversationId: 'convNoWs',
          ref: 'p1::m1', toolsMode: 'full', locale: 'zh-CN',
          messages: [{ role: 'user', content: 'hello' }],
        }),
      },
    })
    for (let i = 0; i < 100 && !evalLog.some(x => x.kind === 'complete' && x.expr.includes('"r_no_ws"')); i++) {
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    const noWsEv = evalLog.find(x => x.kind === 'complete' && x.expr.includes('"r_no_ws"'))
    assert.ok(noWsEv && noWsEv.expr.includes('未检测到已打开的工作目录'))
  })

  it('validates and safely opens file:// local links without executing scripts/binaries', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-local-link-'))
    const mp4 = path.join(tmp, 'demo video (1).mp4')
    const bat = path.join(tmp, 'run.bat')
    fs.writeFileSync(mp4, 'fake')
    fs.writeFileSync(bat, '@echo off')
    try {
      assert.equal(resolveLocalLinkTarget('javascript:alert(1)'), null)
      assert.equal(resolveLocalLinkTarget('https://example.com')?.kind, 'web')

      const mp4Url = `file:///${mp4.replace(/\\/g, '/')}#L10`
      const resolved = resolveLocalLinkTarget(mp4Url)
      assert.equal(resolved.exists, true)
      assert.equal(resolved.revealOnly, false)
      assert.equal(path.resolve(resolved.path), path.resolve(mp4))

      const calls = []
      const fakeSpawn = (cmd, args, opts) => {
        calls.push({ cmd, args, opts })
        return { unref() {}, on() {} }
      }
      const prevRunAsNode = process.env.ELECTRON_RUN_AS_NODE
      process.env.ELECTRON_RUN_AS_NODE = '1'
      let openMedia, openWeb
      try {
        openMedia = openLocalLink(mp4Url, { platform: 'win32', spawnImpl: fakeSpawn })
        openWeb = openLocalLink('https://example.com/a', { platform: 'win32', spawnImpl: fakeSpawn })
      } finally {
        if (prevRunAsNode === undefined) delete process.env.ELECTRON_RUN_AS_NODE
        else process.env.ELECTRON_RUN_AS_NODE = prevRunAsNode
      }
      assert.equal(openMedia.ok, true)
      assert.equal(calls[0].cmd, 'powershell.exe')
      assert.equal(calls[0].args[2], '-EncodedCommand')
      assert.ok(Buffer.from(calls[0].args[3], 'base64').toString('utf16le').includes('Shell.Application'))
      assert.equal(path.resolve(calls[0].opts.env.AGY_OPEN_TARGET), path.resolve(mp4))
      assert.equal(calls[0].opts.env.AGY_OPEN_BROWSER, '0')
      assert.equal(calls[0].opts.env.ELECTRON_RUN_AS_NODE, undefined)

      assert.equal(openWeb.ok, true)
      assert.equal(calls[1].cmd, 'powershell.exe')
      assert.equal(calls[1].args[2], '-EncodedCommand')
      assert.equal(calls[1].opts.env.AGY_OPEN_TARGET, 'https://example.com/a')
      assert.equal(calls[1].opts.env.AGY_OPEN_BROWSER, '1')
      assert.equal(calls[1].opts.env.ELECTRON_RUN_AS_NODE, undefined)

      const batUrl = `file:///${bat.replace(/\\/g, '/')}`
      const openExe = openLocalLink(batUrl, { platform: 'win32', spawnImpl: fakeSpawn })
      assert.equal(openExe.ok, true)
      assert.equal(openExe.revealOnly, true)
      assert.equal(calls[2].cmd, 'explorer.exe')
      assert.ok(calls[2].args[0].startsWith('/select,'))

      const missing = openLocalLink(`file:///${path.join(tmp, 'missing.mp4').replace(/\\/g, '/')}`, { platform: 'win32', spawnImpl: fakeSpawn })
      assert.equal(missing.ok, false)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('recovers from thinking-only max_tokens truncation by lowering reasoning effort', async () => {
    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_think_len', conversationId: 'convThinkLen',
          ref: 'p1::m1', toolsMode: 'web_readonly', reasoning: 'xhigh',
          messages: [{ role: 'user', content: 'thinking-hit-length' }],
        }),
      },
    })
    for (let i = 0; i < 100 && !evalLog.some(x => x.kind === 'complete' && x.expr.includes('"r_think_len"')); i++) {
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    const doneEv = evalLog.find(x => x.kind === 'complete' && x.expr.includes('"r_think_len"'))
    assert.ok(doneEv, 'should recover after thinking-only length truncation')
    assert.ok(doneEv.expr.includes('Recovered effort=low'))
  })

  it('loads local file:// imageUris securely (Issue #16) and tracks SSH remoteContext with per-host archive (Issue #15)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-img-ssh-'))
    const pngPath = path.join(tmp, 'sample.png')
    const txtPath = path.join(tmp, 'note.txt')
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
    fs.writeFileSync(pngPath, pngBytes)
    fs.writeFileSync(txtPath, 'plain text')
    try {
      const dataUrl = readLocalImageDataUrl(`file:///${pngPath.replace(/\\/g, '/')}`)
      assert.ok(dataUrl.startsWith('data:image/png;base64,'))
      assert.equal(readLocalImageDataUrl(`file:///${txtPath.replace(/\\/g, '/')}`), '')
      assert.equal(readLocalImageDataUrl('file:///C:/Users/dev/.ssh/id_rsa.png'), '')

      // Bridge complete with imageUris only (no inline data URL) should forward image to upstream
      evalLog.length = 0
      wsClient.send({
        method: 'Runtime.bindingCalled',
        params: {
          name: '__agySupplierBridge',
          payload: JSON.stringify({
            type: 'complete', requestId: 'r_img_uri', conversationId: 'convImgUri',
            ref: 'p1::m1', toolsMode: 'web_readonly',
            imageUris: [`file:///${pngPath.replace(/\\/g, '/')}`],
            messages: [{ role: 'user', content: 'vision-ok' }],
          }),
        },
      })
      for (let i = 0; i < 100 && !evalLog.some(x => x.kind === 'complete' && x.expr.includes('"r_img_uri"')); i++) {
        await new Promise(resolve => setTimeout(resolve, 15))
      }
      const okEv = evalLog.find(x => x.kind === 'complete' && x.expr.includes('"r_img_uri"'))
      assert.ok(okEv && okEv.expr.includes('vision:true'))

      // Bridge setWorkspace with SSH remote URI + setMixConfig archives per host
      wsClient.send({
        method: 'Runtime.bindingCalled',
        params: {
          name: '__agySupplierBridge',
          payload: JSON.stringify({
            type: 'setWorkspace',
            cwd: '',
            workspaceUri: 'vscode-remote://ssh-remote+ubuntu-dev/home/dev/project',
            isRemote: true,
          }),
        },
      })
      wsClient.send({
        method: 'Runtime.bindingCalled',
        params: {
          name: '__agySupplierBridge',
          payload: JSON.stringify({
            type: 'setMixConfig',
            blindReviewMix: true,
            swarmMix: false,
            chatToolsMode: 'full',
          }),
        },
      })
      await new Promise(resolve => setTimeout(resolve, 50))
      const st = injector.status()
      assert.equal(st.remoteContext.isRemoteWindow, true)
      assert.equal(st.remoteContext.remoteHost, 'ubuntu-dev')
      assert.equal(st.remoteContext.remotePath, '/home/dev/project')
      assert.ok(st.remoteContext.hostMixStore && fs.existsSync(st.remoteContext.hostMixStore))
      const hostSaved = JSON.parse(fs.readFileSync(st.remoteContext.hostMixStore, 'utf8'))
      assert.equal(hostSaved.blindReviewMix, true)
    } finally {
      injector.setWorkspace('', { clear: true })
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('targetPage matches legacy https and Antigravity 2.0 loopback http main windows while excluding subviews and unrelated local apps', () => {
    // Legacy HTTPS loopback main windows
    assert.equal(targetPage({ type: 'page', title: 'Antigravity', url: 'https://127.0.0.1:443/c/conv1' }), true)
    assert.equal(targetPage({ type: 'page', title: 'Workspace', url: 'https://localhost:8443/' }), true)
    assert.equal(targetPage({ type: 'page', title: '', url: 'https://[::1]:8443/c/abc' }), true)

    // Antigravity 2.0 dynamic-port HTTP loopback main windows (by title or Hub route)
    assert.equal(targetPage({ type: 'page', title: 'Antigravity', url: 'http://127.0.0.1:52341/' }), true)
    assert.equal(targetPage({ type: 'page', title: 'my-app - Antigravity', url: 'http://localhost:52341/' }), true)
    assert.equal(targetPage({ type: 'page', title: 'repo [SSH: prod-box]', url: 'http://127.0.0.1:52341/' }), true)
    assert.equal(targetPage({ type: 'page', title: 'repo (SSH: prod-box)', url: 'http://127.0.0.1:52341/' }), true)
    assert.equal(targetPage({ type: 'page', title: 'repo [WSL: Ubuntu-22.04]', url: 'http://[::1]:52341/' }), true)
    assert.equal(targetPage({ type: 'page', title: 'repo (WSL: Ubuntu)', url: 'http://127.0.0.1:52341/' }), true)
    assert.equal(targetPage({ type: 'page', title: 'Custom Chat Title', url: 'http://127.0.0.1:52341/c/conv_01-abc' }), true)
    assert.equal(targetPage({ type: 'page', title: '', url: 'http://127.0.0.1:52341/powertools' }), true)
    assert.equal(targetPage({ type: 'page', title: '', url: 'http://127.0.0.1:52341/customizations/plugins' }), true)
    assert.equal(targetPage({ type: 'page', title: '', url: 'http://127.0.0.1:52341/automations/' }), true)

    // Exclusions: subviews, extension views, non-page targets, credentials, non-loopback, no-port http, unrelated local apps
    assert.equal(targetPage({ type: 'page', parentId: 'root-page', title: 'Antigravity', url: 'https://127.0.0.1:443/c/conv1' }), false)
    assert.equal(targetPage({ type: 'page', parentId: 'root-page', title: 'Antigravity', url: 'http://127.0.0.1:52341/c/conv1' }), false)
    assert.equal(targetPage({ type: 'page', title: 'Antigravity', url: 'https://127.0.0.1:443/?extensionView=sidebar' }), false)
    assert.equal(targetPage({ type: 'page', title: 'Antigravity', url: 'http://127.0.0.1:52341/c/conv1?foo=1&extensionVariant=panel' }), false)
    assert.equal(targetPage({ type: 'iframe', title: 'Antigravity', url: 'http://127.0.0.1:52341/c/conv1' }), false)
    assert.equal(targetPage({ type: 'page', title: 'Antigravity', url: 'http://127.0.0.1/c/conv1' }), false)
    assert.equal(targetPage({ type: 'page', title: 'Antigravity', url: 'https://user:pass@127.0.0.1:443/c/conv1' }), false)
    assert.equal(targetPage({ type: 'page', title: 'Antigravity', url: 'http://192.168.1.5:52341/c/conv1' }), false)
    assert.equal(targetPage({ type: 'page', title: 'Antigravity', url: 'https://example.com/c/conv1' }), false)
    assert.equal(targetPage({ type: 'page', title: 'Vite + React', url: 'http://127.0.0.1:5173/' }), false)
    assert.equal(targetPage({ type: 'page', title: 'Sign In', url: 'http://localhost:3000/login' }), false)
    assert.equal(targetPage({ type: 'page', title: 'DevTools', url: 'devtools://devtools/bundled/inspector.html' }), false)
    assert.equal(targetPage(null), false)
    assert.equal(targetPage({}), false)
  })

  it('injects real runtime.js into Antigravity 2.0 loopback http page, completes a streaming request, and ignores sibling extension/local pages', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sup-http-cdp-'))
    let httpCdpServer
    let httpInjector
    const connectedIds = []
    const evalErrors = []
    let completedExpr = ''
    let wsRef = null
    try {
      const fakeEl = () => ({
        style: {},
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        setAttribute() {}, getAttribute: () => '', removeAttribute() {},
        appendChild(c) { return c }, remove() {}, addEventListener() {}, removeEventListener() {},
        querySelector: () => null, querySelectorAll: () => [], closest: () => null,
        getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0 }),
        contains: () => false,
      })
      const sandbox = {
        console, setTimeout, clearTimeout, setInterval, clearInterval, URL, URLSearchParams,
        crypto: { randomUUID: () => 'http-e2e-uuid' },
        location: {
          protocol: 'http:', hostname: '127.0.0.1', port: '54321', origin: 'http://127.0.0.1:54321',
          pathname: '/c/conv-http-20', search: '', href: 'http://127.0.0.1:54321/c/conv-http-20',
        },
        navigator: { language: 'zh-CN', clipboard: { writeText: async () => {} } },
        document: {
          title: 'my-project - Antigravity',
          readyState: 'complete',
          documentElement: fakeEl(), head: fakeEl(), body: fakeEl(),
          createElement: () => fakeEl(), createTextNode: t => ({ nodeValue: t }),
          getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
          addEventListener() {}, removeEventListener() {},
        },
        MutationObserver: class { observe() {} disconnect() {} },
        ResizeObserver: class { observe() {} disconnect() {} },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        addEventListener() {}, removeEventListener() {},
        requestAnimationFrame: fn => setTimeout(fn, 0),
        cancelAnimationFrame: id => clearTimeout(id),
        getComputedStyle: () => ({ overflowY: 'visible', color: 'rgb(255,255,255)', backgroundColor: 'rgb(0,0,0)' }),
        __agySupplierBridge(payload) {
          wsRef?.send({ method: 'Runtime.bindingCalled', params: { name: '__agySupplierBridge', payload } })
        },
      }
      sandbox.window = sandbox
      sandbox.globalThis = sandbox
      sandbox.self = sandbox
      const ctx = vm.createContext(sandbox)

      let port = 0
      httpCdpServer = http.createServer((req, res) => {
        if (req.url === '/json/list') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify([
            {
              id: 'http-main',
              type: 'page',
              title: 'my-project - Antigravity',
              url: 'http://127.0.0.1:54321/c/conv-http-20',
              webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/http-main`,
            },
            {
              id: 'ext-panel',
              type: 'page',
              title: 'Antigravity',
              url: 'http://127.0.0.1:54321/?extensionView=sidepanel',
              webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/ext-panel`,
            },
            {
              id: 'child-view',
              type: 'page',
              parentId: 'http-main',
              title: 'Antigravity',
              url: 'http://127.0.0.1:54321/c/sub',
              webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/child-view`,
            },
            {
              id: 'local-vite',
              type: 'page',
              title: 'Local App',
              url: 'http://127.0.0.1:5173/',
              webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/local-vite`,
            },
          ]))
          return
        }
        res.writeHead(404); res.end()
      })
      httpCdpServer.on('upgrade', (req, socket) => {
        const id = req.url.split('/').pop()
        connectedIds.push(id)
        const key = req.headers['sec-websocket-key']
        const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
        const ws = attachWs(socket, raw => {
          const msg = JSON.parse(raw)
          if (msg.method === 'Runtime.evaluate') {
            try {
              if (msg.params.expression.includes('__agySupplierHost?.complete')) completedExpr = msg.params.expression
              const val = vm.runInContext(msg.params.expression, ctx)
              ws.send({ id: msg.id, result: { result: { value: val } } })
            } catch (err) {
              evalErrors.push(String(err?.stack || err))
              ws.send({ id: msg.id, result: { exceptionDetails: { text: String(err) } } })
            }
            return
          }
          ws.send({ id: msg.id, result: {} })
        })
        wsRef = ws
      })
      await new Promise(resolve => httpCdpServer.listen(0, '127.0.0.1', resolve))
      port = httpCdpServer.address().port
      const portFile = path.join(tmp, 'DevToolsActivePort')
      fs.writeFileSync(portFile, `${port}\n/devtools/browser/http-test\n`)

      httpInjector = createSupplierInjector({
        portFile,
        pollIntervalMs: 80,
        flushIntervalMs: 15,
        log: () => {},
        getCatalog: () => [{
          id: 'p1', name: 'Mock', protocol: 'openai',
          baseUrl: `http://127.0.0.1:${provPort}/v1`,
          apiKey: '[REDACTED:SECRET]',
          models: ['m1'],
        }],
        mixStore: path.join(tmp, 'mix.json'),
        agentsRulesFile: path.join(tmp, 'AGENTS.md'),
        historyDir: path.join(tmp, 'history'),
        uiStatePath: path.join(tmp, 'ui-state.json'),
        activeWorkspaceStore: path.join(tmp, 'ws.json'),
        hostConfigPath: path.join(tmp, 'host-config.json'),
        healthStore: path.join(tmp, 'health.json'),
        auditLog: path.join(tmp, 'audit.jsonl'),
      })

      for (let i = 0; i < 60 && httpInjector.status().installedPages < 1; i++) {
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      const st = httpInjector.status()
      assert.equal(st.cdpState, 'ok')
      assert.equal(st.installedPages, 1)
      assert.deepEqual(connectedIds, ['http-main'])
      assert.equal(evalErrors.length, 0, evalErrors.join('\n'))
      assert.equal(sandbox.__agySupplier?.version, PKG_VERSION)

      sandbox.__agySupplierBridge(JSON.stringify({
        type: 'complete', requestId: 'req_http_e2e', conversationId: 'conv-http-20',
        ref: 'p1::m1', toolsMode: 'none', messages: [{ role: 'user', content: 'hello' }],
      }))
      for (let i = 0; i < 80 && !completedExpr; i++) {
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      assert.ok(completedExpr.includes('T1T2'), `expected streaming response in http window, got: ${completedExpr}`)
      assert.equal(httpInjector.status().lastRequest?.status, 'ok')
    } finally {
      httpInjector?.stop()
      if (httpCdpServer) await new Promise(resolve => httpCdpServer.close(resolve))
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('buildMnemonDirectContext injects runtime memory, workspace-ranked active docs, and MCP write/auto-capture rules', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mnemon-ctx-'))
    try {
      fs.mkdirSync(path.join(tmp, 'runtime'), { recursive: true })
      fs.mkdirSync(path.join(tmp, 'documents'), { recursive: true })
      fs.writeFileSync(path.join(tmp, 'runtime', 'USER.md'), '偏好直接可执行方案；禁止弹出黑窗口。', 'utf8')
      fs.writeFileSync(path.join(tmp, 'runtime', 'MEMORY.md'), '项目 A 红线：配置文件必须无 BOM GBK。', 'utf8')
      fs.writeFileSync(path.join(tmp, 'documents', 'index.json'), JSON.stringify({
        version: 1,
        documents: [
          {
            id: 'aaaa1111-0000-0000-0000-000000000000',
            title: '无关项目旧文档',
            description: '较早归档以外的普通文档',
            status: 'active',
            sourcePaths: ['D:/Other/Repo'],
            updatedAt: '2026-12-18T12:00:00Z',
          },
          {
            id: 'bbbb2222-0000-0000-0000-000000000000',
            title: '585-ICES 审计报告',
            description: '工作区命中文档',
            status: 'active',
            sourcePaths: ['J:/Project/2026/585-ICES'],
            updatedAt: '2026-12-14T12:00:00Z',
          },
          {
            id: 'cccc3333-0000-0000-0000-000000000000',
            title: '已归档文档不应出现',
            description: 'archived',
            status: 'archived',
            sourcePaths: ['J:/Project/2026/585-ICES'],
            updatedAt: '2026-12-18T15:00:00Z',
          },
        ],
      }), 'utf8')
      fs.writeFileSync(path.join(tmp, 'agy-settings.json'), JSON.stringify({
        sources: { runtime: true, documents: true, memorySpaces: true },
        enhancements: { autoCapture: true, lightContext: false, scoped: false },
      }), 'utf8')

      // 1. Full write mode with agy-mnemon_mnemon attached
      const fullCtx = buildMnemonDirectContext({
        mnemonDataDir: tmp,
        cwd: 'J:\\Project\\2026\\585-ICES',
        mcpServers: [{ id: 'agy-mnemon_mnemon', alias: 'mnemon' }],
        mode: 'workspace_write',
      })
      assert.ok(fullCtx.includes('<agy-mnemon-context'))
      assert.ok(fullCtx.includes('mode="读写 + 主动记录"'))
      assert.ok(fullCtx.includes('偏好直接可执行方案'))
      assert.ok(fullCtx.includes('项目 A 红线'))
      assert.ok(fullCtx.includes('[bbbb2222] 585-ICES 审计报告'))
      assert.equal(fullCtx.includes('已归档文档不应出现'), false)
      assert.ok(fullCtx.indexOf('[bbbb2222]') < fullCtx.indexOf('[aaaa1111]'), 'workspace-matched doc should rank first')
      assert.ok(fullCtx.includes('server: "agy-mnemon_mnemon"'))
      assert.ok(fullCtx.includes('mnemon_remember'))
      assert.ok(fullCtx.includes('mnemon_link({ source_id, target_id, type: "causal"|"entity"|"semantic"|"supersedes"|"temporal" })'))
      assert.ok(fullCtx.includes('主动记录已开启'))
      assert.ok(fullCtx.includes('🧠 Memory:'))

      // 2. Read-only mode blocks write/autoCapture instructions
      const roCtx = buildMnemonDirectContext({
        mnemonDataDir: tmp,
        cwd: 'J:\\Project\\2026\\585-ICES',
        mcpServers: [{ id: 'agy-mnemon_mnemon', alias: 'mnemon' }],
        mode: 'read_only',
      })
      assert.ok(roCtx.includes('mode="只读"'))
      assert.ok(roCtx.includes('偏好直接可执行方案'))
      assert.ok(roCtx.includes('禁止调用写入/删除记忆工具'))
      assert.equal(roCtx.includes('主动记录已开启'), false)

      // 3. No mnemon MCP attached -> runtime/docs read-only context only
      const noMcpCtx = buildMnemonDirectContext({
        mnemonDataDir: tmp,
        cwd: '',
        mcpServers: [],
        mode: 'workspace_write',
      })
      assert.ok(noMcpCtx.includes('mode="只读"'))
      assert.ok(noMcpCtx.includes('偏好直接可执行方案'))
      assert.equal(noMcpCtx.includes('mcp_call_tool'), false)

      // 4. autoCapture=false disables auto-capture section while keeping write tools
      fs.writeFileSync(path.join(tmp, 'agy-settings.json'), JSON.stringify({
        sources: { runtime: true, documents: true, memorySpaces: true },
        enhancements: { autoCapture: false, lightContext: true, scoped: false },
        lightContextOptions: { userMaxChars: 500, memoryMaxChars: 900, maxDocsIndex: 5 },
      }), 'utf8')
      const noAutoCtx = buildMnemonDirectContext({
        mnemonDataDir: tmp,
        mcpServers: [{ id: 'agy-mnemon_mnemon', alias: 'mnemon' }],
        mode: 'workspace_write',
      })
      assert.ok(noAutoCtx.includes('mode="读写"'))
      assert.ok(noAutoCtx.includes('mnemon_remember'))
      assert.equal(noAutoCtx.includes('主动记录已开启'), false)

      // 5. audience="main" entries in memories.json are filtered out for workers; omitted autoCapture defaults to false
      fs.writeFileSync(path.join(tmp, 'runtime', 'memories.json'), JSON.stringify({
        version: 1,
        entries: [
          { target: 'user', importance: 'normal', content: '通用用户画像：不要弹黑窗。' },
          { target: 'user', importance: 'high', audience: 'main', content: '仅主代理路由规则：派发内部工人1/2/3先调 jev_decide。' },
          { target: 'memory', importance: 'critical', content: '全局项目约束：GBK 无 BOM。' },
        ],
      }), 'utf8')
      fs.writeFileSync(path.join(tmp, 'agy-settings.json'), JSON.stringify({
        sources: { runtime: true, documents: true, memorySpaces: true },
        enhancements: { lightContext: false, scoped: false },
      }), 'utf8')
      const filteredCtx = buildMnemonDirectContext({
        mnemonDataDir: tmp,
        mcpServers: [{ id: 'agy-mnemon_mnemon', alias: 'mnemon' }],
        mode: 'workspace_write',
      })
      assert.ok(filteredCtx.includes('通用用户画像：不要弹黑窗。'))
      assert.equal(filteredCtx.includes('仅主代理路由规则'), false, 'audience=main entry must not leak into worker prompt')
      assert.ok(filteredCtx.includes('全局项目约束：GBK 无 BOM。'))
      assert.equal(filteredCtx.includes('主动记录已开启'), false, 'omitted autoCapture should default to false like agy-mnemon')

      // 6. Missing dir returns empty string cleanly
      assert.equal(buildMnemonDirectContext({ mnemonDataDir: path.join(tmp, 'does-not-exist') }), '')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('keeps parent idleTimeout alive while awaited teamwork worker is active, and still times out when truly idle', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inj-idle-'))
    const workspace = path.join(tmp, 'ws')
    const sessionsDir = path.join(tmp, 'sessions')
    const mixStore = path.join(tmp, 'mix.json')
    const healthStore = path.join(tmp, 'health.json')
    const portFile = path.join(tmp, 'DevToolsActivePort')
    fs.mkdirSync(workspace, { recursive: true })

    let hungWorkerRes = null
    let lastSpawnedSid = ''
    const mockProv = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}')
        const sysMsg = parsed.messages?.find(m => m.role === 'system')?.content || ''
        const firstUser = parsed.messages?.find(m => m.role === 'user')?.content || ''
        const toolMsgs = (parsed.messages || []).filter(m => m.role === 'tool')
        res.writeHead(200, { 'content-type': 'text/event-stream' })

        // Subagent requests (system prompt has "Assigned role:")
        if (sysMsg.includes('Assigned role:')) {
          if (String(firstUser).includes('HUNG_WORKER')) {
            hungWorkerRes = res
            res.flushHeaders?.()
            return
          }
          // Active worker: streams 7 chunks spaced 85ms apart (~600ms > 2x idleTimeoutMs=300ms)
          let idx = 0
          const sendChunk = () => {
            if (res.writableEnded || res.destroyed) return
            if (idx < 7) {
              res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `step-${++idx} ` }, finish_reason: null }] })}\n\n`)
              setTimeout(sendChunk, 85)
              return
            }
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
            res.end('data: [DONE]\n\n')
          }
          setTimeout(sendChunk, 85)
          return
        }

        // Team Lead requests
        const isHungCase = String(firstUser).includes('hung-worker-case')
        if (toolMsgs.length === 0) {
          const taskText = isHungCase ? 'HUNG_WORKER' : 'ACTIVE_WORKER'
          res.end(`data: ${JSON.stringify({
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: 'tc_spawn',
                  function: { name: 'team_spawn_worker', arguments: JSON.stringify({ role: '子工人', task: taskText }) },
                }],
              },
            }],
          })}\n\ndata: [DONE]\n\n`)
          return
        }
        if (toolMsgs.length === 1) {
          try { lastSpawnedSid = JSON.parse(toolMsgs[0].content).sessionId } catch {}
          res.end(`data: ${JSON.stringify({
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: 'tc_wait',
                  function: { name: 'team_wait_workers', arguments: JSON.stringify({ sessionIds: [lastSpawnedSid], waitAll: true, timeoutMs: 10_000 }) },
                }],
              },
            }],
          })}\n\ndata: [DONE]\n\n`)
          return
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'TEAM_DONE_AFTER_ACTIVE_WORKER' }, finish_reason: null }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
        res.end('data: [DONE]\n\n')
      })
    })
    await new Promise(resolve => mockProv.listen(0, '127.0.0.1', resolve))
    const mockProvPort = mockProv.address().port

    const events = []
    let localWs = null
    const localCdp = http.createServer((req, res) => {
      if (req.url === '/json/list') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([{
          id: 'idle-page-1',
          type: 'page',
          title: 'Antigravity',
          url: 'http://127.0.0.1:4100/c/conv_idle',
          webSocketDebuggerUrl: `ws://127.0.0.1:${localCdp.address().port}/devtools/page/idle-page-1`,
        }]))
        return
      }
      res.writeHead(404).end()
    })
    localCdp.on('upgrade', (req, socket) => {
      const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
      localWs = attachWs(socket, raw => {
        const msg = JSON.parse(raw)
        if (msg.method === 'Runtime.evaluate') {
          const expr = msg.params?.expression || ''
          events.push(expr)
          if (expr.includes('__agySupplier?.version')) {
            localWs.send({ id: msg.id, result: { result: { value: PKG_VERSION } } })
            return
          }
          localWs.send({ id: msg.id, result: { result: { value: 1 } } })
          return
        }
        localWs.send({ id: msg.id, result: {} })
      })
    })
    await new Promise(resolve => localCdp.listen(0, '127.0.0.1', resolve))
    fs.writeFileSync(portFile, `${localCdp.address().port}\n/devtools/browser/test\n`, 'utf8')

    const localInj = createSupplierInjector({
      getCatalog: () => [{
        id: 'mock',
        name: 'Mock',
        protocol: 'openai',
        baseUrl: `http://127.0.0.1:${mockProvPort}/v1`,
        apiKey: 'sk-idle',
        models: ['lead-model'],
      }],
      portFile,
      mixStore,
      healthStore,
      sessionsDir,
      historyDir: path.join(tmp, 'history'),
      uiStatePath: path.join(tmp, 'ui.json'),
      activeWorkspaceStore: path.join(tmp, 'ws.json'),
      activeConversationStore: path.join(tmp, 'conv.json'),
      mnemonDataDir: path.join(tmp, 'mnemon-empty'),
      flushIntervalMs: 10,
      pollIntervalMs: 80,
      idleTimeoutMs: 320,
      hardTimeoutMs: 10_000,
      log: () => {},
    })

    const sendReq = (requestId, prompt) => localWs.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete',
          requestId,
          conversationId: 'conv_idle',
          ref: 'mock::lead-model',
          cwd: workspace,
          toolsMode: 'web_readonly',
          messages: [{ role: 'user', content: `/teamwork [skip-interview] ${prompt}` }],
        }),
      },
    })

    const waitForEvent = async (pred, timeoutMs = 6000) => {
      const end = Date.now() + timeoutMs
      while (Date.now() < end) {
        const hit = events.find(pred)
        if (hit) return hit
        await new Promise(r => setTimeout(r, 25))
      }
      throw new Error('Timed out waiting for expected CDP host event')
    }

    try {
      const waitEnd = Date.now() + 3000
      while (!localWs && Date.now() < waitEnd) await new Promise(r => setTimeout(r, 20))
      assert.ok(localWs, 'CDP websocket should connect')
      await new Promise(r => setTimeout(r, 60))

      // Case A: active worker runs ~600ms (> 320ms idleTimeoutMs) -> MUST complete, NOT idle-timeout!
      sendReq('req_active_worker', 'active-worker-case')
      const completeExpr = await waitForEvent(e => e.includes('__agySupplierHost?.complete("req_active_worker"'))
      assert.match(completeExpr, /TEAM_DONE_AFTER_ACTIVE_WORKER/)
      assert.equal(events.some(e => e.includes('__agySupplierHost?.error("req_active_worker"')), false)

      // Case B: hung worker produces zero activity -> MUST still hit idle timeout and cancel orphan worker!
      sendReq('req_hung_worker', 'hung-worker-case')
      const errExpr = await waitForEvent(e => e.includes('__agySupplierHost?.error("req_hung_worker"'))
      assert.match(errExpr, /供应商调用空闲超时（20 分钟无进展）/)
      // Verify the hung background worker session was cancelled on error path (not left running as orphan)
      assert.ok(lastSpawnedSid, 'expected hung worker sessionId')
      const hungSession = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${lastSpawnedSid}.json`), 'utf8'))
      assert.equal(hungSession.status, 'cancelled', 'orphan worker must be cancelled on lead error/timeout')
    } finally {
      try { hungWorkerRes?.end() } catch {}
      localInj.stop()
      localCdp.close()
      mockProv.close()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('auto-cancels orphan workers on early lead completion and archives verbose intermediate progress notes into reasoning', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inj-archive-'))
    const workspace = path.join(tmp, 'ws')
    const sessionsDir = path.join(tmp, 'sessions')
    const portFile = path.join(tmp, 'DevToolsActivePort')
    const mixStore = path.join(tmp, 'mix.json')
    const healthStore = path.join(tmp, 'health.json')
    fs.mkdirSync(workspace, { recursive: true })
    fs.writeFileSync(path.join(workspace, 'f.txt'), 'content', 'utf8')

    let orphanRes = null
    let leadTurn = 0
    const mockProv = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        const payload = JSON.parse(body || '{}')
        const msgs = payload.messages || []
        const userText = msgs.filter(m => m.role === 'user').map(m => String(m.content || '')).join('\n')
        const isLead = msgs.some(m => m.role === 'system' && String(m.content || '').includes('Team Lead'))
        res.writeHead(200, { 'content-type': 'text/event-stream' })

        if (!isLead && userText.includes('ORPHAN_FOREVER')) {
          orphanRes = res
          res.flushHeaders?.()
          return
        }

        leadTurn++
        if (leadTurn === 1) {
          // Turn 1: spawn an orphan worker (never waited) + emit short progress monologue
          res.write(`data: ${JSON.stringify({
            choices: [{
              delta: {
                content: '进度第1步：启动后台工人检查环境。',
                tool_calls: [{
                  index: 0,
                  id: 'call_spawn_orphan',
                  type: 'function',
                  function: { name: 'team_spawn_worker', arguments: JSON.stringify({ role: 'Orphan Worker', task: 'ORPHAN_FOREVER' }) },
                }],
              },
              finish_reason: null,
            }],
          })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        if (leadTurn <= 4) {
          res.write(`data: ${JSON.stringify({
            choices: [{
              delta: {
                content: `进度第${leadTurn}步：继续核对文件状态。`,
                tool_calls: [{
                  index: 0,
                  id: `call_read_${leadTurn}`,
                  type: 'function',
                  function: { name: 'read_file', arguments: JSON.stringify({ path: 'f.txt' }) },
                }],
              },
              finish_reason: null,
            }],
          })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        const finalSummary = '## 最终交付汇总\n\n本次任务已全部完成并通过多维度核查：工作区文件结构完整、核心模块逻辑清晰、边界条件覆盖完备，所有自动化验收指标均达到预期标准，未发现阻断性异常或遗留风险。详细结论与交付产物路径已经核对确认，可直接投入后续开发或上线使用。'
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '最终收尾思考', content: finalSummary }, finish_reason: null }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
        res.end('data: [DONE]\n\n')
      })
    })
    await new Promise(resolve => mockProv.listen(0, '127.0.0.1', resolve))
    const mockProvPort = mockProv.address().port

    let localWs = null
    const events = []
    const localCdp = http.createServer((req, res) => {
      if (req.url === '/json/list') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([{
          id: 'archive-page-1',
          type: 'page',
          title: 'Antigravity',
          url: 'http://127.0.0.1:4100/c/conv_archive',
          webSocketDebuggerUrl: `ws://127.0.0.1:${localCdp.address().port}/devtools/page/archive-page-1`,
        }]))
        return
      }
      res.writeHead(404).end()
    })
    localCdp.on('upgrade', (req, socket) => {
      const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
      localWs = attachWs(socket, raw => {
        const msg = JSON.parse(raw)
        if (msg.method === 'Runtime.evaluate') {
          const expr = msg.params?.expression || ''
          events.push(expr)
          if (expr.includes('__agySupplier?.version')) {
            localWs.send({ id: msg.id, result: { result: { value: PKG_VERSION } } })
            return
          }
          localWs.send({ id: msg.id, result: { result: { value: 1 } } })
          return
        }
        localWs.send({ id: msg.id, result: {} })
      })
    })
    await new Promise(resolve => localCdp.listen(0, '127.0.0.1', resolve))
    fs.writeFileSync(portFile, `${localCdp.address().port}\n/devtools/browser/test\n`, 'utf8')

    const localInj = createSupplierInjector({
      getCatalog: () => [{
        id: 'mock',
        name: 'Mock',
        protocol: 'openai',
        baseUrl: `http://127.0.0.1:${mockProvPort}/v1`,
        apiKey: 'sk-arch',
        models: ['lead-model'],
      }],
      portFile,
      mixStore,
      healthStore,
      sessionsDir,
      historyDir: path.join(tmp, 'history'),
      uiStatePath: path.join(tmp, 'ui.json'),
      activeWorkspaceStore: path.join(tmp, 'ws.json'),
      activeConversationStore: path.join(tmp, 'conv.json'),
      mnemonDataDir: path.join(tmp, 'mnemon-empty'),
      flushIntervalMs: 10,
      pollIntervalMs: 80,
      idleTimeoutMs: 5000,
      hardTimeoutMs: 15_000,
      log: () => {},
    })

    try {
      const waitEnd = Date.now() + 3000
      while (!localWs && Date.now() < waitEnd) await new Promise(r => setTimeout(r, 20))
      assert.ok(localWs)
      await new Promise(r => setTimeout(r, 60))

      localWs.send({
        method: 'Runtime.bindingCalled',
        params: {
          name: '__agySupplierBridge',
          payload: JSON.stringify({
            type: 'complete',
            requestId: 'req_archive_orphan',
            conversationId: 'conv_archive',
            ref: 'mock::lead-model',
            cwd: workspace,
            toolsMode: 'web_readonly',
            messages: [{ role: 'user', content: '/teamwork [skip-interview] 测试归档与孤儿清理' }],
          }),
        },
      })

      const deadline = Date.now() + 6000
      let completeExpr = ''
      while (Date.now() < deadline) {
        completeExpr = events.find(e => e.includes('__agySupplierHost?.complete("req_archive_orphan"')) || ''
        if (completeExpr) break
        await new Promise(r => setTimeout(r, 25))
      }
      assert.ok(completeExpr, 'expected complete event')
      // Parse complete(id, answer, convId, reasoning, metrics) arguments
      const m = completeExpr.match(/complete\(([\s\S]+)\) \? 1 : 0$/)
      assert.ok(m)
      const [reqId, finalAns, _cid, finalReason] = JSON.parse(`[${m[1]}]`)
      assert.equal(reqId, 'req_archive_orphan')
      assert.match(finalAns, /团队模式/)
      assert.match(finalAns, /最终交付汇总/)
      assert.match(finalAns, /后台仍有 1 个只读子代理继续运行/)
      assert.equal(finalAns.includes('进度第2步'), false, 'intermediate progress monologue should be archived out of final answer')
      assert.match(finalReason, /执行过程记录/)
      assert.match(finalReason, /进度第2步/)

      // Verify read_only background worker stays alive (not forcibly killed when Lead replies)
      const sessionFiles = fs.readdirSync(sessionsDir).filter(f => f.endsWith('.json')).map(f => JSON.parse(fs.readFileSync(path.join(sessionsDir, f), 'utf8')))
      const orphan = sessionFiles.find(s => s.role === 'Orphan Worker')
      assert.ok(orphan)
      assert.equal(orphan.status, 'running')
      // Clean up running background worker via bridge cancelWorker
      localWs.send({
        method: 'Runtime.bindingCalled',
        params: { name: '__agySupplierBridge', payload: JSON.stringify({ type: 'cancelWorker', sessionId: orphan.id }) },
      })
      await new Promise(r => setTimeout(r, 80))
    } finally {
      try { orphanRes?.end() } catch {}
      localInj.stop()
      localCdp.close()
      mockProv.close()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('buildPluginsAndSkillsDirectContext injects attached plugin rules, CAD bridge notes, and enabled skills catalog', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-plugins-ctx-'))
    const cfgDir = path.join(tmp, 'config')
    const home = path.join(tmp, 'home')
    try {
      fs.mkdirSync(path.join(cfgDir, 'skills', 'user-skill'), { recursive: true })
      fs.mkdirSync(path.join(home, '.agents', 'skills', 'agent-skill'), { recursive: true })
      fs.mkdirSync(path.join(cfgDir, 'plugins', 'cad', 'rules'), { recursive: true })
      fs.mkdirSync(path.join(cfgDir, 'plugins', 'cad', 'skills', 'gemcad-opensource'), { recursive: true })
      fs.mkdirSync(path.join(cfgDir, 'plugins', 'disabled-plug', 'skills', 'hidden-skill'), { recursive: true })
      fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({
        plugins: { cad: { enabled: true }, 'disabled-plug': { enabled: false } },
      }), 'utf8')
      fs.writeFileSync(path.join(cfgDir, 'skills', 'user-skill', 'SKILL.md'), '---\nname: user-skill\ndescription: Custom user skill\n---\nBody', 'utf8')
      fs.writeFileSync(path.join(home, '.agents', 'skills', 'agent-skill', 'SKILL.md'), '---\nname: agent-skill\ndescription: >-\n  Multi-line agent skill\n  description\n---\nBody', 'utf8')
      fs.writeFileSync(path.join(cfgDir, 'plugins', 'cad', 'rules', 'AGENTS.md'), '# CAD Rules\nAlways call gemcad_status first.', 'utf8')
      fs.writeFileSync(path.join(cfgDir, 'plugins', 'cad', 'skills', 'gemcad-opensource', 'SKILL.md'), '---\nname: gemcad-opensource\ndescription: Open-source CAD workflows\n---\nBody', 'utf8')
      fs.writeFileSync(path.join(cfgDir, 'plugins', 'disabled-plug', 'skills', 'hidden-skill', 'SKILL.md'), '---\nname: hidden-skill\ndescription: Should not appear\n---\nBody', 'utf8')

      const ctx = buildPluginsAndSkillsDirectContext({
        configDir: cfgDir,
        homeDir: home,
        mcpServers: [{ id: 'cad_cad', alias: 'cad', pluginName: 'cad' }],
        allowExternalPaths: true,
      })
      assert.ok(ctx.includes('<plugin-rules plugin="cad" file="AGENTS.md">'))
      assert.ok(ctx.includes('Always call gemcad_status first.'))
      assert.ok(ctx.includes('<cad-bridge-notes>'))
      assert.ok(ctx.includes('<available-skills>'))
      assert.ok(ctx.includes('- user-skill ('))
      assert.ok(ctx.includes('- agent-skill ('))
      assert.ok(ctx.includes('Multi-line agent skill description'))
      assert.ok(ctx.includes('- gemcad-opensource ('))
      assert.equal(ctx.includes('hidden-skill'), false, 'disabled plugin skills must not be injected')

      const restricted = buildPluginsAndSkillsDirectContext({
        configDir: cfgDir,
        homeDir: home,
        mcpServers: [{ id: 'cad_cad', alias: 'cad', pluginName: 'cad' }],
        allowExternalPaths: false,
      })
      assert.ok(restricted.includes('<plugin-rules plugin="cad"'))
      assert.equal(restricted.includes('<available-skills>'), false, 'external skill paths require allowExternalPaths')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('direct chat executor preserves >1000-char tool output while still redacting API keys', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-noclip-'))
    const workspace = path.join(tmp, 'ws')
    const mixStore = path.join(tmp, 'mix.json')
    const portFile = path.join(tmp, 'DevToolsActivePort')
    fs.mkdirSync(workspace, { recursive: true })
    fs.writeFileSync(mixStore, JSON.stringify({ chatToolsMode: 'full', mcpServers: [] }), 'utf8')

    let seenToolOutput = ''
    let turn = 0
    const secretKey = 'sk-super-secret-noclip-key-9999'
    const mockProv = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}')
        turn++
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (turn === 1) {
          const cmd = `node -e "process.stdout.write('X'.repeat(2500) + ' ' + '${secretKey}' + ' TAIL_MARKER')"`
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_long', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: cmd }) } }] } }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`)
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        const toolMsg = (parsed.messages || []).find(m => m.role === 'tool')
        seenToolOutput = String(toolMsg?.content || '')
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `tool_len=${seenToolOutput.length}` }, finish_reason: 'stop' }] })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    await new Promise(resolve => mockProv.listen(0, '127.0.0.1', resolve))
    const provPort = mockProv.address().port

    const events = []
    let localWs = null
    const localCdp = http.createServer((req, res) => {
      if (req.url === '/json/list') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([{
          id: 'p_noclip',
          type: 'page',
          title: 'Antigravity',
          url: 'http://127.0.0.1:4100/c/conv_noclip',
          webSocketDebuggerUrl: `ws://127.0.0.1:${localCdp.address().port}/devtools/page/p_noclip`,
        }]))
        return
      }
      res.writeHead(404); res.end()
    })
    localCdp.on('upgrade', (req, socket) => {
      const key = req.headers['sec-websocket-key']
      const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
      localWs = attachWs(socket, raw => {
        const msg = JSON.parse(raw)
        if (msg.method === 'Runtime.evaluate') {
          const expr = msg.params?.expression || ''
          events.push(expr)
          if (expr.includes('__agySupplier?.version')) {
            localWs.send({ id: msg.id, result: { result: { value: PKG_VERSION } } })
            return
          }
          localWs.send({ id: msg.id, result: { result: { value: 1 } } })
          return
        }
        localWs.send({ id: msg.id, result: {} })
      })
    })
    await new Promise(resolve => localCdp.listen(0, '127.0.0.1', resolve))
    fs.writeFileSync(portFile, `${localCdp.address().port}\n/devtools/browser/test\n`)

    const localInj = createSupplierInjector({
      getCatalog: () => [{ id: 'mock', name: 'Mock', protocol: 'openai', baseUrl: `http://127.0.0.1:${provPort}/v1`, apiKey: secretKey, models: ['m1'] }],
      portFile,
      mixStore,
      activeWorkspaceStore: path.join(tmp, 'ws.json'),
      activeConversationStore: path.join(tmp, 'conv.json'),
      hostConfigPath: path.join(tmp, 'host-cfg.json'),
      healthStore: path.join(tmp, 'health.json'),
      historyDir: path.join(tmp, 'history'),
      uiStatePath: path.join(tmp, 'ui-state.json'),
      sessionsDir: path.join(tmp, 'sessions'),
      auditLog: path.join(tmp, 'audit.jsonl'),
      pollIntervalMs: 50,
      log: () => {},
    })

    try {
      const waitEnd = Date.now() + 3000
      while (!localWs && Date.now() < waitEnd) await new Promise(r => setTimeout(r, 20))
      assert.ok(localWs)
      await new Promise(r => setTimeout(r, 60))

      localWs.send({
        method: 'Runtime.bindingCalled',
        params: {
          name: '__agySupplierBridge',
          payload: JSON.stringify({
            type: 'complete',
            requestId: 'req_noclip',
            conversationId: 'conv_noclip',
            ref: 'mock::m1',
            cwd: workspace,
            toolsMode: 'full',
            messages: [{ role: 'user', content: 'run long output check' }],
          }),
        },
      })

      const deadline = Date.now() + 5000
      let completeExpr = ''
      while (Date.now() < deadline) {
        completeExpr = events.find(e => e.includes('__agySupplierHost?.complete("req_noclip"')) || ''
        if (completeExpr) break
        await new Promise(r => setTimeout(r, 25))
      }
      assert.ok(completeExpr, 'expected complete event')
      assert.ok(seenToolOutput.length > 2500, `expected >2500 chars tool output (not 1000-char clipped), got ${seenToolOutput.length}`)
      assert.ok(seenToolOutput.includes('TAIL_MARKER'), 'tail marker must not be silently truncated')
      assert.equal(seenToolOutput.includes(secretKey), false, 'API key must still be redacted')
      assert.ok(seenToolOutput.includes('[REDACTED]'), 'redaction placeholder must be present')
    } finally {
      localInj.stop()
      localCdp.close()
      mockProv.close()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})

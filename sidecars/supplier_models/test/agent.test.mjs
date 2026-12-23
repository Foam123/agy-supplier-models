import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import {
  appendUserMessageToProtocol,
  AUTO_CONTINUE_PROMPT,
  cancelSupplierAgent,
  captureWorkspaceSnapshot,
  clearFinishedAgentSessions,
  clearMemorySessionsForTest,
  continueSupplierAgent,
  createAgentSession,
  diffWorkspaceSnapshots,
  ESCALATION_PROTOCOL_SUFFIX,
  extractConversation,
  getAgentSession,
  getAnyWorkerSession,
  isRecoverableStreamDrop,
  listAgentSessions,
  listAllWorkerSessions,
  mergeSupplierAgentWorktree,
  runSupplierAgent,
  saveLiveAskRecord,
  waitSupplierAgents,
} from '../agent.mjs'
import { runGit } from '../worktree.mjs'
import { buildSafeEnv, checkCommandPolicy, createToolExecutor, isSensitivePath, normalizeToolArgs, resolveSafePath } from '../agent_tools.mjs'
import { loadActiveWorkspace, readHostPermissions, resolveEffectivePermissions, saveActiveWorkspace, saveMixConfig } from '../mix_settings.mjs'
import { formatFetchError, resolveModelRef } from '../provider.mjs'

let server
let baseUrl = ''
const protocolTurns = new Map()

before(async () => {
  server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}')
      const url = req.url || ''
      const key = `${url}:${parsed.model || 'gem'}`
      const n = (protocolTurns.get(key) || 0) + 1
      protocolTurns.set(key, n)

      if (url.endsWith('/chat/completions') && parsed.model === 'drop-502-then-ok' && n === 1) {
        res.writeHead(502, { 'content-type': 'text/plain' })
        res.end('Bad Gateway 502')
        return
      }
      if (url.endsWith('/chat/completions') && parsed.model === 'fatal-401') {
        res.writeHead(401, { 'content-type': 'text/plain' })
        res.end('401 invalid api key')
        return
      }

      res.writeHead(200, { 'content-type': 'application/json' })

      if (url.endsWith('/chat/completions')) {
        if (parsed.model === 'drop-502-then-ok') {
          res.end(JSON.stringify({
            choices: [{ message: { role: 'assistant', content: `Recovered after 502 on attempt ${n}` } }],
          }))
          return
        }
        if (parsed.model === 'length-text-continue') {
          if (n === 1) {
            res.end(JSON.stringify({
              choices: [{ finish_reason: 'length', message: { role: 'assistant', content: 'Part 1...' } }],
            }))
            return
          }
          const sawContinuePrompt = parsed.messages?.some(m => m.role === 'user' && String(m.content).includes('刚才上游流式连接中断'))
          res.end(JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: `Part 2 complete; sawContinue=${sawContinuePrompt}` } }],
          }))
          return
        }
        if (parsed.model === 'wt-cmd-create') {
          if (n === 1) {
            res.end(JSON.stringify({
              choices: [{
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [{ id: 'tc_wt_cmd', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'node -e "require(\'node:fs\').writeFileSync(\'from_cmd.txt\', \'ok\')"' }) } }],
                },
              }],
            }))
            return
          }
          res.end(JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'Created file via command' } }],
          }))
          return
        }
        if (parsed.model === 'git-commit-sneak') {
          if (n === 1) {
            res.end(JSON.stringify({
              choices: [{
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [{
                    id: 'tc_git_commit',
                    type: 'function',
                    function: {
                      name: 'run_command',
                      arguments: JSON.stringify({ command: 'node -e "require(\'node:fs\').writeFileSync(\'sneak.txt\', \'x\')" && git add sneak.txt && git commit -m "sneak"' }),
                    },
                  }],
                },
              }],
            }))
            return
          }
          res.end(JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'Committed sneakily' } }],
          }))
          return
        }
        if (parsed.model === 'truncated-tool') {
          res.end(JSON.stringify({
            choices: [{
              finish_reason: 'length',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: 'tc_trunc', type: 'function', function: { name: 'write_file', arguments: '{"path":"app.js","content":"' } }],
              },
            }],
          }))
          return
        }
        if (parsed.model === 'malformed-tool') {
          if (n === 1) {
            res.end(JSON.stringify({
              choices: [{
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [{ id: 'tc_bad', type: 'function', function: { name: 'read_file', arguments: '{"path":' } }],
                },
              }],
            }))
            return
          }
          const lastToolOut = parsed.messages?.at(-1)?.content || ''
          res.end(JSON.stringify({
            choices: [{
              message: {
                role: 'assistant',
                content: `Recovered: ${lastToolOut.includes('invalid or truncated JSON') ? 'YES' : 'NO'}`,
              },
            }],
          }))
          return
        }
        if (parsed.model === 'loop-forever') {
          res.end(JSON.stringify({
            choices: [{
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: `tc_${n}`, type: 'function', function: { name: 'list_dir', arguments: '{}' } }],
              },
            }],
          }))
          return
        }
        // Check if this is a continued turn (last user message asks for follow-up)
        const lastMsg = parsed.messages?.at(-1)
        if (lastMsg?.role === 'user' && String(lastMsg.content).includes('follow-up check')) {
          res.end(JSON.stringify({
            choices: [{ message: { role: 'assistant', content: `Continued OK; historyLen=${parsed.messages.length}` } }],
          }))
          return
        }
        if (n === 1) {
          res.end(JSON.stringify({
            choices: [{
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  { id: 'c1', type: 'function', function: { name: 'list_dir', arguments: '{}' } },
                  { id: 'c2', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'app.js' }) } },
                ],
              },
            }],
          }))
          return
        }
        if (n === 2) {
          res.end(JSON.stringify({
            choices: [{
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  { id: 'c3', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'app.js', target: 'world', replacement: 'supplier' }) } },
                  { id: 'c4', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'node -e "console.log(require(\'./app.js\').greet())"' }) } },
                ],
              },
            }],
          }))
          return
        }
        const toolOut = parsed.messages?.at(-1)?.content || ''
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: `<think>verified command output</think>Done OpenAI: ${toolOut.includes('hello supplier') ? 'VERIFIED' : 'MISSING'}`,
            },
          }],
        }))
        return
      }

      if (url.endsWith('/responses')) {
        if (n === 1) {
          res.end(JSON.stringify({
            output: [
              { type: 'reasoning', summary: [{ type: 'summary_text', text: 'inspecting workspace' }] },
              { type: 'function_call', call_id: 'rc1', name: 'search_files', arguments: JSON.stringify({ query: 'supplier' }) },
            ],
          }))
          return
        }
        if (n === 2) {
          res.end(JSON.stringify({
            output: [
              { type: 'function_call', call_id: 'rc2', name: 'edit_file', arguments: JSON.stringify({ path: 'app.js', target: 'supplier', replacement: 'responses' }) },
            ],
          }))
          return
        }
        res.end(JSON.stringify({
          output_text: 'Done Responses',
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'Done Responses' }] }],
        }))
        return
      }

      if (url.endsWith('/v1/messages')) {
        if (n === 1) {
          res.end(JSON.stringify({
            content: [
              { type: 'thinking', thinking: 'claude inspecting' },
              { type: 'tool_use', id: 'tu1', name: 'read_file', input: { path: 'app.js' } },
            ],
          }))
          return
        }
        if (n === 2) {
          res.end(JSON.stringify({
            content: [
              { type: 'tool_use', id: 'tu2', name: 'write_file', input: { path: 'note.txt', content: 'from anthropic' } },
            ],
          }))
          return
        }
        res.end(JSON.stringify({
          content: [{ type: 'text', text: 'Done Anthropic' }],
        }))
        return
      }

      if (/:(?:stream)?generateContent/i.test(url)) {
        if (n === 1) {
          res.end(JSON.stringify({
            candidates: [{
              content: {
                parts: [
                  { thought: true, text: 'gem planning' },
                  { functionCall: { name: 'read_file', args: { path: 'app.js' } } },
                ],
              },
            }],
          }))
          return
        }
        res.end(JSON.stringify({
          candidates: [{
            content: {
              parts: [{ text: 'Done Gemini' }],
            },
          }],
        }))
        return
      }

      res.writeHead(404); res.end('unknown')
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  await new Promise(resolve => server.close(resolve))
})

describe('agent_tools.mjs path sandboxing and permission modes', () => {
  it('blocks ../ traversal, external absolute paths, and directory junction escapes', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-safe-'))
    const work = path.join(tmp, 'workspace')
    const outside = path.join(tmp, 'outside')
    fs.mkdirSync(work)
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'nope')

    assert.throws(() => resolveSafePath(work, '../outside/secret.txt'), /路径越界/)
    assert.throws(() => resolveSafePath(work, outside), /路径越界/)

    const linkPath = path.join(work, 'escape-link')
    try {
      fs.symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
      assert.throws(() => resolveSafePath(work, 'escape-link/secret.txt'), /路径越界/)
    } catch {
      // Skip symlink check only if platform denies link creation
    }

    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('enforces read_only and workspace_write tool permissions strictly', async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-perm-'))
    fs.writeFileSync(path.join(work, 'a.txt'), 'hello')

    const ro = createToolExecutor({ cwd: work, mode: 'read_only', allowCommands: true })
    assert.deepEqual(ro.definitions.map(d => d.name), ['web_search', 'web_fetch', 'list_dir', 'find_files', 'search_files', 'read_file'])
    const wDenied = await ro.execute('write_file', { path: 'b.txt', content: 'x' })
    assert.equal(wDenied.ok, false)
    assert.match(wDenied.output, /Permission denied/)
    const cDenied = await ro.execute('run_command', { command: 'echo hi' })
    assert.equal(cDenied.ok, false)

    const ww = createToolExecutor({ cwd: work, mode: 'workspace_write', allowCommands: false })
    assert.deepEqual(ww.definitions.map(d => d.name), ['web_search', 'web_fetch', 'list_dir', 'find_files', 'search_files', 'read_file', 'write_file', 'edit_file', 'delete_file'])
    assert.equal((await ww.execute('write_file', { path: 'sub/b.txt', content: 'ok' })).ok, true)
    const found = await ww.execute('find_files', { pattern: '*.txt' })
    assert.equal(found.ok, true)
    assert.match(found.output, /sub\/b\.txt/)
    assert.equal((await ww.execute('delete_file', { path: 'sub/b.txt' })).ok, true)
    assert.equal((await ww.execute('run_command', { command: 'echo hi' })).ok, false)
    assert.deepEqual(ww.getModifiedFiles(), ['sub/b.txt'])

    const bigFile = path.join(work, 'huge.log')
    fs.writeFileSync(bigFile, Buffer.alloc(5 * 1024 * 1024 + 10, 65))
    const bigRes = await ww.execute('read_file', { path: 'huge.log' })
    assert.equal(bigRes.ok, false)
    assert.match(bigRes.output, /文件过大/)

    fs.rmSync(work, { recursive: true, force: true })
  })

  it('allows scratch workspace paths & && chained commands on Windows while protecting internal plugin_data/config', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sec-'))
    const work = path.join(tmp, 'work')
    const audit = path.join(tmp, 'audit.jsonl')
    fs.mkdirSync(work)
    fs.writeFileSync(path.join(work, 'demo.txt'), 'line1\nold line\nline3\n')

    assert.equal(checkCommandPolicy('cd "C:\\Users\\dev\\.gemini\\antigravity\\scratch\\omni3d-studio" && python -V').allowed, true)
    assert.equal(checkCommandPolicy('git push --force origin main').allowed, false)
    assert.equal(checkCommandPolicy('cat ~/.gemini/antigravity/plugin_data/agy-powertools/ai-providers.json').allowed, false)
    assert.equal(checkCommandPolicy('cat ~/.gemini/config/plugins/agy-supplier-models/plugin.json').allowed, false)
    assert.equal(checkCommandPolicy('powershell -EncodedCommand ZQBjAGgAbwAgADEAMgAzAA==').allowed, false)
    assert.equal(checkCommandPolicy('rm -rf /').allowed, false)
    assert.equal(checkCommandPolicy('node -v').allowed, true)

    const exec = createToolExecutor({ cwd: work, mode: 'workspace_write', allowCommands: true, auditLog: audit })
    const chained = await exec.execute('run_command', { command: 'node -e "console.log(1)" && node -e "console.log(2)"' })
    assert.equal(chained.ok, true)
    assert.match(chained.output, /1[\s\S]*2/)

    // Web-only executor without cwd
    const webOnly = createToolExecutor({ cwd: '', allowWeb: true })
    assert.deepEqual(webOnly.definitions.map(d => d.name), ['web_search', 'web_fetch'])
    const noWs = await webOnly.execute('read_file', { path: 'demo.txt' })
    assert.equal(noWs.ok, false)
    assert.match(noWs.output, /未关联本地工作区/)

    const scrubbed = buildSafeEnv({ PATH: '/bin', OPENAI_API_KEY: 'sk-123', ANTIGRAVITY_CSRF_TOKEN: 'tok', MY_VAR: 'keep' })
    assert.equal(scrubbed.MY_VAR, 'keep')
    assert.equal('OPENAI_API_KEY' in scrubbed, false)
    assert.equal('ANTIGRAVITY_CSRF_TOKEN' in scrubbed, false)

    const blocked = await exec.execute('run_command', { command: 'git reset --hard HEAD' })
    assert.equal(blocked.ok, false)
    assert.match(blocked.output, /safety policy/i)

    await exec.execute('edit_file', { path: 'demo.txt', target: 'old line', replacement: 'new line' })
    const diffs = exec.getFileDiffs()
    assert.equal(diffs.length, 1)
    assert.equal(diffs[0].path, 'demo.txt')
    assert.match(diffs[0].preview, /- old line/)
    assert.match(diffs[0].preview, /\+ new line/)

    const prevToken = process.env.TEST_SECRET_TOKEN
    process.env.TEST_SECRET_TOKEN = 'must-not-leak'
    const envCheck = await exec.execute('run_command', { command: 'node -e "console.log(Boolean(process.env.TEST_SECRET_TOKEN))"' })
    if (prevToken === undefined) delete process.env.TEST_SECRET_TOKEN
    else process.env.TEST_SECRET_TOKEN = prevToken
    assert.equal(envCheck.ok, true)
    assert.match(envCheck.output, /false/)

    const auditLines = fs.readFileSync(audit, 'utf8').trim().split(/\r?\n/).map(JSON.parse)
    assert.equal(auditLines.length, 3)
    assert.equal(auditLines[0].allowed, true)
    assert.equal(auditLines[1].allowed, false)
    assert.equal(auditLines[2].allowed, true)

    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('supports Turbo allowExternalPaths across host folders while blocking sensitive credential stores', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-turbo-'))
    const work = path.join(tmp, 'ws')
    const outsideDir = path.join(tmp, 'outside')
    const hostCfg = path.join(tmp, 'host-config.json')
    const activeWsStore = path.join(tmp, 'active-ws.json')
    fs.mkdirSync(work)
    fs.mkdirSync(outsideDir)
    fs.writeFileSync(path.join(outsideDir, 'ext.txt'), 'external hello')
    fs.writeFileSync(hostCfg, JSON.stringify({
      userSettings: {
        permissionPreset: 'AGENT_PERMISSION_PRESET_TURBO',
        nonWorkspaceFileAccessPolicy: 'AGENT_SETTING_POLICY_ALLOW',
      },
    }))

    const host = readHostPermissions(hostCfg)
    assert.equal(host.isTurbo, true)
    assert.equal(host.allowExternalPaths, true)

    const effDefault = resolveEffectivePermissions({}, { hostConfigPath: hostCfg })
    assert.equal(effDefault.allowExternalPaths, true)
    const effRoles = resolveEffectivePermissions({ followHostPermissions: false, orchestratorPlanner: 'p1::m1', orchestratorExecutor: 'p2::m2', orchestratorExecutorReasoning: 'high' }, { hostConfigPath: hostCfg })
    assert.equal(effRoles.allowExternalPaths, false)
    assert.equal(effRoles.planner, 'p1::m1')
    assert.equal(effRoles.executor, 'p2::m2')
    assert.equal(effRoles.executorReasoning, 'high')

    saveActiveWorkspace(work, activeWsStore)
    assert.equal(loadActiveWorkspace(activeWsStore), work)

    const extExec = createToolExecutor({ cwd: work, mode: 'workspace_write', allowExternalPaths: true })
    const readOut = await extExec.execute('read_file', { path: path.join(outsideDir, 'ext.txt') })
    assert.equal(readOut.ok, true)
    assert.match(readOut.output, /external hello/)

    const writeOut = await extExec.execute('write_file', { path: path.join(outsideDir, 'created.txt'), content: 'written' })
    assert.equal(writeOut.ok, true)
    assert.equal(fs.readFileSync(path.join(outsideDir, 'created.txt'), 'utf8'), 'written')

    const noWsExt = createToolExecutor({ cwd: '', mode: 'workspace_write', allowExternalPaths: true })
    assert.equal(noWsExt.hasLocalTools, true)
    const readNoWs = await noWsExt.execute('read_file', { path: path.join(outsideDir, 'ext.txt') })
    assert.equal(readNoWs.ok, true)

    // Still blocks sensitive credential paths even with allowExternalPaths=true
    assert.throws(() => resolveSafePath(work, 'C:\\Users\\dev\\.gemini\\antigravity\\plugin_data\\agy-powertools\\ai-providers.json', { allowExternalPaths: true }), /安全策略拦截/)
    assert.throws(() => resolveSafePath(work, 'C:\\Users\\dev\\.ssh\\id_rsa', { allowExternalPaths: true }), /安全策略拦截/)

    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('unwraps nested input JSON args, distinguishes empty commands from safety blocks, and allows non-recursive del /q while blocking destructive del', async () => {
    // 1. Nested input/arguments wrapper unwrapping
    assert.deepEqual(normalizeToolArgs({ input: '{"command":"node -v"}' }), { command: 'node -v' })
    assert.deepEqual(normalizeToolArgs({ input: { path: 'a.txt' } }), { path: 'a.txt' })
    assert.deepEqual(normalizeToolArgs({ command: 'node -v', input: 'keep' }), { command: 'node -v', input: 'keep' })

    // 2. Refined del/erase command policy
    assert.equal(checkCommandPolicy('del /q tools\\_tmp\\_cleanup.ps1').allowed, true)
    assert.equal(checkCommandPolicy('del /f /q "H:\\Study\\2026\\AI\\tmp\\_inspect.ps1"').allowed, true)
    assert.equal(checkCommandPolicy('cmd /c "del /q tools\\_tmp\\a*.html 2>nul"').allowed, true)
    assert.equal(checkCommandPolicy('del /s tools\\_tmp').allowed, false)
    assert.equal(checkCommandPolicy('del /q /s tools\\_tmp').allowed, false)
    assert.equal(checkCommandPolicy('del /f /q C:\\*').allowed, false)
    assert.equal(checkCommandPolicy('del /q C:\\*.*').allowed, false)
    assert.equal(checkCommandPolicy('del /q ..\\secret.txt').allowed, false)
    assert.equal(checkCommandPolicy('del /q \\*').allowed, false)
    assert.equal(checkCommandPolicy('rmdir /s /q tmpdir').allowed, false)

    // 3. Executor executes wrapped run_command / read_file and does not label empty command as 安全策略拦截
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wrap-'))
    const audit = path.join(tmp, 'audit.jsonl')
    fs.writeFileSync(path.join(tmp, 'hello.txt'), 'wrapped ok')
    const exec = createToolExecutor({ cwd: tmp, mode: 'workspace_write', allowCommands: true, auditLog: audit })

    const wrappedCmd = await exec.execute('run_command', { input: '{"command":"node -e \\"console.log(42)\\""}' })
    assert.equal(wrappedCmd.ok, true)
    assert.match(wrappedCmd.output, /42/)

    const aliasCmd = await exec.execute('run_command', { cmd: 'node -e "console.log(99)"' })
    assert.equal(aliasCmd.ok, true)
    assert.match(aliasCmd.output, /99/)

    const wrappedRead = await exec.execute('read_file', { input: '{"path":"hello.txt"}' })
    assert.equal(wrappedRead.ok, true)
    assert.match(wrappedRead.output, /wrapped ok/)

    const emptyCmd = await exec.execute('run_command', {})
    assert.equal(emptyCmd.ok, false)
    assert.equal(emptyCmd.summary, '参数错误(空命令)')
    assert.doesNotMatch(emptyCmd.summary, /安全策略拦截/)

    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('allows read-only access to non-sensitive plugin_data (e.g. cad spills) & skill/rule docs while blocking writes and credentials, and marks truncated command output', async () => {
    const cadSpill = 'C:\\Users\\dev\\.gemini\\antigravity\\plugin_data\\cad\\sessions\\default\\tool_outputs\\gemcad_setup.json'
    const cadSecret = 'C:\\Users\\dev\\.gemini\\antigravity\\plugin_data\\cad\\oauth_token.json'
    const supCfg = 'C:\\Users\\dev\\.gemini\\antigravity\\plugin_data\\agy-supplier-models\\config.json'
    const skillDoc = 'C:\\Users\\dev\\.gemini\\config\\plugins\\chrome-devtools-plugin\\skills\\cookie-debugging\\SKILL.md'
    const ruleDoc = 'C:\\Users\\dev\\.gemini\\config\\plugins\\cad\\rules\\AGENTS.md'
    const hostCfg = 'C:\\Users\\dev\\.gemini\\config\\config.json'

    assert.equal(isSensitivePath(cadSpill, { access: 'read' }), false)
    assert.equal(isSensitivePath(cadSpill, { access: 'write' }), true)
    assert.equal(isSensitivePath(skillDoc, { access: 'read' }), false)
    assert.equal(isSensitivePath(skillDoc, { access: 'write' }), true)
    assert.equal(isSensitivePath(ruleDoc, { access: 'read' }), false)
    assert.equal(isSensitivePath(ruleDoc, { access: 'write' }), true)

    assert.equal(isSensitivePath(cadSecret, { access: 'read' }), true)
    assert.equal(isSensitivePath(supCfg, { access: 'read' }), true)
    assert.equal(isSensitivePath(hostCfg, { access: 'read' }), true)
    assert.equal(checkCommandPolicy(`type "${cadSpill}"`).allowed, true)
    assert.equal(checkCommandPolicy(`type "${supCfg}"`).allowed, false)

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-trunc-'))
    const audit = path.join(tmp, 'audit.jsonl')
    try {
      const exec = createToolExecutor({ cwd: tmp, mode: 'workspace_write', allowCommands: true, auditLog: audit })
      const longOut = await exec.execute('run_command', { command: 'node -e "process.stdout.write(\'A\'.repeat(55000))"' })
      assert.equal(longOut.ok, true)
      assert.ok(longOut.output.length > 48 * 1024, 'expected full 48KB command budget before truncation marker')
      assert.match(longOut.output, /\[truncated command output at 49152 chars; original length: \d+ chars\]/)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('provider.mjs resolveModelRef and agent.mjs 4-protocol tool loops', () => {
  it('resolves exact ref and unambiguous short model name, rejecting ambiguous ones', () => {
    const providers = [
      { id: 'p1', name: 'WB', protocol: 'openai', baseUrl: `${baseUrl}/v1`, apiKey: 'k1', models: ['shared', 'unique-a'] },
      { id: 'p2', name: 'BD', protocol: 'openai', baseUrl: `${baseUrl}/v1`, apiKey: 'k2', models: ['shared'] },
    ]
    assert.equal(resolveModelRef('unique-a', providers).model, 'unique-a')
    assert.equal(resolveModelRef('BD / shared', providers).id, 'p2')
    assert.throws(() => resolveModelRef('shared', providers), /ambiguous/)
    assert.throws(() => resolveModelRef('missing', providers), /not found/)
  })

  it('runs multi-turn tool loop across OpenAI (with edit + run_command + continue), Responses, Anthropic, and Gemini', async () => {
    protocolTurns.clear()
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-loop-'))
    const work = path.join(tmp, 'work')
    const sessionsDir = path.join(tmp, 'sessions')
    const healthStore = path.join(tmp, 'health.json')
    const auditLog = path.join(tmp, 'audit.jsonl')
    fs.mkdirSync(work)
    fs.writeFileSync(path.join(work, 'app.js'), 'exports.greet = () => "hello world";\n')

    const providers = [
      { id: 'oai', name: 'OAI', protocol: 'openai', baseUrl: `${baseUrl}/v1`, apiKey: 'sk-1', models: ['m-oai', 'loop-forever', 'truncated-tool', 'malformed-tool'] },
      { id: 'resp', name: 'Resp', protocol: 'openai-responses', baseUrl: `${baseUrl}/v1`, apiKey: 'sk-2', models: ['m-resp'] },
      { id: 'anth', name: 'Anth', protocol: 'anthropic', baseUrl: `${baseUrl}`, apiKey: 'sk-3', models: ['m-anth'] },
      { id: 'gem', name: 'Gem', protocol: 'gemini', baseUrl: `${baseUrl}/v1beta`, apiKey: 'sk-4', models: ['m-gem'] },
    ]

    // 1. OpenAI: list_dir + read_file -> edit_file + run_command -> final answer (slim reasoning by default)
    const oaiRes = await runSupplierAgent({
      ref: 'oai::m-oai',
      task: 'Inspect app.js, change world to supplier, and run node verification.',
      cwd: work,
      mode: 'workspace_write',
      allowCommands: true,
      includeReasoning: true,
      providers,
      sessionsDir,
      healthStore,
      auditLog,
    })
    assert.equal(oaiRes.status, 'completed')
    assert.match(oaiRes.answer, /Done OpenAI: VERIFIED/)
    assert.equal(oaiRes.reasoning, 'verified command output')
    assert.deepEqual(oaiRes.filesModified, ['app.js'])
    assert.equal(oaiRes.fileDiffs.length, 1)
    assert.equal(oaiRes.toolTrace.length, 4)
    assert.match(fs.readFileSync(path.join(work, 'app.js'), 'utf8'), /hello supplier/)

    // Clear in-memory sessions to verify disk hydration on continue & status!
    clearMemorySessionsForTest()
    const hydratedStatus = getAgentSession(oaiRes.sessionId, { sessionsDir })
    assert.equal(hydratedStatus.sessionId, oaiRes.sessionId)
    assert.deepEqual(hydratedStatus.filesModified, ['app.js'])
    assert.equal(listAgentSessions({ sessionsDir }).length, 1)

    const contRes = await continueSupplierAgent({
      sessionId: oaiRes.sessionId,
      prompt: 'follow-up check please',
      providers,
      sessionsDir,
      healthStore,
      auditLog,
    })
    assert.equal(contRes.status, 'completed')
    assert.match(contRes.answer, /Continued OK/)
    assert.equal(getAgentSession(oaiRes.sessionId, { sessionsDir }).status, 'completed')

    // 2. OpenAI Responses: search_files -> edit_file -> Done
    const respRes = await runSupplierAgent({
      ref: 'resp::m-resp',
      task: 'Search and edit app.js',
      cwd: work,
      mode: 'workspace_write',
      includeReasoning: true,
      providers,
      sessionsDir,
      healthStore,
      auditLog,
    })
    assert.equal(respRes.status, 'completed')
    assert.equal(respRes.answer, 'Done Responses')
    assert.equal(respRes.reasoning, 'inspecting workspace')
    assert.match(fs.readFileSync(path.join(work, 'app.js'), 'utf8'), /hello responses/)

    // 3. Anthropic: read_file -> write_file -> Done
    const anthRes = await runSupplierAgent({
      ref: 'anth::m-anth',
      task: 'Read app.js and write note.txt',
      cwd: work,
      mode: 'workspace_write',
      includeReasoning: true,
      providers,
      sessionsDir,
      healthStore,
      auditLog,
    })
    assert.equal(anthRes.status, 'completed')
    assert.equal(anthRes.answer, 'Done Anthropic')
    assert.equal(anthRes.reasoning, 'claude inspecting')
    assert.equal(fs.readFileSync(path.join(work, 'note.txt'), 'utf8'), 'from anthropic')

    // 4. Gemini: read_file -> Done (test default slim includeReasoning: false)
    const gemRes = await runSupplierAgent({
      ref: 'gem::m-gem',
      task: 'Read app.js',
      cwd: work,
      mode: 'read_only',
      providers,
      sessionsDir,
      healthStore,
      auditLog,
    })
    assert.equal(gemRes.status, 'completed')
    assert.equal(gemRes.answer, 'Done Gemini')
    assert.equal('reasoning' in gemRes, false)
    assert.ok(gemRes.reasoningChars > 0)

    // 5. maxTurns cap
    const maxRes = await runSupplierAgent({
      ref: 'oai::loop-forever',
      task: 'Loop',
      cwd: work,
      maxTurns: 2,
      providers,
      sessionsDir,
      healthStore,
      auditLog,
    })
    assert.equal(maxRes.status, 'max_turns')
    assert.equal(maxRes.turns, 2)
    assert.equal(maxRes.toolTrace.length, 2)

    // 6. Rejects length-truncated tool calls and recovers from malformed JSON arguments
    await assert.rejects(
      runSupplierAgent({
        ref: 'oai::truncated-tool',
        task: 'Trigger truncated tool call',
        cwd: work,
        mode: 'workspace_write',
        providers,
        sessionsDir,
        healthStore,
        auditLog,
      }),
      /长度限制/,
    )

    const malformedRes = await runSupplierAgent({
      ref: 'oai::malformed-tool',
      task: 'Trigger malformed JSON tool arguments',
      cwd: work,
      providers,
      sessionsDir,
      healthStore,
      auditLog,
    })
    assert.equal(malformedRes.status, 'completed')
    assert.equal(malformedRes.answer, 'Recovered: YES')

    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('inherits orchestratorExecutorReasoning in createAgentSession unless explicit reasoning is given', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-exec-effort-'))
    const mixStore = path.join(tmp, 'mix.json')
    const sessDir = path.join(tmp, 'sessions')
    const prevStore = process.env.AGY_SUPPLIER_MIX_STORE
    const prevSessDir = process.env.AGY_SUPPLIER_SESSIONS_DIR
    process.env.AGY_SUPPLIER_MIX_STORE = mixStore
    process.env.AGY_SUPPLIER_SESSIONS_DIR = sessDir
    try {
      saveMixConfig({ orchestratorExecutor: 'oai::m-exec', orchestratorExecutorReasoning: 'xhigh' }, mixStore, { rulePath: path.join(tmp, 'AGENTS.md') })
      const providers = [
        { id: 'oai', name: 'OAI', protocol: 'openai', baseUrl: baseUrl, apiKey: 'k', models: ['m-exec', 'm-other'] },
      ]
      const sInherited = await createAgentSession({ ref: 'oai::m-exec', task: 'check', cwd: tmp, providers })
      assert.equal(sInherited.reasoning, 'xhigh')

      const sExplicit = await createAgentSession({ ref: 'oai::m-exec', task: 'check', cwd: tmp, reasoning: 'low', providers })
      assert.equal(sExplicit.reasoning, 'low')

      const sOther = await createAgentSession({ ref: 'oai::m-other', task: 'check', cwd: tmp, providers })
      assert.equal(sOther.reasoning, '')
    } finally {
      clearMemorySessionsForTest()
      if (prevStore === undefined) delete process.env.AGY_SUPPLIER_MIX_STORE
      else process.env.AGY_SUPPLIER_MIX_STORE = prevStore
      if (prevSessDir === undefined) delete process.env.AGY_SUPPLIER_SESSIONS_DIR
      else process.env.AGY_SUPPLIER_SESSIONS_DIR = prevSessDir
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('classifies recoverable stream drops vs fatal errors and auto-continues same session', async () => {
    assert.equal(isRecoverableStreamDrop('HTTP 502: Bad Gateway'), true)
    assert.equal(isRecoverableStreamDrop('socket hang up / ECONNRESET'), true)
    assert.equal(isRecoverableStreamDrop('finish_reason: length'), true)
    assert.equal(isRecoverableStreamDrop('upstream overloaded (503)'), true)
    assert.equal(isRecoverableStreamDrop('HTTP 401: invalid api key'), false)
    assert.equal(isRecoverableStreamDrop('HTTP 402: payment required'), false)
    assert.equal(isRecoverableStreamDrop('HTTP 403: forbidden'), false)
    assert.equal(isRecoverableStreamDrop('HTTP 404: model_not_found'), false)

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-stream-retry-'))
    const sessionsDir = path.join(tmp, 'sessions')
    const healthStore = path.join(tmp, 'health.json')
    const auditLog = path.join(tmp, 'audit.jsonl')
    const providers = [
      { id: 'oai', name: 'OAI', protocol: 'openai', baseUrl: `${baseUrl}/v1`, apiKey: 'sk-1', models: ['drop-502-then-ok', 'fatal-401', 'length-text-continue'] },
    ]
    try {
      const sWrite = await createAgentSession({ ref: 'oai::drop-502-then-ok', task: 'write', cwd: tmp, mode: 'workspace_write', providers })
      assert.ok(sWrite.system.includes('[ESCALATE_TO_MAIN]'))
      assert.ok(sWrite.system.includes('[ASK_MAIN]'))
      assert.ok(ESCALATION_PROTOCOL_SUFFIX.includes('250'))
      assert.ok(AUTO_CONTINUE_PROMPT.includes('分段补全'))

      const retryRes = await runSupplierAgent({
        ref: 'oai::drop-502-then-ok',
        task: 'retry after 502',
        cwd: tmp,
        providers,
        sessionsDir,
        healthStore,
        auditLog,
        retryBackoffsMs: [5, 10, 15],
      })
      assert.equal(retryRes.status, 'completed')
      assert.equal(retryRes.autoContinues, 1)
      assert.match(retryRes.answer, /Recovered after 502 on attempt 2/)

      const beforeFatalCalls = protocolTurns.get('/v1/chat/completions:fatal-401') || 0
      await assert.rejects(
        runSupplierAgent({
          ref: 'oai::fatal-401',
          task: 'do not retry 401',
          cwd: tmp,
          providers,
          sessionsDir,
          healthStore,
          auditLog,
          retryBackoffsMs: [5, 10, 15],
        }),
        /401/,
      )
      assert.equal((protocolTurns.get('/v1/chat/completions:fatal-401') || 0) - beforeFatalCalls, 1)

      const contRes = await runSupplierAgent({
        ref: 'oai::length-text-continue',
        task: 'long text output',
        cwd: tmp,
        providers,
        sessionsDir,
        healthStore,
        auditLog,
        retryBackoffsMs: [5, 10, 15],
      })
      assert.equal(contRes.status, 'completed')
      assert.equal(contRes.autoContinues, 1)
      assert.equal(contRes.answer, 'Part 1...Part 2 complete; sawContinue=true')
    } finally {
      clearMemorySessionsForTest()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('audits workspace Git HEAD changes, read-only tamper, and worktree command file changes', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-snap-audit-'))
    const repo = path.join(tmp, 'repo')
    const wtDir = path.join(tmp, 'wts')
    const sessionsDir = path.join(tmp, 'sessions')
    const healthStore = path.join(tmp, 'health.json')
    const auditLog = path.join(tmp, 'audit.jsonl')
    fs.mkdirSync(repo, { recursive: true })
    fs.writeFileSync(path.join(repo, 'base.txt'), 'hello\n', 'utf8')
    await runGit(['-C', repo, 'init'])
    await runGit(['-C', repo, 'config', 'user.email', 'test@example.com'])
    await runGit(['-C', repo, 'config', 'user.name', 'Test'])
    await runGit(['-C', repo, 'add', '.'])
    await runGit(['-C', repo, 'commit', '-m', 'init'])

    const providers = [
      { id: 'oai', name: 'OAI', protocol: 'openai', baseUrl: `${baseUrl}/v1`, apiKey: 'sk-1', models: ['wt-cmd-create', 'git-commit-sneak'] },
    ]
    try {
      // 1. Direct snapshot diff detects read-only file tamper
      const before = await captureWorkspaceSnapshot(repo, { includeFiles: true })
      fs.writeFileSync(path.join(repo, 'untracked_tamper.txt'), 'oops\n', 'utf8')
      const after = await captureWorkspaceSnapshot(repo, { includeFiles: true })
      const diff = diffWorkspaceSnapshots(before, after)
      assert.equal(diff.snapshotFailed, false)
      assert.equal(diff.headChanged, false)
      assert.ok(diff.changedFiles.includes('untracked_tamper.txt'))
      fs.rmSync(path.join(repo, 'untracked_tamper.txt'))

      // 2. Isolated worktree command-created file is backfilled into filesModified
      const wtRes = await runSupplierAgent({
        ref: 'oai::wt-cmd-create',
        task: 'create file with command inside worktree',
        cwd: repo,
        mode: 'workspace_write',
        allowCommands: true,
        isolateWorktree: true,
        worktreesDir: wtDir,
        providers,
        sessionsDir,
        healthStore,
        auditLog,
      })
      assert.equal(wtRes.status, 'completed')
      assert.ok(wtRes.filesModified.includes('from_cmd.txt'))
      assert.equal(wtRes.guardrailWarnings, undefined)

      // 3. Unauthorized git commit inside isolated worktree triggers HEAD guardrail warning
      const commitRes = await runSupplierAgent({
        ref: 'oai::git-commit-sneak',
        task: 'commit inside worktree',
        cwd: repo,
        mode: 'workspace_write',
        allowCommands: true,
        isolateWorktree: true,
        worktreesDir: wtDir,
        providers,
        sessionsDir,
        healthStore,
        auditLog,
      })
      assert.equal(commitRes.status, 'completed')
      assert.ok(Array.isArray(commitRes.guardrailWarnings))
      assert.ok(commitRes.guardrailWarnings.some(w => w.includes('Git HEAD 发生变动')))
      const persisted = getAgentSession(commitRes.sessionId, { sessionsDir })
      assert.ok(persisted.guardrailWarnings.some(w => w.includes('Git HEAD 发生变动')))

      // 4. getAgentSession({ includeConversation: true }) returns normalized conversation
      const withConv = getAgentSession(commitRes.sessionId, { sessionsDir, includeConversation: true })
      assert.ok(Array.isArray(withConv.conversation))
      assert.ok(withConv.conversation.some(m => m.role === 'user' && m.text.includes('commit inside worktree')))
      assert.ok(withConv.conversation.some(m => m.role === 'assistant' && m.toolCalls?.length))
      assert.ok(withConv.conversation.some(m => m.role === 'tool'))
    } finally {
      clearMemorySessionsForTest()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('excludes mid-session __pycache__/*.pyc cleanup from filesModified and fileDiffs while keeping explicit file ops', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-netdiff-'))
    try {
      const exec = createToolExecutor({ cwd: tmp, mode: 'workspace_write', allowCommands: true })
      await exec.execute('run_command', { command: 'node -e "require(\'node:fs\').mkdirSync(\'src/__pycache__\', {recursive:true}); require(\'node:fs\').writeFileSync(\'src/__pycache__/a.pyc\', \'bin\')"' })
      await exec.execute('delete_file', { path: 'src/__pycache__/a.pyc' })
      await exec.execute('write_file', { path: 'real.txt', content: 'kept\n' })

      assert.deepEqual(exec.getModifiedFiles(), ['real.txt'])
      assert.deepEqual(exec.getFileDiffs().map(d => d.path), ['real.txt'])

      const convGemini = extractConversation('gemini', [
        { role: 'user', parts: [{ text: 'go' }] },
        { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { path: 'a.js' } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { ok: true, output: 'ok' } } }] },
      ])
      assert.equal(convGemini.length, 3)
      assert.equal(convGemini[1].toolCalls[0].name, 'read_file')
      assert.equal(convGemini[2].role, 'tool')

      // OpenAI extractConversation attaches per-turn reasoning & pairs tool_call_id -> tool name
      const convOpenAi = extractConversation('openai', [
        { role: 'user', content: 'inspect file' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: 'console.log(1)' },
        { role: 'assistant', content: 'All good.' },
      ], { turnReasonings: ['Need to read a.js first', 'Looks clean'] })
      assert.equal(convOpenAi[1].reasoning, 'Need to read a.js first')
      assert.equal(convOpenAi[2].name, 'read_file')
      assert.equal(convOpenAi[3].reasoning, 'Looks clean')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('auto-falls back on turn-1 HTTP 404 model_not_found and supports cross-process cancel flag', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fb404-'))
    const sessionsDir = path.join(tmp, 'sessions')
    const healthStore = path.join(tmp, 'health.json')
    let srv
    try {
      let slowHoldResolve = null
      srv = http.createServer((req, res) => {
        let body = ''
        req.on('data', c => { body += c })
        req.on('end', async () => {
          const parsed = JSON.parse(body || '{}')
          if (parsed.model === 'dead-model') {
            res.writeHead(404, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: { message: 'model is switched off', type: 'not_found_error' } }))
            return
          }
          if (parsed.model === 'healthy-backup') {
            res.writeHead(200, { 'content-type': 'text/event-stream' })
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'fallback thought' } }] })}\n\n`)
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Fallback succeeded!' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1200, completion_tokens: 180, prompt_tokens_details: { cached_tokens: 900 } } })}\n\n`)
            res.write('data: [DONE]\n\n')
            res.end()
            return
          }
          if (parsed.model === 'cancel-slow') {
            res.writeHead(200, { 'content-type': 'text/event-stream' })
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'streaming thought...' } }] })}\n\n`)
            await new Promise(resolve => {
              slowHoldResolve = resolve
              res.on('close', resolve)
            })
            try { res.end() } catch {}
            return
          }
          res.writeHead(404)
          res.end()
        })
      })
      await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
      const baseUrl = `http://127.0.0.1:${srv.address().port}/v1`
      const providers = [{ id: 'p1', name: 'Mock', protocol: 'openai', baseUrl, apiKey: 'k', models: ['dead-model', 'healthy-backup', 'cancel-slow'] }]

      // 1. Runtime turn-1 404 fallback without prior cooldown
      const fbRes = await runSupplierAgent({
        ref: 'p1::dead-model',
        task: 'check runtime 404 fallback',
        cwd: '',
        conversationId: 'conv-scope-1',
        autoFallback: true,
        providers,
        sessionsDir,
        healthStore,
      })
      assert.equal(fbRes.status, 'completed')
      assert.equal(fbRes.ref, 'p1::healthy-backup')
      assert.equal(fbRes.fallbackFrom, 'p1::dead-model')
      assert.equal(fbRes.answer, 'Fallback succeeded!')
      assert.ok(fbRes.metrics && fbRes.metrics.outputTokens === 180 && fbRes.metrics.cacheHitPct === 75)
      assert.ok(fbRes.metrics.tokPerSec > 0 && fbRes.metrics.contextTokens === 1380)
      const det = getAgentSession(fbRes.sessionId, { sessionsDir, includeConversation: true })
      assert.equal(det.parentConversationId, 'conv-scope-1')
      assert.equal(det.metrics.cacheHitPct, 75)
      assert.equal(det.conversation[1].reasoning, 'fallback thought')

      // 2. Cross-process .cancel flag aborts a running worker cleanly
      const runPromise = runSupplierAgent({
        ref: 'p1::cancel-slow',
        task: 'wait until cancelled by flag',
        sessionId: 'sa_canceltest',
        cwd: '',
        autoFallback: false,
        providers,
        sessionsDir,
        healthStore,
      })
      await new Promise(resolve => setTimeout(resolve, 450))
      const liveSnap = getAgentSession('sa_canceltest', { sessionsDir, includeConversation: true })
      assert.equal(liveSnap.status, 'running')
      assert.ok(liveSnap.live && liveSnap.live.thinking.includes('streaming thought'))
      fs.writeFileSync(path.join(sessionsDir, 'sa_canceltest.cancel'), String(Date.now()), 'utf8')
      const cancelOut = await runPromise
      assert.equal(cancelOut.status, 'cancelled')
      slowHoldResolve?.()
    } finally {
      clearMemorySessionsForTest()
      if (srv) await new Promise(resolve => srv.close(resolve))
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('surfaces fetch error cause, reconciles zombie running sessions, merges live asks, and clears finished records safely', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-zombie-'))
    const sessionsDir = path.join(tmp, 'sessions')
    const liveAsksDir = path.join(tmp, 'live-asks')
    fs.mkdirSync(sessionsDir, { recursive: true })
    try {
      const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8317 sk-secret-999'), { code: 'ECONNREFUSED', address: '127.0.0.1', port: 8317 })
      const err = new Error('fetch failed', { cause })
      const msg = formatFetchError(err, [{ apiKey: 'sk-secret-999' }])
      assert.match(msg, /ECONNREFUSED/)
      assert.match(msg, /127\.0\.0\.1:8317/)
      assert.equal(msg.includes('sk-secret-999'), false)

      fs.writeFileSync(path.join(sessionsDir, 'sa_deadpid.json'), JSON.stringify({
        id: 'sa_deadpid',
        ref: 'p1::m1',
        role: 'Dead Worker',
        parentConversationId: 'conv-z1',
        status: 'running',
        ownerPid: 99999999,
        updatedAt: Date.now(),
      }))
      fs.writeFileSync(path.join(sessionsDir, 'sa_alive.json'), JSON.stringify({
        id: 'sa_alive',
        ref: 'p1::m1',
        role: 'Alive Worker',
        parentConversationId: 'conv-z1',
        status: 'running',
        ownerPid: process.pid,
        updatedAt: Date.now(),
      }))

      saveLiveAskRecord({
        id: 'ask_12345678',
        kind: 'parallel',
        role: '并发盲评',
        ref: 'p1::m2',
        parentConversationId: 'conv-z1',
        prompt: 'review this',
        status: 'completed',
        answer: 'looks solid',
        updatedAt: Date.now(),
      }, liveAsksDir)

      const onlyAgents = listAgentSessions({ sessionsDir })
      assert.equal(onlyAgents.some(s => s.sessionId === 'ask_12345678'), false)
      assert.equal(onlyAgents.find(s => s.sessionId === 'sa_deadpid').status, 'interrupted')
      assert.equal(onlyAgents.find(s => s.sessionId === 'sa_alive').status, 'running')

      const combined = listAllWorkerSessions({ sessionsDir, liveAsksDir })
      assert.equal(combined.length, 3)
      const askDet = getAnyWorkerSession('ask_12345678', { sessionsDir, liveAsksDir })
      assert.equal(askDet.kind, 'parallel')
      assert.equal(askDet.conversation[1].text, 'looks solid')

      const cleared = clearFinishedAgentSessions({ conversationId: 'conv-z1', sessionsDir, liveAsksDir })
      assert.equal(cleared.removed, 2)
      const remaining = listAllWorkerSessions({ sessionsDir, liveAsksDir })
      assert.deepEqual(remaining.map(s => s.sessionId), ['sa_alive'])
    } finally {
      clearMemorySessionsForTest()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('locks running worker order by createdAt ascending (tie-break sessionId) while sorting finished workers by updatedAt descending', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sup-sort-'))
    const sessionsDir = path.join(tmp, 'sessions')
    const liveAsksDir = path.join(tmp, 'live-asks')
    fs.mkdirSync(sessionsDir, { recursive: true })
    fs.mkdirSync(liveAsksDir, { recursive: true })
    try {
      const base = Date.now() - 60_000
      // Three running workers whose updatedAt flips inversely to createdAt
      fs.writeFileSync(path.join(sessionsDir, 'sa_run_1.json'), JSON.stringify({
        id: 'sa_run_1', ref: 'p1::m1', role: 'W1', status: 'running', ownerPid: process.pid,
        createdAt: base + 1000, updatedAt: base + 5000,
      }))
      fs.writeFileSync(path.join(sessionsDir, 'sa_run_2b.json'), JSON.stringify({
        id: 'sa_run_2b', ref: 'p1::m1', role: 'W2B', status: 'running', ownerPid: process.pid,
        createdAt: base + 2000, updatedAt: base + 99_000,
      }))
      fs.writeFileSync(path.join(sessionsDir, 'sa_run_2a.json'), JSON.stringify({
        id: 'sa_run_2a', ref: 'p1::m1', role: 'W2A', status: 'running', ownerPid: process.pid,
        createdAt: base + 2000, updatedAt: base + 10_000,
      }))
      // Finished workers below running, sorted by updatedAt desc
      fs.writeFileSync(path.join(sessionsDir, 'sa_done_old.json'), JSON.stringify({
        id: 'sa_done_old', ref: 'p1::m1', role: 'DoneOld', status: 'completed',
        createdAt: base + 500, updatedAt: base + 30_000,
      }))
      fs.writeFileSync(path.join(sessionsDir, 'sa_done_new.json'), JSON.stringify({
        id: 'sa_done_new', ref: 'p1::m1', role: 'DoneNew', status: 'completed',
        createdAt: base + 300, updatedAt: base + 80_000,
      }))
      // Live ask running worker dispatched between sa_run_1 and sa_run_2a
      saveLiveAskRecord({
        id: 'ask_run_mid', kind: 'parallel', role: 'AskMid', ref: 'p1::m2',
        status: 'running', createdAt: base + 1500, updatedAt: base + 120_000,
      }, liveAsksDir)

      const onlyAgents = listAgentSessions({ sessionsDir })
      assert.deepEqual(
        onlyAgents.map(s => s.sessionId),
        ['sa_run_1', 'sa_run_2a', 'sa_run_2b', 'sa_done_new', 'sa_done_old'],
      )

      const combined = listAllWorkerSessions({ sessionsDir, liveAsksDir })
      assert.deepEqual(
        combined.map(s => s.sessionId),
        ['sa_run_1', 'ask_run_mid', 'sa_run_2a', 'sa_run_2b', 'sa_done_new', 'sa_done_old'],
      )
    } finally {
      clearMemorySessionsForTest()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('handles cross-process cancel/wait/stale-cache refresh, merges consecutive user turns safely, and windows huge drawer conversations', async () => {
    clearMemorySessionsForTest()
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-xproc-'))
    const sessionsDir = path.join(tmp, 'sessions')
    fs.mkdirSync(sessionsDir, { recursive: true })
    try {
      // 1. Consecutive user message merging across protocols without touching tool_result / functionResponse
      const oai = [{ role: 'user', content: 'first task' }]
      appendUserMessageToProtocol('openai', oai, 'follow up')
      assert.equal(oai.length, 1)
      assert.match(oai[0].content, /first task[\s\S]*follow up/)

      const anthTool = [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] }]
      appendUserMessageToProtocol('anthropic', anthTool, 'next')
      assert.equal(anthTool.length, 2, 'must not merge text into Anthropic tool_result array')

      const gemUser = [{ role: 'user', parts: [{ text: 'gem1' }] }]
      appendUserMessageToProtocol('gemini', gemUser, 'gem2')
      assert.equal(gemUser.length, 1)
      assert.equal(gemUser[0].parts.length, 2)

      const gemTool = [{ role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { ok: true } } }] }]
      appendUserMessageToProtocol('gemini', gemTool, 'gem-next')
      assert.equal(gemTool.length, 2, 'must not merge text into Gemini functionResponse')

      // 2. extractConversation maxItems windowing keeps initial prompt + folded banner + tail
      const longMsgs = []
      for (let i = 0; i < 20; i++) {
        longMsgs.push({ role: 'user', content: `u${i}` })
        longMsgs.push({ role: 'assistant', content: `a${i}` })
      }
      const windowed = extractConversation('openai', longMsgs, { maxItems: 8 })
      assert.equal(windowed.length, 8)
      assert.equal(windowed[0].text, 'u0')
      assert.match(windowed[1].text, /已折叠早期 33 条中间记录/)
      assert.equal(windowed[windowed.length - 1].text, 'a19')

      // 3. Cross-process cancelSupplierAgent waits until owning process consumes .cancel and writes cancelled
      const now = Date.now()
      const cancelFile = path.join(sessionsDir, 'sa_xproc_cancel.json')
      const flagFile = path.join(sessionsDir, 'sa_xproc_cancel.cancel')
      fs.writeFileSync(cancelFile, JSON.stringify({
        id: 'sa_xproc_cancel', ref: 'p1::m1', protocol: 'openai', role: 'XCancel',
        status: 'running', ownerPid: process.pid, currentTurn: 3, maxTurns: -1,
        protocolMessages: [{ role: 'user', content: 'work' }], toolTrace: [],
        createdAt: now - 5000, updatedAt: now,
      }))
      const simOwner = setInterval(() => {
        if (fs.existsSync(flagFile)) {
          clearInterval(simOwner)
          try { fs.unlinkSync(flagFile) } catch {}
          const cur = JSON.parse(fs.readFileSync(cancelFile, 'utf8'))
          cur.status = 'cancelled'
          cur.updatedAt = Date.now() + 20
          fs.writeFileSync(cancelFile, JSON.stringify(cur))
        }
      }, 60)
      const cancelRes = await cancelSupplierAgent('sa_xproc_cancel', { sessionsDir, waitForCrossProcessMs: 1500 })
      clearInterval(simOwner)
      assert.equal(cancelRes.status, 'cancelled')

      // 4. Cross-process waitSupplierAgents polls disk instead of returning immediately in 0ms
      const waitFile = path.join(sessionsDir, 'sa_xproc_wait.json')
      fs.writeFileSync(waitFile, JSON.stringify({
        id: 'sa_xproc_wait', ref: 'p1::m1', protocol: 'openai', role: 'XWait',
        status: 'running', ownerPid: process.pid, currentTurn: 2, maxTurns: -1,
        protocolMessages: [{ role: 'user', content: 'wait work' }], toolTrace: [],
        lastAnswer: '', createdAt: now - 3000, updatedAt: now,
      }))
      setTimeout(() => {
        const cur = JSON.parse(fs.readFileSync(waitFile, 'utf8'))
        cur.status = 'completed'
        cur.lastAnswer = 'Cross-process finished cleanly'
        cur.updatedAt = Date.now() + 50
        fs.writeFileSync(waitFile, JSON.stringify(cur))
      }, 160)
      const t0 = Date.now()
      const waitRes = await waitSupplierAgents({
        sessionIds: ['sa_xproc_wait'],
        waitAll: true,
        timeoutMs: 2000,
        sessionsDir,
        crossProcessPollMs: 60,
      })
      assert.ok(Date.now() - t0 >= 120, 'waitSupplierAgents must wait for cross-process running session instead of 0ms spin')
      assert.equal(waitRes.completedAll, true)
      assert.equal(waitRes.results[0].status, 'completed')
      assert.equal(waitRes.results[0].answer, 'Cross-process finished cleanly')

      // 5. Stale in-memory session cache refreshes automatically when another process updates disk file
      const providers = [{ id: 'p1', name: 'Mock', protocol: 'openai', baseUrl, apiKey: 'k', models: ['m1'] }]
      const sess = await createAgentSession({
        ref: 'p1::m1', task: 'initial', cwd: '', sessionId: 'sa_stale_mem',
        providers, sessionsDir,
      })
      sess.status = 'completed'
      sess.lastAnswer = 'old answer'
      sess.updatedAt = now - 10_000
      const staleFile = path.join(sessionsDir, 'sa_stale_mem.json')
      const newerTs = Date.now() + 2000
      fs.writeFileSync(staleFile, JSON.stringify({
        id: 'sa_stale_mem', ref: 'p1::m1', protocol: 'openai', role: '',
        status: 'completed', currentTurn: 7, maxTurns: -1,
        protocolMessages: [{ role: 'user', content: 'initial' }, { role: 'assistant', content: 'newer disk answer' }],
        toolTrace: [], lastAnswer: 'newer disk answer', createdAt: now - 20_000, updatedAt: newerTs,
      }))
      fs.utimesSync(staleFile, newerTs / 1000, newerTs / 1000)
      const refreshed = getAgentSession('sa_stale_mem', { sessionsDir })
      assert.equal(refreshed.lastAnswer, 'newer disk answer')
      assert.equal(refreshed.currentTurn, 7)

      // 6. Cross-process running session blocks concurrent continue & merge
      const xRunFile = path.join(sessionsDir, 'sa_xproc_guard.json')
      fs.writeFileSync(xRunFile, JSON.stringify({
        id: 'sa_xproc_guard', ref: 'p1::m1', protocol: 'openai', role: 'XGuard',
        status: 'running', ownerPid: process.pid, currentTurn: 4, maxTurns: -1,
        protocolMessages: [{ role: 'user', content: 'busy' }], toolTrace: [],
        worktree: { repoRoot: tmp, worktreePath: tmp, status: 'active' },
        createdAt: now - 2000, updatedAt: Date.now(),
      }))
      await assert.rejects(
        () => continueSupplierAgent({ sessionId: 'sa_xproc_guard', prompt: 'dup', providers, sessionsDir }),
        /仍在运行中/,
      )
      await assert.rejects(
        () => mergeSupplierAgentWorktree('sa_xproc_guard', { dryRun: true, sessionsDir }),
        /仍在运行中/,
      )
    } finally {
      clearMemorySessionsForTest()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})

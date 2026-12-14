import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { hostMixStorePath, loadHostMixConfig, saveHostMixConfig } from '../mix_settings.mjs'
import {
  isRemoteSidecarEnv,
  parseSshRemoteUri,
  parseSshWindowTitle,
  pushConfigToRemoteHost,
  resolveSshRemoteContext,
  validateSshHost,
} from '../ssh_sync.mjs'

describe('ssh_sync.mjs and per-host mix-settings storage (Issue #15)', () => {
  it('validates SSH host names and rejects flag/shell injection attempts', () => {
    assert.equal(validateSshHost('ubuntu-dev'), 'ubuntu-dev')
    assert.equal(validateSshHost('alice@10.0.0.12'), 'alice@10.0.0.12')
    assert.throws(() => validateSshHost(''), /不能为空/)
    assert.throws(() => validateSshHost('-oProxyCommand=calc'), /无效/)
    assert.throws(() => validateSshHost('host;rm -rf /'), /无效/)
    assert.throws(() => validateSshHost('../etc'), /无效/)
    assert.throws(() => validateSshHost('a@b@c'), /无效/)
  })

  it('parses vscode-remote SSH URIs, ssh:// URIs, window titles, and sidecar env', () => {
    assert.deepEqual(
      parseSshRemoteUri('vscode-remote://ssh-remote+ubuntu-dev/home/dev/app'),
      { host: 'ubuntu-dev', remotePath: '/home/dev/app' },
    )
    assert.deepEqual(
      parseSshRemoteUri('ssh://alice%40box-1:22/srv/repo'),
      { host: 'alice@box-1', remotePath: '/srv/repo' },
    )
    assert.equal(parseSshRemoteUri('file:///C:/local/repo'), null)
    assert.equal(parseSshWindowTitle('my-app (SSH: ubuntu-24) - Antigravity'), 'ubuntu-24')
    assert.equal(parseSshWindowTitle('my-app [SSH: dev@prod-1]'), 'dev@prod-1')
    assert.equal(parseSshWindowTitle('local-app - Antigravity'), '')
    assert.equal(isRemoteSidecarEnv({ SSH_CONNECTION: '1.2.3.4 1234 5.6.7.8 22' }, []), true)
    assert.equal(isRemoteSidecarEnv({}, ['node', 'main.mjs', '--agy-backend=ssh']), true)
    assert.equal(isRemoteSidecarEnv({}, ['node', 'main.mjs']), false)

    const ctx = resolveSshRemoteContext({
      title: 'repo (SSH: fallback-host)',
      workspaceUris: ['vscode-remote://ssh-remote+ubuntu-dev/home/dev/repo'],
      env: {},
      argv: [],
    })
    assert.equal(ctx.isRemoteWindow, true)
    assert.equal(ctx.remoteHost, 'ubuntu-dev')
    assert.equal(ctx.remotePath, '/home/dev/repo')
    assert.equal(ctx.sidecarRole, 'local')
  })

  it('persists mix-settings.json per SSH host without corrupting invalid host paths', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ssh-host-'))
    const baseStore = path.join(tmp, 'mix-settings.json')
    try {
      assert.equal(hostMixStorePath('../escape', baseStore), '')
      const storePath = hostMixStorePath('ubuntu-dev', baseStore)
      assert.equal(storePath, path.join(tmp, 'hosts', 'ubuntu-dev', 'mix-settings.json'))

      saveHostMixConfig('ubuntu-dev', { blindReviewMix: true, swarmMix: true, orchestratorExecutor: 'p1::m1' }, baseStore)
      const loaded = loadHostMixConfig('ubuntu-dev', baseStore)
      assert.equal(loaded.blindReviewMix, true)
      assert.equal(loaded.swarmMix, true)
      assert.equal(loaded.orchestratorExecutor, 'p1::m1')
      assert.equal(loadHostMixConfig('other-host', baseStore), null)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('pushes mix-settings, providers config, and executor rule over ssh stdin safely', async () => {
    const calls = []
    const makeFakeSpawn = ({ exitCode = 0, stdoutText = 'SYNC_OK\n', stderrText = '' } = {}) => (cmd, args, opts) => {
      const child = new EventEmitter()
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      let stdinBuf = ''
      child.stdin = {
        end(data) {
          stdinBuf += String(data || '')
          calls.push({ cmd, args, opts, stdinBuf })
          setImmediate(() => {
            if (stdoutText) child.stdout.emit('data', stdoutText)
            if (stderrText) child.stderr.emit('data', stderrText)
            child.emit('close', exitCode)
          })
        },
      }
      child.kill = () => {}
      return child
    }

    const okRes = await pushConfigToRemoteHost({
      host: 'ubuntu-dev',
      mixConfig: { blindReviewMix: true, swarmMix: false, orchestratorExecutor: 'wb::glm-5.3' },
      providers: [
        { id: 'wb', name: 'WorkBuddy', protocol: 'openai', baseUrl: 'https://api.example/v1', apiKey: 'sk-test', models: ['glm-5.3', 'qwen'] },
      ],
      includeProviders: true,
      locale: 'zh-CN',
      spawnImpl: makeFakeSpawn(),
    })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.host, 'ubuntu-dev')
    assert.equal(okRes.syncedProviders, 1)
    assert.equal(okRes.syncedModels, 2)
    assert.equal(calls[0].cmd, 'ssh')
    assert.ok(calls[0].args.includes('--'))
    assert.equal(calls[0].args[calls[0].args.indexOf('--') + 1], 'ubuntu-dev')
    const kv = Object.fromEntries(calls[0].stdinBuf.trim().split('\n').map(l => {
      const sp = l.indexOf(' ')
      return [l.slice(0, sp), l.slice(sp + 1)]
    }))
    const decodedMix = JSON.parse(Buffer.from(kv.MIX, 'base64').toString('utf8'))
    const decodedCfg = JSON.parse(Buffer.from(kv.CFG, 'base64').toString('utf8'))
    const decodedRule = Buffer.from(kv.RULE, 'base64').toString('utf8')
    assert.equal(decodedMix.blindReviewMix, true)
    assert.equal(decodedCfg.providers[0].models.length, 2)
    assert.match(decodedRule, /wb::glm-5\.3/)

    const failRes = await pushConfigToRemoteHost({
      host: 'ubuntu-dev',
      mixConfig: { blindReviewMix: false },
      includeProviders: false,
      spawnImpl: makeFakeSpawn({ exitCode: 255, stdoutText: '', stderrText: 'Permission denied (publickey)' }),
    })
    assert.equal(failRes.ok, false)
    assert.match(failRes.error, /Permission denied/)

    // Real POSIX sh end-to-end verification (when sh is available on this host)
    const shCandidates = process.platform === 'win32'
      ? ['C:\\Program Files\\Git\\bin\\sh.exe', 'C:\\Program Files\\Git\\usr\\bin\\sh.exe']
      : ['/bin/sh']
    const shBin = shCandidates.find(p => fs.existsSync(p))
    if (shBin) {
      const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ssh-sh-'))
      fs.mkdirSync(path.join(tmpHome, '.gemini', 'config', 'plugins', 'agy-supplier-models'), { recursive: true })
      try {
        const realSpawn = (_cmd, args, opts) => {
          const remoteCmd = args[args.length - 1]
          return spawn(shBin, ['-c', remoteCmd], {
            ...opts,
            env: { ...process.env, HOME: tmpHome.replace(/\\/g, '/') },
          })
        }
        const realRes = await pushConfigToRemoteHost({
          host: 'ubuntu-dev',
          mixConfig: { blindReviewMix: true, orchestratorExecutor: 'wb::glm-5.3' },
          providers: [{ id: 'wb', name: 'WB', protocol: 'openai', baseUrl: 'https://api.example/v1', apiKey: 'k', models: ['glm-5.3'] }],
          includeProviders: true,
          spawnImpl: realSpawn,
        })
        assert.equal(realRes.ok, true)
        const writtenMix = JSON.parse(fs.readFileSync(path.join(tmpHome, '.gemini/antigravity/plugin_data/agy-supplier-models/mix-settings.json'), 'utf8'))
        const writtenCfg = JSON.parse(fs.readFileSync(path.join(tmpHome, '.gemini/antigravity/plugin_data/agy-supplier-models/config.json'), 'utf8'))
        const writtenRule = fs.readFileSync(path.join(tmpHome, '.gemini/config/plugins/agy-supplier-models/rules/AGENTS.md'), 'utf8')
        assert.equal(writtenMix.blindReviewMix, true)
        assert.equal(writtenCfg.providers[0].id, 'wb')
        assert.match(writtenRule, /wb::glm-5\.3/)

        // Pushing with empty orchestratorExecutor removes remote AGENTS.md cleanly
        const clearRes = await pushConfigToRemoteHost({
          host: 'ubuntu-dev',
          mixConfig: { blindReviewMix: false, orchestratorExecutor: '' },
          includeProviders: false,
          spawnImpl: realSpawn,
        })
        assert.equal(clearRes.ok, true)
        assert.equal(fs.existsSync(path.join(tmpHome, '.gemini/config/plugins/agy-supplier-models/rules/AGENTS.md')), false)
      } finally {
        fs.rmSync(tmpHome, { recursive: true, force: true })
      }
    }
  })
})

import { spawn } from 'node:child_process'
import { buildExecutorRuleMarkdown } from './mix_settings.mjs'

const SSH_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/

export function validateSshHost(host) {
  const clean = String(host || '').trim()
  if (!clean) throw new Error('SSH 主机标识不能为空')
  if (clean.startsWith('-') || clean.includes('..') || !SSH_HOST_RE.test(clean)) {
    throw new Error(`无效的 SSH 主机标识：${clean.slice(0, 48)}`)
  }
  const atParts = clean.split('@')
  if (atParts.length > 2 || atParts.some(p => !p || p.startsWith('-'))) {
    throw new Error(`无效的 SSH 主机标识：${clean.slice(0, 48)}`)
  }
  return clean
}

export function tryValidateSshHost(host) {
  try { return validateSshHost(host) } catch { return '' }
}

export function parseSshRemoteUri(rawUri) {
  const raw = String(rawUri || '').trim()
  if (!raw) return null
  const vscodeMatch = raw.match(/^vscode-remote:\/\/ssh-remote\+([^/?#]+)(\/[^?#]*)?/i)
  if (vscodeMatch) {
    let decodedHost = vscodeMatch[1]
    try { decodedHost = decodeURIComponent(decodedHost) } catch {}
    const host = tryValidateSshHost(decodedHost)
    if (!host) return null
    let remotePath = vscodeMatch[2] || ''
    try { remotePath = decodeURIComponent(remotePath) } catch {}
    return { host, remotePath }
  }
  const sshMatch = raw.match(/^ssh:\/\/([^/?#:]+)(?::\d+)?(\/[^?#]*)?/i)
  if (sshMatch) {
    let decodedHost = sshMatch[1]
    try { decodedHost = decodeURIComponent(decodedHost) } catch {}
    const host = tryValidateSshHost(decodedHost)
    if (!host) return null
    let remotePath = sshMatch[2] || ''
    try { remotePath = decodeURIComponent(remotePath) } catch {}
    return { host, remotePath }
  }
  return null
}

export function parseSshWindowTitle(title) {
  const raw = String(title || '').trim()
  if (!raw) return ''
  const match = raw.match(/(?:\(|\[)\s*SSH:\s*([^\])]+?)\s*(?:\)|\])/i)
  return match ? tryValidateSshHost(match[1]) : ''
}

export function isRemoteSidecarEnv(env = process.env, argv = process.argv) {
  if (env?.SSH_CONNECTION || env?.SSH_CLIENT || env?.SSH_TTY) return true
  if (String(env?.AGY_BACKEND || '').toLowerCase() === 'ssh') return true
  return Array.isArray(argv) && argv.some(arg => /--agy-backend=ssh/i.test(String(arg || '')))
}

export function resolveSshRemoteContext({
  title = '',
  workspaceUris = [],
  explicitHost = '',
  explicitPath = '',
  env = process.env,
  argv = process.argv,
} = {}) {
  const sidecarRole = isRemoteSidecarEnv(env, argv) ? 'remote' : 'local'
  let remoteHost = tryValidateSshHost(explicitHost)
  let remotePath = String(explicitPath || '').trim()

  const uris = Array.isArray(workspaceUris) ? workspaceUris : [workspaceUris]
  for (const uri of uris) {
    const parsed = parseSshRemoteUri(uri)
    if (parsed) {
      if (!remoteHost) remoteHost = parsed.host
      if (!remotePath && parsed.remotePath) remotePath = parsed.remotePath
      break
    }
  }
  if (!remoteHost && title) {
    remoteHost = parseSshWindowTitle(title)
  }
  return {
    isRemoteWindow: Boolean(remoteHost),
    remoteHost,
    remotePath,
    sidecarRole,
  }
}

const REMOTE_SYNC_SH = [
  'set -eu',
  'DIR="$HOME/.gemini/antigravity/plugin_data/agy-supplier-models"',
  'mkdir -p "$DIR"',
  'write_b64() {',
  '  target="$1"; b64="$2"; mode="$3"',
  '  tmp="${target}.$$.tmp"',
  '  if command -v base64 >/dev/null 2>&1; then',
  '    printf "%s" "$b64" | base64 -d > "$tmp" 2>/dev/null || printf "%s" "$b64" | base64 -D > "$tmp"',
  '  else',
  '    node -e "const fs=require(\'fs\');fs.writeFileSync(process.argv[1],Buffer.from(process.argv[2],\'base64\'))" "$tmp" "$b64"',
  '  fi',
  '  chmod "$mode" "$tmp" 2>/dev/null || true',
  '  mv -f "$tmp" "$target"',
  '}',
  'while IFS="=" read -r key val; do',
  '  case "$key" in',
  '    MIX) write_b64 "$DIR/mix-settings.json" "$val" 600 ;;',
  '    CFG) write_b64 "$DIR/config.json" "$val" 600 ;;',
  '    RULE)',
  '      PDIR="$HOME/.gemini/config/plugins/agy-supplier-models"',
  '      if [ -d "$PDIR" ]; then',
  '        if [ -n "$val" ]; then',
  '          mkdir -p "$PDIR/rules"',
  '          write_b64 "$PDIR/rules/AGENTS.md" "$val" 644',
  '        else',
  '          rm -f "$PDIR/rules/AGENTS.md"',
  '        fi',
  '      fi',
  '      ;;',
  '  esac',
  'done',
  'echo "SYNC_OK"',
].join('\n')

export async function pushConfigToRemoteHost({
  host,
  mixConfig = {},
  providers = [],
  includeProviders = true,
  locale = '',
  spawnImpl = spawn,
  timeoutMs = 15000,
} = {}) {
  const validHost = validateSshHost(host)
  const mixPayload = JSON.stringify(mixConfig || {}, null, 2) + '\n'
  const lines = [`MIX=${Buffer.from(mixPayload, 'utf8').toString('base64')}`]

  let syncedProviders = 0
  let syncedModels = 0
  if (includeProviders && Array.isArray(providers) && providers.length > 0) {
    const cleanProviders = providers.map(p => ({
      id: p.id,
      name: p.name,
      protocol: p.protocol,
      baseUrl: p.baseUrl,
      apiKey: p.apiKey || '',
      models: Array.isArray(p.models) ? p.models : [],
      ...(p.maxTokens ? { maxTokens: p.maxTokens } : {}),
      ...(p.modelMeta ? { modelMeta: p.modelMeta } : {}),
      ...(p.reasoningEfforts !== undefined ? { reasoningEfforts: p.reasoningEfforts } : {}),
    }))
    syncedProviders = cleanProviders.length
    syncedModels = cleanProviders.reduce((sum, p) => sum + p.models.length, 0)
    const cfgPayload = JSON.stringify({
      ...(locale ? { locale } : {}),
      providers: cleanProviders,
    }, null, 2) + '\n'
    lines.push(`CFG=${Buffer.from(cfgPayload, 'utf8').toString('base64')}`)
  }

  const ruleMd = buildExecutorRuleMarkdown(mixConfig)
  lines.push(`RULE=${ruleMd ? Buffer.from(ruleMd, 'utf8').toString('base64') : ''}`)
  const stdinText = lines.join('\n') + '\n'

  return new Promise(resolve => {
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = result => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    let child
    try {
      child = spawnImpl(
        'ssh',
        ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '--', validHost, `sh -c '${REMOTE_SYNC_SH.replace(/'/g, "'\\''")}'`],
        { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
      )
    } catch (err) {
      finish({ ok: false, host: validHost, error: `无法启动 ssh：${err?.message || err}` })
      return
    }

    const timer = setTimeout(() => {
      try { child.kill?.() } catch {}
      finish({ ok: false, host: validHost, error: `SSH 同步超时（${Math.round(timeoutMs / 1000)}s），请确认已配置免密登录` })
    }, timeoutMs)

    child.stdout?.on?.('data', d => { if (stdout.length < 4000) stdout += String(d) })
    child.stderr?.on?.('data', d => { if (stderr.length < 4000) stderr += String(d) })
    child.on?.('error', err => {
      finish({ ok: false, host: validHost, error: `SSH 执行失败：${err?.message || err}` })
    })
    child.on?.('close', code => {
      if (code === 0 && stdout.includes('SYNC_OK')) {
        finish({ ok: true, host: validHost, syncedMix: true, syncedProviders, syncedModels })
      } else {
        const detail = stderr.trim() || stdout.trim() || `exit ${code}`
        finish({ ok: false, host: validHost, error: `SSH 推送失败：${detail.slice(0, 260)}` })
      }
    })
    try {
      child.stdin?.end?.(stdinText)
    } catch (err) {
      finish({ ok: false, host: validHost, error: `写入 SSH 数据失败：${err?.message || err}` })
    }
  })
}

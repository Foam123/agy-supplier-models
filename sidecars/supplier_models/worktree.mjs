import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function realPath(p) {
  return (realpathSync.native || realpathSync)(p)
}

export function runGit(args, { cwd, input, timeoutMs = 30_000 } = {}) {
  if (input !== undefined && input !== null) {
    return new Promise(resolve => {
      let stdout = ''
      let stderr = ''
      let settled = false
      const child = spawn('git', args, {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try { child.kill() } catch {}
        resolve({ ok: false, code: 'TIMEOUT', stdout, stderr: stderr || 'git command timed out' })
      }, timeoutMs)
      child.stdout.on('data', d => { stdout += d.toString('utf8') })
      child.stderr.on('data', d => { stderr += d.toString('utf8') })
      child.on('error', err => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ ok: false, code: 1, stdout, stderr: err?.message || String(err) })
      })
      child.on('close', code => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ ok: code === 0, code: code ?? 1, stdout, stderr })
      })
      child.stdin.on('error', () => {})
      child.stdin.end(Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8'))
    })
  }

  return new Promise(resolve => {
    execFile('git', args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      const code = error
        ? (typeof error.code === 'number' ? error.code : (error.killed ? 'TIMEOUT' : 1))
        : 0
      resolve({
        ok: code === 0,
        code,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      })
    })
  })
}

export async function resolveGitRepo(cwd) {
  const dir = String(cwd || '').trim()
  if (!dir || !existsSync(dir)) {
    return { ok: false, reason: '工作区目录不存在，无法创建 git worktree。' }
  }
  const top = await runGit(['-C', dir, 'rev-parse', '--show-toplevel'])
  if (!top.ok || !top.stdout.trim()) {
    return { ok: false, reason: '当前工作区不是有效的 Git 仓库，无法开启 isolateWorktree 隔离。' }
  }
  const repoRoot = realPath(top.stdout.trim())
  const head = await runGit(['-C', repoRoot, 'rev-parse', 'HEAD'])
  if (!head.ok || !head.stdout.trim()) {
    return { ok: false, reason: 'Git 仓库尚无初始提交（HEAD 不存在），无法创建隔离工作树。' }
  }
  const status = await runGit(['-C', repoRoot, 'status', '--porcelain'])
  return {
    ok: true,
    repoRoot,
    baseCommit: head.stdout.trim(),
    hasDirtyMain: Boolean(status.stdout.trim()),
  }
}

export function defaultWorktreeParent(repoRoot) {
  if (process.env.AGY_SUPPLIER_WORKTREES_DIR) {
    return process.env.AGY_SUPPLIER_WORKTREES_DIR
  }
  if (process.platform === 'win32') {
    const match = String(repoRoot || '').match(/^([a-zA-Z]):/)
    if (match && match[1].toUpperCase() !== 'C') {
      const candidate = path.join(path.dirname(repoRoot), '.agy-supplier-worktrees')
      try {
        mkdirSync(candidate, { recursive: true })
        return candidate
      } catch {}
    }
  }
  return path.join(os.tmpdir(), 'agy-supplier-worktrees')
}

export async function createIsolatedWorktree({ cwd, sessionId, worktreesDir } = {}) {
  const repo = await resolveGitRepo(cwd)
  if (!repo.ok) throw new Error(repo.reason)

  const cleanId = String(sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '')
  if (!cleanId) throw new Error('无效的 sessionId，无法创建工作树')

  const cwdReal = realPath(String(cwd))
  const relSubdir = path.relative(repo.repoRoot, cwdReal)
  const parentDir = worktreesDir || defaultWorktreeParent(repo.repoRoot)
  mkdirSync(parentDir, { recursive: true })

  const worktreePath = path.join(parentDir, cleanId)
  if (existsSync(worktreePath)) {
    await removeIsolatedWorktree({ repoRoot: repo.repoRoot, worktreePath }).catch(() => {})
  }

  const add = await runGit(['-C', repo.repoRoot, 'worktree', 'add', '--detach', worktreePath, repo.baseCommit])
  if (!add.ok) {
    throw new Error(`创建 git worktree 失败：${add.stderr.trim() || add.stdout.trim() || 'unknown error'}`)
  }

  const realWt = realPath(worktreePath)
  const effectiveCwd = relSubdir && relSubdir !== '.' ? path.join(realWt, relSubdir) : realWt
  return {
    repoRoot: repo.repoRoot,
    worktreePath: realWt,
    effectiveCwd,
    baseCommit: repo.baseCommit,
    hasDirtyMain: repo.hasDirtyMain,
    status: 'active',
  }
}

export async function removeIsolatedWorktree({ repoRoot, worktreePath } = {}) {
  const wt = String(worktreePath || '').trim()
  if (!wt) return { ok: true }
  const root = String(repoRoot || '').trim()
  if (root && existsSync(root)) {
    await runGit(['-C', root, 'worktree', 'remove', '--force', wt])
    await runGit(['-C', root, 'worktree', 'prune'])
  }
  if (existsSync(wt)) {
    try { rmSync(wt, { recursive: true, force: true }) } catch {}
  }
  const parent = path.dirname(wt)
  if (path.basename(parent) === '.agy-supplier-worktrees' && existsSync(parent)) {
    try {
      if (readdirSync(parent).length === 0) rmSync(parent, { recursive: true, force: true })
    } catch {}
  }
  return { ok: true }
}

const TRANSIENT_ARTIFACT_RE = /(?:^|[/\\])(?:__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache)(?:[/\\]|$)|\.py[co]$|(?:^|[/\\])(?:Thumbs\.db|\.DS_Store)$/i

export function isTransientArtifactPath(relPath) {
  return TRANSIENT_ARTIFACT_RE.test(String(relPath || ''))
}

function parseApplyConflictFiles(stderrText) {
  const files = new Set()
  for (const line of String(stderrText || '').split(/\r?\n/)) {
    const m = line.match(/^error:\s+(?:patch failed:\s+|([^:\r\n]+?):\s+(?:patch does not apply|already exists in working directory|No such file or directory))([^:\r\n]*)/i)
    if (m) {
      const candidate = (m[1] || m[2] || '').replace(/:\d+$/, '').trim()
      if (candidate) files.add(candidate)
    }
  }
  return [...files]
}

export async function applyWorktreeChanges({
  repoRoot,
  worktreePath,
  baseCommit,
  dryRun = false,
  cleanup = true,
} = {}) {
  if (!worktreePath || !existsSync(worktreePath)) {
    throw new Error('隔离工作树目录不存在或已被清理。')
  }
  if (!repoRoot || !existsSync(repoRoot)) {
    throw new Error('主仓库目录不存在，无法合入改动。')
  }

  const addRes = await runGit(['-C', worktreePath, 'add', '-A'])
  if (!addRes.ok) {
    throw new Error(`暂存 worktree 改动失败：${addRes.stderr.trim()}`)
  }

  const base = baseCommit || 'HEAD'
  const preStatusRes = await runGit(['-C', worktreePath, '-c', 'core.quotepath=false', 'diff', '--cached', '--name-status', base])
  const transientAdded = preStatusRes.stdout
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
    .map(l => l.split(/\t+/))
    .filter(([st, p]) => st === 'A' && p && isTransientArtifactPath(p))
    .map(([, p]) => p)
  if (transientAdded.length) {
    await runGit(['-C', worktreePath, 'reset', '-q', '--', ...transientAdded])
  }

  const nameStatusRes = await runGit(['-C', worktreePath, '-c', 'core.quotepath=false', 'diff', '--cached', '--name-status', base])
  const statRes = await runGit(['-C', worktreePath, '-c', 'core.quotepath=false', 'diff', '--cached', '--stat', base])
  const patchRes = await runGit(['-C', worktreePath, '-c', 'core.quotepath=false', 'diff', '--cached', '--binary', base])
  if (!patchRes.ok) {
    if (dryRun) await runGit(['-C', worktreePath, 'reset', '-q']).catch(() => {})
    throw new Error(`生成 worktree 补丁失败：${patchRes.stderr.trim()}`)
  }

  const filesChanged = nameStatusRes.stdout
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
  const stat = statRes.stdout.trim()
  const patch = patchRes.stdout

  if (!patch.trim()) {
    let cleaned = false
    if (dryRun) {
      await runGit(['-C', worktreePath, 'reset', '-q']).catch(() => {})
    } else if (cleanup) {
      await removeIsolatedWorktree({ repoRoot, worktreePath })
      cleaned = true
    }
    return {
      ok: true,
      empty: true,
      dryRun,
      cleaned,
      filesChanged: [],
      stat: '',
      patchPreview: '',
    }
  }

  const patchPreview = patch.slice(0, 4000)
  const checkRes = await runGit(['-C', repoRoot, 'apply', '--check', '--whitespace=nowarn', '-'], {
    cwd: repoRoot,
    input: patch,
  })
  if (!checkRes.ok) {
    if (dryRun) await runGit(['-C', worktreePath, 'reset', '-q']).catch(() => {})
    const errText = checkRes.stderr.trim() || 'git apply --check failed (possible merge conflict)'
    const conflictFiles = parseApplyConflictFiles(errText)
    return {
      ok: false,
      conflict: true,
      dryRun,
      cleaned: false,
      filesChanged,
      ...(conflictFiles.length ? { conflictFiles } : {}),
      stat,
      error: errText,
      patchPreview,
    }
  }

  if (dryRun) {
    await runGit(['-C', worktreePath, 'reset', '-q']).catch(() => {})
    return {
      ok: true,
      canApply: true,
      dryRun: true,
      cleaned: false,
      filesChanged,
      stat,
      patchPreview,
    }
  }

  const applyRes = await runGit(['-C', repoRoot, 'apply', '--whitespace=nowarn', '-'], {
    cwd: repoRoot,
    input: patch,
  })
  if (!applyRes.ok) {
    const errText = applyRes.stderr.trim() || 'git apply failed'
    const conflictFiles = parseApplyConflictFiles(errText)
    return {
      ok: false,
      conflict: true,
      dryRun: false,
      cleaned: false,
      filesChanged,
      ...(conflictFiles.length ? { conflictFiles } : {}),
      stat,
      error: errText,
      patchPreview,
    }
  }

  let cleaned = false
  if (cleanup) {
    await removeIsolatedWorktree({ repoRoot, worktreePath })
    cleaned = true
  }

  return {
    ok: true,
    applied: true,
    dryRun: false,
    cleaned,
    filesChanged,
    stat,
    patchPreview,
  }
}

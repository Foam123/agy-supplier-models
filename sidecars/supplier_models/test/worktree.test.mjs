import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { applyWorktreeChanges, createIsolatedWorktree, removeIsolatedWorktree, runGit } from '../worktree.mjs'

async function initTempRepo(rootDir) {
  await runGit(['init'], { cwd: rootDir })
  await runGit(['config', 'user.name', 'Test User'], { cwd: rootDir })
  await runGit(['config', 'user.email', 'test@example.com'], { cwd: rootDir })
  fs.writeFileSync(path.join(rootDir, 'shared.txt'), 'line 1\nline 2\nline 3\n')
  await runGit(['add', '-A'], { cwd: rootDir })
  await runGit(['commit', '-m', 'initial'], { cwd: rootDir })
}

describe('worktree.mjs git worktree isolation, dryRun, conflict guard, and cleanup', () => {
  it('isolates edits, detects conflicts safely without corrupting main repo, and cleans up on merge/discard', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wt-test-'))
    const repoDir = path.join(tmp, 'repo')
    const worktreesDir = path.join(tmp, 'wts')
    fs.mkdirSync(repoDir)
    await initTempRepo(repoDir)

    // 1. Create two isolated worktrees
    const wtA = await createIsolatedWorktree({ cwd: repoDir, sessionId: 'wt_a', worktreesDir })
    const wtB = await createIsolatedWorktree({ cwd: repoDir, sessionId: 'wt_b', worktreesDir })
    assert.ok(fs.existsSync(wtA.effectiveCwd))
    assert.ok(fs.existsSync(wtB.effectiveCwd))

    // Both edit line 2 in shared.txt -> wtA succeeds, then wtB hits a clean conflict without touching repoDir
    fs.writeFileSync(path.join(wtA.effectiveCwd, 'shared.txt'), 'line 1\nline 2 from A\nline 3\n')
    fs.writeFileSync(path.join(wtA.effectiveCwd, 'new-a.txt'), 'created by A\n')
    fs.writeFileSync(path.join(wtB.effectiveCwd, 'shared.txt'), 'line 1\nline 2 from B\nline 3\n')

    const dryA = await applyWorktreeChanges({ ...wtA, dryRun: true })
    assert.equal(dryA.ok, true)
    assert.equal(dryA.canApply, true)
    assert.equal(fs.existsSync(path.join(repoDir, 'new-a.txt')), false)

    const mergedA = await applyWorktreeChanges({ ...wtA, dryRun: false, cleanup: true })
    assert.equal(mergedA.ok, true)
    assert.equal(mergedA.applied, true)
    assert.equal(mergedA.cleaned, true)
    assert.equal(fs.existsSync(wtA.worktreePath), false)
    assert.match(fs.readFileSync(path.join(repoDir, 'shared.txt'), 'utf8'), /line 2 from A/)
    assert.equal(fs.readFileSync(path.join(repoDir, 'new-a.txt'), 'utf8').replace(/\r\n/g, '\n'), 'created by A\n')

    const conflictB = await applyWorktreeChanges({ ...wtB, dryRun: false, cleanup: true })
    assert.equal(conflictB.ok, false)
    assert.equal(conflictB.conflict, true)
    assert.equal(conflictB.cleaned, false)
    // Main repo remains intact from A
    assert.match(fs.readFileSync(path.join(repoDir, 'shared.txt'), 'utf8'), /line 2 from A/)

    await removeIsolatedWorktree(wtB)
    assert.equal(fs.existsSync(wtB.worktreePath), false)

    // 2. Transient __pycache__/*.pyc files in worktree are excluded from patch & merge
    const wtC = await createIsolatedWorktree({ cwd: repoDir, sessionId: 'wt_pyc', worktreesDir })
    fs.mkdirSync(path.join(wtC.effectiveCwd, 'src', '__pycache__'), { recursive: true })
    fs.writeFileSync(path.join(wtC.effectiveCwd, 'src', 'mod.py'), 'def ok(): return 1\n')
    fs.writeFileSync(path.join(wtC.effectiveCwd, 'src', '__pycache__', 'mod.cpython-314.pyc'), 'binary-pyc')
    const mergedC = await applyWorktreeChanges({ ...wtC, dryRun: false, cleanup: true })
    assert.equal(mergedC.ok, true)
    assert.ok(mergedC.filesChanged.some(l => l.includes('src/mod.py')))
    assert.equal(mergedC.filesChanged.some(l => l.includes('__pycache__') || l.includes('.pyc')), false)
    assert.equal(fs.existsSync(path.join(repoDir, 'src', 'mod.py')), true)
    assert.equal(fs.existsSync(path.join(repoDir, 'src', '__pycache__', 'mod.cpython-314.pyc')), false)

    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('keeps worktree index clean after dryRun, reports conflictFiles, and handles non-ASCII paths', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wt-ext-'))
    const repo = path.join(tmp, 'repo')
    const wtDir = path.join(tmp, 'worktrees')
    fs.mkdirSync(repo, { recursive: true })
    await runGit(['init'], { cwd: repo })
    await runGit(['config', 'user.email', 'test@example.com'], { cwd: repo })
    await runGit(['config', 'user.name', 'Test'], { cwd: repo })
    fs.writeFileSync(path.join(repo, '中文文件.txt'), 'line1\nline2\n', 'utf8')
    await runGit(['add', '-A'], { cwd: repo })
    await runGit(['commit', '-m', 'init'], { cwd: repo })

    const wt = await createIsolatedWorktree({ cwd: repo, sessionId: 'sa_zh_check', worktreesDir: wtDir })
    fs.writeFileSync(path.join(wt.effectiveCwd, '中文文件.txt'), 'line1\nline2-worker\n', 'utf8')
    fs.mkdirSync(path.join(wt.effectiveCwd, '.pytest_cache'), { recursive: true })
    fs.writeFileSync(path.join(wt.effectiveCwd, '.pytest_cache', 'v.json'), '{}', 'utf8')

    const dry = await applyWorktreeChanges({ ...wt, dryRun: true, cleanup: false })
    assert.equal(dry.ok, true)
    assert.equal(dry.filesChanged.some(l => l.includes('中文文件.txt')), true)
    assert.equal(dry.filesChanged.some(l => l.includes('.pytest_cache')), false)
    const cachedAfterDry = await runGit(['-C', wt.worktreePath, 'diff', '--cached', '--name-only'])
    assert.equal(cachedAfterDry.stdout.trim(), '')

    // Create conflicting change in main repo and verify conflictFiles is populated
    fs.writeFileSync(path.join(repo, '中文文件.txt'), 'line1\nline2-main-conflict\n', 'utf8')
    const conflict = await applyWorktreeChanges({ ...wt, dryRun: true, cleanup: false })
    assert.equal(conflict.ok, false)
    assert.equal(conflict.conflict, true)
    assert.ok(Array.isArray(conflict.conflictFiles) && conflict.conflictFiles.length >= 1)

    await removeIsolatedWorktree(wt)
    fs.rmSync(tmp, { recursive: true, force: true })
  })
})

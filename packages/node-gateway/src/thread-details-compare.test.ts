import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createWorkspaceBrowser } from './workspace-browser.ts';

test('exact configured base compares committed HEAD only, without fetching or modifying worktree', async () => {
  const root = await mkdtemp(join(tmpdir(), 'thread-details-compare-'));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd: root, encoding: 'utf8' }).trim();
  try {
    git('init', '-q', '-b', 'release');
    git('remote', 'add', 'origin', 'https://example.invalid/team/repo.git');
    await writeFile(join(root, 'base'), 'base');
    git('add', '.'); git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    git('checkout', '-qb', 'feature');
    await writeFile(join(root, 'committed'), 'committed');
    git('add', '.'); git('commit', '-qm', 'feature');
    await writeFile(join(root, 'wip'), 'not committed');
    const before = git('status', '--porcelain');
    const b = createWorkspaceBrowser();
    assert.equal(git('merge-base', 'release', 'HEAD'), base);
    assert.equal(git('diff', '--name-only', `${base}...HEAD`), 'committed');
    assert.deepEqual(await b.compareBranch!(root, 'release', 'https://example.invalid/team/repo.git'), { ok: true, value: { commit: base, changedFiles: 1 } });
    assert.equal(git('status', '--porcelain'), before);
    assert.equal((await b.compareBranch!(root, 'release', 'https://example.invalid/wrong/repo')).ok, false);
    assert.equal((await b.compareBranch!(root, 'missing', 'https://example.invalid/team/repo.git')).ok, false);
    assert.equal((await b.compareBranch!(root, '--help', 'https://example.invalid/team/repo.git')).ok, false);
    git('update-ref', 'refs/remotes/origin/release', 'HEAD');
    assert.equal((await b.compareBranch!(root, 'release', 'https://example.invalid/team/repo.git')).ok, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { changeDiff, workingChanges } from '../repository-git.js';
import type { Project } from '../types.js';

describe('changeDiff', () => {
  const roots: string[] = [];
  afterEach(() => { for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true, maxRetries: 5 }); });
  it('returns the patch of a modified and an untracked file and rejects unlisted paths', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aiws-diff-')); roots.push(dir);
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir });
    git('init', '-q'); writeFileSync(join(dir, 'a.txt'), 'one\n'); git('add', '.'); git('commit', '-qm', 'init');
    writeFileSync(join(dir, 'a.txt'), 'two\n'); writeFileSync(join(dir, 'b.txt'), 'new\n');
    const project = { repositoryPath: dir } as Project, changes = await workingChanges(project);
    expect((await changeDiff(project, changes, 'a.txt')).diff).toContain('-one\n+two');
    expect((await changeDiff(project, changes, 'b.txt')).diff).toContain('+new');
    await expect(changeDiff(project, changes, '../x')).rejects.toThrow();

    // The controller used to collect the whole patch before truncating at
    // 400k characters, failing with maxBuffer for a multi-MiB patch.
    writeFileSync(join(dir, 'b.txt'), 'ü'.repeat(9 * 1024 * 1024));
    const large = await changeDiff(project, changes, 'b.txt');
    expect(large.truncated).toBe(true);
    expect(large.diff).toHaveLength(400000);
    expect(large.diff).not.toContain('�');

    git('mv', 'a.txt', 'renamed.txt');
    writeFileSync(join(dir, 'renamed.txt'), 'one\n');
    writeFileSync(join(dir, 'binary'), Buffer.from([0, 1, 2]));
    git('add', 'binary');
    expect((await workingChanges(project)).files).toEqual([
      { path: 'b.txt', status: 'untracked', additions: 0, deletions: 0 },
      { path: 'binary', status: 'added', additions: 0, deletions: 0, binary: true },
      { path: 'renamed.txt', oldPath: 'a.txt', status: 'renamed', additions: 0, deletions: 0 },
    ]);
  });
});

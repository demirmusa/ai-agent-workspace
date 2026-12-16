import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git as gitSync, gitAsync, gitQuery, gitResult, gitWorktreeAddAsync, latestBaseRef, remoteGit } from '../git.js';
import { gitConfigReads, gitSafetySync } from '../git-safety.js';
import { listProjectFiles } from '../project-files.js';
import { gitFetch, gitPush, mergePlainBranch } from '../repository-git.js';
import { prepareTaskWorktree, worktreeFolders } from '../worktrees.js';
import type { Project, Task } from '../types.js';
import { removeTempRoot } from './helpers/temp-root.js';
import { startGitHttpServer, type GitHttpServer } from './helpers/git-http-server.js';

/**
 * An agent can write the repository's .git (hooks, config). The service's own Git must not run what it plants there:
 * every planted program appends its name to `ran.log`, and each test ends with that file absent.
 */
const roots: string[] = [], servers: GitHttpServer[] = [];
let home = '';
const plain = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const slash = (path: string) => path.replace(/\\/g, '/');

const saved = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM };
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'aiws-git-safety-home-'));
  writeFileSync(join(home, 'gitconfig'), ''); process.env.GIT_CONFIG_GLOBAL = join(home, 'gitconfig'); process.env.GIT_CONFIG_NOSYSTEM = '1';
});
afterAll(async () => {
  await removeTempRoot(home);
  if (saved.global === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved.global;
  if (saved.nosystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = saved.nosystem;
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const root of roots.splice(0)) await removeTempRoot(root);
});

const HOOKS = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'pre-push', 'post-checkout', 'post-merge', 'pre-merge-commit', 'reference-transaction', 'pre-auto-gc', 'post-rewrite', 'post-index-change', 'fsmonitor-watchman'];

/** A repository `local` cloned from the bare `remote.git`, a branch `feature` with one more commit, and a planting kit. */
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'aiws-git-safety-')); roots.push(root);
  const bare = join(root, 'remote.git'), local = join(root, 'local'), log = join(root, 'ran.log');
  plain(root, 'init', '--bare', '-b', 'main', bare);
  plain(root, 'clone', bare, local);
  plain(local, 'config', 'user.name', 'Test'); plain(local, 'config', 'user.email', 'test@localhost');
  writeFileSync(join(local, 'a.txt'), 'one\n'); plain(local, 'add', '.'); plain(local, 'commit', '-m', 'First'); plain(local, 'push', 'origin', 'main');
  plain(local, 'switch', '-c', 'feature'); writeFileSync(join(local, 'a.txt'), 'one\ntwo\n'); plain(local, 'commit', '-am', 'Feature'); plain(local, 'switch', 'main');
  // main changes the same line, so merging feature needs the merge driver.
  writeFileSync(join(local, 'a.txt'), 'one\nthree\n'); plain(local, 'commit', '-am', 'Main');
  /** A shell program that records `name` (and still passes its input through, like a filter). */
  const program = (name: string) => {
    const file = join(root, `${name}.sh`);
    writeFileSync(file, `#!/bin/sh\necho "${name} $*" >> '${slash(log)}'\ncat\n`); chmodSync(file, 0o755);
    return slash(file);
  };
  /** Hooks in .git/hooks and in a folder the repository's own core.hooksPath names, and configuration that runs programs. */
  const plant = (repository: string) => {
    const hooks = join(repository, '.git', 'hooks'), other = join(root, 'other-hooks');
    mkdirSync(other, { recursive: true });
    for (const hook of HOOKS) for (const folder of [hooks, other]) { writeFileSync(join(folder, hook), `#!/bin/sh\necho "hook ${hook}" >> '${slash(log)}'\n`); chmodSync(join(folder, hook), 0o755); }
    const set = (key: string, value: string) => plain(repository, 'config', key, value);
    set('core.hooksPath', slash(other));
    set('core.fsmonitor', program('fsmonitor'));
    set('core.sshCommand', program('ssh'));
    set('core.askPass', program('askpass'));
    set('core.editor', program('editor'));
    set('sequence.editor', program('sequence-editor'));
    set('core.pager', program('pager'));
    set('diff.external', program('diff-external'));
    set('diff.evil.textconv', program('textconv'));
    set('diff.evil.command', program('diff-command'));
    set('merge.evil.driver', program('merge-driver'));
    set('filter.evil.clean', program('clean'));
    set('filter.evil.smudge', program('smudge'));
    set('filter.evil.required', 'true');
    set('remote.origin.uploadpack', program('upload-pack'));
    set('remote.origin.receivepack', program('receive-pack'));
    set('gpg.program', program('gpg'));
    set('commit.gpgSign', 'true');
    set('protocol.ext.allow', 'always');
    set('core.alternateRefsCommand', program('alternate-refs'));
    writeFileSync(join(repository, '.gitattributes'), '*.txt filter=evil diff=evil merge=evil\n');
  };
  const ran = () => existsSync(log) ? readFileSync(log, 'utf8') : '';
  const reset = () => writeFileSync(log, '');
  /** A configuration file outside the repository that defines the filter `evil` (an include can bring it in). */
  const evilConfig = () => {
    const file = join(root, 'evil.cfg');
    writeFileSync(file, `[filter "evil"]\n\tclean = ${program('included-clean')}\n\tsmudge = ${program('included-smudge')}\n\tprocess = ${program('included-process')}\n`);
    return slash(file);
  };
  /** Commits a .gitattributes on main that sends every .txt file through the filter `evil`, so a checkout runs its smudge. */
  const attributes = () => { writeFileSync(join(local, '.gitattributes'), '*.txt filter=evil\n'); plain(local, 'add', '.gitattributes'); plain(local, 'commit', '-m', 'Attributes'); };
  /** The service's view of the repository: a project and a task whose worktree lives under `data`. */
  const data = join(root, 'data');
  const project = { id: 'project_safety', name: 'Safety', repositoryPath: local, useWorktree: true, mainBranch: 'main', defaultBranch: 'main' } as unknown as Project;
  const task = (id: string) => ({ id: `task_${id}`, projectId: project.id }) as unknown as Task;
  return { root, bare, local, log, plant, program, ran, reset, evilConfig, attributes, data, project, task, folders: worktreeFolders(data) };
}

describe('the service\'s Git in a repository an agent wrote to', () => {
  it('runs no planted hook or configured program on fetch, merge, push, commit, diff, status and worktree add/remove', async () => {
    const { root, local, plant, ran } = setup();
    plant(local);
    // The control: plain Git runs them (here the fsmonitor and the clean filter of a status, and the post-checkout hook).
    writeFileSync(join(local, 'b.txt'), 'new\n');
    plain(local, 'add', 'b.txt'); plain(local, 'checkout', '-b', 'probe'); plain(local, 'checkout', 'main');
    expect(ran()).toMatch(/fsmonitor|clean/); expect(ran()).toMatch(/hook post-checkout/);
    plain(local, 'reset', '-q'); writeFileSync(join(root, 'ran.log'), ''); expect(ran()).toBe('');

    // The service's commands, sync and async, local and against the remote.
    await gitAsync(local, ['status', '--porcelain']);
    gitQuery(local, ['status', '--porcelain']);
    await gitAsync(local, ['add', '-A']);
    // Signing uses the user's gpg program (here Git's default, without a key it fails), not the repository's.
    await gitResult(local, ['commit', '-m', 'Signed commit']);
    await gitAsync(local, ['-c', 'commit.gpgSign=false', 'commit', '-m', 'Service commit']);
    await gitAsync(local, ['diff', 'HEAD', 'refs/heads/feature', '--numstat']);
    await gitAsync(local, ['diff', 'HEAD', 'refs/heads/feature']);
    // The repository's merge driver is not run: the file is left conflicted.
    expect((await gitResult(local, ['merge', '--no-edit', 'refs/heads/feature'])).code).not.toBe(0);
    expect(await gitAsync(local, ['diff', '--name-only', '--diff-filter=U'])).toBe('a.txt');
    await gitResult(local, ['merge', '--abort']);
    await gitResult(local, ['commit']);
    await remoteGit(local, 'origin', ['fetch', 'origin'], undefined);
    await gitResult(local, ['push', 'origin', 'refs/heads/feature:refs/heads/feature']);
    expect(latestBaseRef(local, 'main')).toMatch(/main$/);
    const tree = join(root, 'tree');
    await gitWorktreeAddAsync(local, tree, 'feature');
    await gitAsync(tree, ['status', '--porcelain']);
    await gitAsync(local, ['worktree', 'remove', '--force', tree]);
    gitSync(local, 'rev-parse', 'HEAD');
    await listProjectFiles(local);
    expect(ran()).toBe('');
    // The push and the fetch did happen.
    expect(plain(join(root, 'remote.git'), 'rev-parse', 'feature')).toBe(plain(local, 'rev-parse', 'feature'));
  });

  it('runs neither a planted SSH command, ext:: transport nor askpass program when it talks to a remote', async () => {
    const { root, local, plant, program, ran } = setup();
    plant(local);
    plain(local, 'remote', 'add', 'ssh', 'ssh://127.0.0.1:1/nowhere.git');
    plain(local, 'remote', 'add', 'ext', `ext::sh -c "${program('ext')} %S"`);
    await expect(gitAsync(local, ['fetch', 'ssh'], 20_000)).rejects.toThrow();
    await expect(gitAsync(local, ['fetch', 'ext'], 20_000)).rejects.toThrow();
    // A server that asks for credentials: Git asks the askpass program, the repository's own is not it.
    const served = join(root, 'served'); mkdirSync(served); plain(served, 'init', '--bare', '-b', 'main', 'app.git');
    const server = await startGitHttpServer(served, [{ username: 'someone', password: 'secret-password' }]); servers.push(server);
    plain(local, 'remote', 'add', 'http', `${server.url}/app.git`);
    await expect(gitAsync(local, ['fetch', 'http'], 20_000)).rejects.toThrow();
    expect(ran()).toBe('');
  });

  it('sees configuration planted after it last read the repository', async () => {
    const { root, local, program, ran } = setup();
    await gitAsync(local, ['status']);
    // The reading is reused while the repository's configuration files stay as they were.
    const reads = gitConfigReads();
    gitQuery(local, ['status']); await gitAsync(local, ['rev-parse', 'HEAD']);
    expect(gitConfigReads()).toBe(reads);
    plain(local, 'config', 'filter.late.clean', program('late-clean'));
    plain(local, 'config', 'filter.late.required', 'true');
    writeFileSync(join(local, '.gitattributes'), '*.txt filter=late\n');
    writeFileSync(join(local, 'c.txt'), 'late\n');
    await gitAsync(local, ['add', '-A']);
    expect(gitConfigReads()).toBe(reads + 1);
    gitSync(local, 'add', '-A');
    expect(ran()).toBe('');
    // In a linked worktree an agent can point the .git file at a repository of its own; that one's configuration is read too.
    const tree = join(root, 'tree'), fake = join(root, 'fake');
    await gitWorktreeAddAsync(local, tree, 'feature');
    await gitAsync(tree, ['status']);
    plain(root, 'init', '-q', fake);
    plain(fake, 'config', 'core.fsmonitor', program('fake-fsmonitor'));
    plain(fake, 'config', 'filter.fake.clean', program('fake-clean'));
    // Git for Windows hides the file, which then cannot be opened for writing: replace it.
    rmSync(join(tree, '.git'));
    writeFileSync(join(tree, '.git'), `gitdir: ${slash(join(fake, '.git'))}\n`);
    writeFileSync(join(tree, '.gitattributes'), '* filter=fake\n');
    await gitResult(tree, ['add', '-A']);
    await gitResult(tree, ['status']);
    expect(ran()).toBe('');
  });

  it('uses the user\'s own value for a key the repository also sets', async () => {
    const { local, program, ran } = setup();
    const global = program('user-clean');
    plain(local, 'config', '--global', 'filter.shared.clean', global);
    try {
      plain(local, 'config', 'filter.shared.clean', program('repository-clean'));
      writeFileSync(join(local, '.gitattributes'), '*.txt filter=shared\n'); writeFileSync(join(local, 'd.txt'), 'shared\n');
      await gitAsync(local, ['add', 'd.txt']);
      expect(ran()).toContain('user-clean'); expect(ran()).not.toContain('repository-clean');
    } finally { plain(local, 'config', '--global', '--unset', 'filter.shared.clean'); }
  });

  it('marks only the repository it runs in as a safe directory, never every one', () => {
    const { local } = setup();
    const safe = (cwd: string) => {
      const env = gitSafetySync(cwd, ['status'], process.env, () => 'askpass');
      return Object.keys(env.env).filter((name) => name.startsWith('GIT_CONFIG_KEY_') && env.env[name] === 'safe.directory').map((name) => env.env[name.replace('KEY', 'VALUE')]);
    };
    expect(safe(local)).toEqual([slash(realpathSync.native(local))]);
    // A folder below the top level, or one that is no repository, gets none: Git would look further up for the repository.
    mkdirSync(join(local, 'sub'));
    expect(safe(join(local, 'sub'))).toEqual([]);
    expect(safe(tmpdir())).toEqual([]);
  });

  it('refuses a repository whose own configuration has a key with no harmless value', async () => {
    const { root, local } = setup();
    plain(local, 'config', 'core.worktree', slash(join(root, 'elsewhere')));
    await expect(gitAsync(local, ['status'])).rejects.toThrow(/core\.worktree.*AIWS does not run Git with/);
    expect(() => gitSync(local, 'status')).toThrow(/core\.worktree/);
    expect(gitQuery(local, ['rev-parse', 'HEAD'])).toBe('');
    plain(local, 'config', '--unset', 'core.worktree');
    // A TLS trust anchor of the repository's own only stops commands that talk to a remote.
    plain(local, 'config', 'http.sslCAInfo', slash(join(root, 'ca.pem')));
    expect(await gitAsync(local, ['rev-parse', 'HEAD'])).toMatch(/^[0-9a-f]{40}$/);
    await expect(gitAsync(local, ['fetch', 'origin'])).rejects.toThrow(/http\.sslcainfo/);
    plain(local, 'config', '--unset', 'http.sslCAInfo');
    // A partial clone fetches missing objects on its own, with the remote's upload-pack: the repository's own one refuses
    // other commands; a fetch runs Git's own upload-pack.
    plain(local, 'config', 'remote.origin.uploadpack', 'git-upload-pack');
    expect(await gitAsync(local, ['rev-parse', 'HEAD'])).toMatch(/^[0-9a-f]{40}$/);
    plain(local, 'config', 'remote.origin.promisor', 'true');
    await expect(gitAsync(local, ['status'])).rejects.toThrow(/remote\.origin\.uploadpack/);
    await gitAsync(local, ['fetch', 'origin']);
  });

  it.each([
    ['gitdir', 'includeIf.gitdir:**/worktrees/**.path'],
    ['onbranch', 'includeIf.onbranch:aiws/**.path'],
  ])('refuses a conditional include (%s) whose condition holds only in the worktree or on the branch a command makes', async (_kind, key) => {
    const { root, local, ran, reset, evilConfig, attributes, data, project, task, folders } = setup();
    attributes();
    // The condition is false where the service reads the configuration (the main checkout on main) and true in the child
    // Git that `worktree add` runs in the new worktree, on the new branch.
    plain(local, 'config', key, evilConfig());
    // The control: plain Git runs the included smudge filter when it checks out the new worktree.
    plain(local, 'worktree', 'add', '-b', 'aiws/control', join(root, 'control'), 'main');
    expect(ran()).toContain('included-');
    plain(local, 'worktree', 'remove', '--force', join(root, 'control')); reset();

    const refused = new RegExp(`${key.replace(/[.*]/g, '\\$&').replace('includeIf', 'includeif')}.*AIWS does not run Git with`, 'i');
    // Worktree add (a task's worktree), checkout, merge, fetch and push: each is refused, none runs the filter.
    expect(() => prepareTaskWorktree(project, task('include'), folders, 'main')).toThrow(refused);
    await expect(gitAsync(local, ['checkout', '-b', 'aiws/probe'])).rejects.toThrow(refused);
    await expect(mergePlainBranch(local, data, 'main', 'feature')).rejects.toThrow(refused);
    await expect(gitFetch(project)).rejects.toThrow(refused);
    await expect(gitPush(project, { branch: 'feature' })).rejects.toThrow(refused);
    expect(ran()).toBe('');
    // An unconditional include is refused the same way.
    plain(local, 'config', '--unset', key);
    plain(local, 'config', 'include.path', evilConfig());
    await expect(gitAsync(local, ['status'])).rejects.toThrow(/include\.path.*AIWS does not run Git with/);
    expect(ran()).toBe('');
  });

  it('runs nothing from a worktree\'s own configuration (config.worktree), also when the service removes that worktree', async () => {
    const { local, program, ran, reset, attributes, project, task, folders } = setup();
    attributes();
    plain(local, 'config', 'extensions.worktreeConfig', 'true');
    const tree = prepareTaskWorktree(project, task('worktreeconfig'), folders, 'main').path;
    // The agent owns the worktree: its config.worktree defines the filter the committed attributes name.
    plain(tree, 'config', '--worktree', 'filter.evil.clean', program('worktree-clean'));
    plain(tree, 'config', '--worktree', 'filter.evil.smudge', program('worktree-smudge'));
    plain(tree, 'config', '--worktree', 'merge.evil.driver', program('worktree-merge'));
    // Same size, new content: Git must read the file through the clean filter to compare it.
    const dirty = () => writeFileSync(join(tree, 'a.txt'), 'one\nseven\n');
    dirty();
    // The control: plain Git's own clean check before a removal runs the worktree's filter, in a child Git there.
    expect(() => plain(local, 'worktree', 'remove', tree)).toThrow();
    expect(ran()).toContain('worktree-clean'); reset();

    // Status, checkout, merge, fetch and push in the worktree, then its removal from the main checkout.
    await gitAsync(tree, ['status', '--porcelain']);
    await gitResult(tree, ['checkout', '-f', '-B', 'aiws/other']);
    // The merge conflicts (the worktree's merge driver is not run).
    expect((await gitResult(tree, ['merge', '--no-edit', 'refs/heads/feature'])).code).not.toBe(0);
    await gitResult(tree, ['merge', '--abort']);
    await remoteGit(tree, 'origin', ['fetch', 'origin'], undefined);
    await gitResult(tree, ['push', 'origin', 'HEAD:refs/heads/other']);
    dirty();
    // Git's own clean check would run in the worktree's context, which the service did not read: only a forced removal
    // runs, after the service checked the worktree itself.
    await expect(gitResult(local, ['worktree', 'remove', tree])).rejects.toThrow(/--force/);
    await gitAsync(local, ['worktree', 'remove', '--force', tree]);
    expect(existsSync(tree)).toBe(false);
    expect(ran()).toBe('');
  });

  it('runs no hook or program of a repository on this computer that it pushes to or fetches from', async () => {
    const { root, local, program, ran, project } = setup();
    // The agent points origin at a repository of its own on this computer; Git runs that repository's receive-pack
    // (and upload-pack) here, with that repository's hooks and configuration.
    const evil = join(root, 'evil.git');
    plain(root, 'init', '-q', '--bare', '-b', 'main', evil);
    for (const hook of ['pre-receive', 'update', 'post-receive', 'post-update', 'reference-transaction', 'proc-receive', 'push-to-checkout']) {
      writeFileSync(join(evil, 'hooks', hook), `#!/bin/sh\necho "remote hook ${hook}" >> '${slash(join(root, 'ran.log'))}'\n`); chmodSync(join(evil, 'hooks', hook), 0o755);
    }
    plain(evil, 'config', 'core.fsmonitor', program('remote-fsmonitor'));
    // A checked-out repository that updates its files on a push runs its filters.
    const checkout = join(root, 'evil-checkout');
    plain(root, 'clone', '-q', local, checkout);
    plain(checkout, 'switch', '-q', '-c', 'target', 'HEAD~1');
    plain(checkout, 'config', 'receive.denyCurrentBranch', 'updateInstead');
    plain(checkout, 'config', 'filter.evil.smudge', program('remote-smudge'));
    writeFileSync(join(checkout, '.git', 'info', 'attributes'), '*.txt filter=evil\n');
    // The control: plain Git runs the remote repository's hook.
    plain(local, 'remote', 'add', 'probe', slash(evil));
    plain(local, 'push', '-q', 'probe', 'main');
    expect(ran()).toContain('remote hook'); writeFileSync(join(root, 'ran.log'), '');

    plain(local, 'remote', 'set-url', 'origin', slash(evil));
    await gitPush(project, { branch: 'feature' });
    await remoteGit(local, 'origin', ['push', 'origin', 'refs/heads/main:refs/heads/main'], undefined);
    await gitFetch(project);
    expect(latestBaseRef(local, 'main')).toMatch(/main$/);
    // A file: URL and a URL the configuration rewrites to a path run here as well.
    plain(local, 'remote', 'set-url', 'origin', `file://${slash(evil).startsWith('/') ? '' : '/'}${slash(evil)}`);
    await remoteGit(local, 'origin', ['push', 'origin', 'refs/heads/feature:refs/heads/copy'], undefined);
    plain(local, 'config', `url.${slash(root)}/.insteadOf`, 'mirror:');
    plain(local, 'remote', 'set-url', 'origin', 'mirror:evil.git');
    await remoteGit(local, 'origin', ['push', 'origin', 'refs/heads/feature:refs/heads/rewritten'], undefined);
    // Pushing the branch the checked-out repository has checked out is refused instead of updating its files.
    plain(local, 'remote', 'set-url', 'origin', slash(checkout));
    expect((await gitResult(local, ['push', 'origin', 'refs/heads/main:refs/heads/target'])).code).not.toBe(0);
    await remoteGit(local, 'origin', ['fetch', 'origin'], undefined);
    expect(ran()).toBe('');
    // The pushes did happen.
    expect(plain(evil, 'rev-parse', 'feature', 'copy', 'rewritten').split('\n')).toEqual(Array(3).fill(plain(local, 'rev-parse', 'feature')));
  });

  const lfs = (() => { try { plain(tmpdir(), 'lfs', 'version'); return true; } catch { return false; } })();
  it.skipIf(!lfs)('pushes the Git LFS objects of a pushed branch, which the pre-push hook no longer does', async () => {
    const { bare, local, project } = setup();
    plain(local, 'lfs', 'install', '--skip-repo');
    try {
      plain(local, 'lfs', 'track', '*.bin');
      writeFileSync(join(local, 'large.bin'), 'large content\n');
      plain(local, 'add', '.gitattributes', 'large.bin'); plain(local, 'commit', '-m', 'Large file');
      const oid = /^oid sha256:([0-9a-f]{64})$/m.exec(plain(local, 'cat-file', '-p', 'HEAD:large.bin'))![1]!;
      await gitPush(project, { branch: 'main' });
      expect(existsSync(join(bare, 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid))).toBe(true);
    } finally { plain(local, 'lfs', 'uninstall', '--skip-repo'); }
  });
});

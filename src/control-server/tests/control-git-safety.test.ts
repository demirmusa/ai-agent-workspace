import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git as gitSync, gitAsync, gitQuery, gitResult, latestBaseRef, remoteGit } from '../git.js';
import { gitConfigReads, gitSafetySync } from '../git-safety.js';
import { listProjectFiles } from '../project-files.js';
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
    // An include brings in more of the same.
    const included = join(root, 'included.cfg');
    writeFileSync(included, `[filter "inc"]\n\tclean = ${program('included-clean')}\n\tsmudge = ${program('included-smudge')}\n`);
    set('include.path', slash(included));
    writeFileSync(join(repository, '.gitattributes'), '*.txt filter=evil diff=evil merge=evil\n*.md filter=inc\n');
  };
  const ran = () => existsSync(log) ? readFileSync(log, 'utf8') : '';
  return { root, bare, local, log, plant, program, ran };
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
    await gitAsync(local, ['worktree', 'add', tree, 'feature']);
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
    await gitAsync(local, ['worktree', 'add', tree, 'feature']);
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
});

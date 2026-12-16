import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitAsync, gitAuthFor, gitAuthUrl, gitClone, latestBaseRef, remoteGit, type GitAuth, type GitCredentials } from '../git.js';
import { CodeHosts, type CodeHostProvider } from '../code-hosts.js';
import { ControlError } from '../types.js';
import { ControlService } from '../service.js';
import { githubCodeHost } from '../../plugins/github/index.js';
import { ControlGitHub } from '../../plugins/github/client.js';
import { removeTempRoot } from './helpers/temp-root.js';
import { startGitHttpServer, type GitHttpServer } from './helpers/git-http-server.js';

const TOKEN = 'ghs_test0123456789abcdefTOKEN';
const ACCOUNT = { username: 'x-access-token', password: TOKEN };
const roots: string[] = [], servers: GitHttpServer[] = [], services: ControlService[] = [];
let home = '';
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (cwd: string, file: string, content: string) => { writeFileSync(join(cwd, file), content); git(cwd, 'add', '.'); git(cwd, 'commit', '-m', `Edit ${file}`); return git(cwd, 'rev-parse', 'HEAD'); };
/** Everything Git keeps of a repository's configuration and remotes, where a leaked token would show. */
const stored = (repo: string) => `${readFileSync(join(repo, '.git', 'config'), 'utf8')}\n${git(repo, 'remote', '-v')}`;

// The machine's own Git configuration (a credential manager, gh) stays out, as on a server image without helpers.
const saved = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM };
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'aiws-git-credentials-home-'));
  writeFileSync(join(home, 'gitconfig'), ''); process.env.GIT_CONFIG_GLOBAL = join(home, 'gitconfig'); process.env.GIT_CONFIG_NOSYSTEM = '1';
});
afterAll(async () => {
  await removeTempRoot(home);
  if (saved.global === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved.global;
  if (saved.nosystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = saved.nosystem;
});
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()));
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const root of roots.splice(0)) await removeTempRoot(root);
});

/** A served repository `app.git` with one commit on main and a local clone of it made without the server. */
async function setup(accounts = [ACCOUNT]) {
  const root = mkdtempSync(join(tmpdir(), 'aiws-git-credentials-')); roots.push(root);
  const served = join(root, 'served'), bare = join(served, 'app.git'), seed = join(root, 'seed'), local = join(root, 'local');
  mkdirSync(served); git(root, 'init', '--bare', '-b', 'main', bare);
  git(root, 'init', '-b', 'main', seed); git(seed, 'config', 'user.name', 'Test'); git(seed, 'config', 'user.email', 'test@localhost');
  commit(seed, 'a.txt', '1'); git(seed, 'push', bare, 'main');
  const server = await startGitHttpServer(served, accounts); servers.push(server);
  const remote = `${server.url}/app.git`;
  git(root, 'clone', bare, local); git(local, 'remote', 'set-url', 'origin', remote);
  git(local, 'config', 'user.name', 'Test'); git(local, 'config', 'user.email', 'test@localhost');
  /** Publishes a new commit on main straight into the served repository. */
  const publish = () => { git(seed, 'pull', '--ff-only', bare, 'main'); const sha = commit(seed, 'b.txt', String(Date.now())); git(seed, 'push', bare, 'main'); return sha; };
  const auth: GitAuth = gitAuthFor(remote, ACCOUNT)!;
  return { root, bare, local, remote, server, publish, auth, resolve: async (url: string) => gitAuthFor(url, ACCOUNT) };
}

describe('Git credentials', () => {
  it('go only to HTTPS remotes (HTTP only on this computer) that do not name their own user', () => {
    expect(gitAuthUrl('https://github.com/acme/app.git')).toBe('https://github.com');
    expect(gitAuthUrl('https://git.example.com:8443/acme/app')).toBe('https://git.example.com:8443');
    expect(gitAuthUrl('http://127.0.0.1:4000/app.git')).toBe('http://127.0.0.1:4000');
    expect(gitAuthUrl('http://localhost/app.git')).toBe('http://localhost');
    for (const url of ['http://github.com/acme/app.git', 'https://someone@github.com/acme/app.git', 'https://x:secret@github.com/acme/app.git', 'git@github.com:acme/app.git', 'ssh://git@github.com/acme/app.git', 'file:///srv/app.git', '/srv/app.git', ''])
      expect(gitAuthUrl(url), url).toBeUndefined();
    expect(gitAuthFor('https://github.com/acme/app.git', { username: 'x-access-token', password: TOKEN })).toEqual({ url: 'https://github.com', username: 'x-access-token', password: TOKEN });
    expect(gitAuthFor('https://github.com/acme/app.git', undefined)).toBeUndefined();
  });

  it('authenticate push, fetch and clone through the askpass helper and are never stored', async () => {
    const { root, local, remote, server, publish, resolve } = await setup();
    // Without credentials the server refuses, as a code host does for an anonymous push.
    commit(local, 'c.txt', 'local');
    await expect(remoteGit(local, 'origin', ['push', 'origin', 'main'], undefined)).rejects.toThrow(ControlError);
    expect(server.requests.some((request) => request.authorized)).toBe(false);

    await remoteGit(local, 'origin', ['push', 'origin', 'refs/heads/main:refs/heads/main'], resolve);
    const sha = publish();
    await remoteGit(local, 'origin', ['fetch', 'origin'], resolve);
    expect(git(local, 'rev-parse', 'refs/remotes/origin/main')).toBe(sha);
    const clone = join(root, 'clone');
    await gitClone(remote, clone, resolve);
    expect(git(clone, 'rev-parse', 'HEAD')).toBe(sha);
    await vi.waitFor(() => expect(server.requests.filter((request) => request.authorized).map((request) => request.user)).toContain('x-access-token'));
    expect(server.requests.filter((request) => request.user !== null).every((request) => request.authorized)).toBe(true);

    for (const repo of [local, clone]) { expect(stored(repo)).not.toContain(TOKEN); expect(stored(repo)).not.toContain('x-access-token'); }
    expect(git(clone, 'remote', 'get-url', 'origin')).toBe(remote);
    // The helper file holds no secret: the token lived only in the environment of the Git commands above.
    const helpers = readdirSync(tmpdir()).filter((name) => name.startsWith('aiws-git-')).map((name) => join(tmpdir(), name, 'askpass.sh')).filter((file) => existsSync(file));
    expect(helpers.length).toBeGreaterThan(0);
    for (const file of helpers) expect(readFileSync(file, 'utf8')).not.toContain(TOKEN);
  });

  it('fetch the base branch of a new task with the credentials synchronous Git already has', async () => {
    const { local, publish, auth } = await setup();
    const sha = publish();
    expect(latestBaseRef(local, 'main')).toBe('refs/heads/main');
    expect(git(local, 'rev-parse', 'main')).not.toBe(sha);
    const lookup = vi.fn(() => auth);
    expect(latestBaseRef(local, 'main', lookup)).toBe('refs/heads/main');
    expect(lookup).toHaveBeenCalledWith(git(local, 'remote', 'get-url', 'origin'));
    expect(git(local, 'rev-parse', 'main')).toBe(sha);
    expect(stored(local)).not.toContain(TOKEN);
  });

  it('are answered only for the URL the command talks to', async () => {
    const { local, server, auth } = await setup();
    commit(local, 'c.txt', 'local');
    // A redirect or a rewritten URL to another server gets nothing.
    const elsewhere = { ...auth, url: auth.url.replace('127.0.0.1', 'localhost') };
    await expect(gitAsync(local, ['push', 'origin', 'main'], undefined, elsewhere)).rejects.toThrow(ControlError);
    expect(server.requests.some((request) => request.authorized)).toBe(false);
  });

  it('leave a credential helper the user configured in charge, but never one the repository configures', async () => {
    const helperAccount = { username: 'helper-user', password: 'helper-secret' };
    const { root, local, remote, server, resolve } = await setup([ACCOUNT, helperAccount]);
    const store = join(root, 'credentials');
    writeFileSync(store, `${remote.replace('http://', `http://${helperAccount.username}:${helperAccount.password}@`).replace(/\/app\.git$/, '')}\n`);
    // A helper in the repository's own .git/config (an agent can write it) is not run: the service's token is used.
    const planted = join(root, 'planted-helper-ran');
    git(local, 'config', 'credential.helper', `!f() { echo ran > '${planted.replace(/\\/g, '/')}'; }; f`);
    commit(local, 'c.txt', 'local');
    await remoteGit(local, 'origin', ['push', 'origin', 'main'], resolve);
    expect(existsSync(planted)).toBe(false);
    expect(server.requests.some((request) => request.user === 'x-access-token')).toBe(true);
    // The user's own (global) helper answers instead of the token.
    git(local, 'config', '--global', 'credential.helper', `store --file=${store.replace(/\\/g, '/')}`);
    try {
      commit(local, 'd.txt', 'local');
      server.requests.length = 0;
      await remoteGit(local, 'origin', ['push', 'origin', 'main'], resolve);
      await vi.waitFor(() => expect(server.requests.filter((request) => request.authorized).map((request) => request.user)).toContain('helper-user'));
      expect(server.requests.some((request) => request.user === 'x-access-token')).toBe(false);
      expect(readFileSync(store, 'utf8')).not.toContain(TOKEN);
      expect(existsSync(planted)).toBe(false);
    } finally { git(local, 'config', '--global', '--unset-all', 'credential.helper'); }
  });

  it('never show the token in errors', async () => {
    const { local, auth } = await setup();
    // Git repeats the unknown argument, here the token itself, in its error.
    const error = await gitAsync(local, ['checkout', TOKEN], undefined, auth).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(ControlError);
    expect((error as Error).message).toContain('[REDACTED]');
    expect((error as Error).message).not.toContain(TOKEN);
    const wrong = await gitAsync(local, ['push', 'origin', 'main'], undefined, { ...auth, password: 'wrong-secret-value' }).catch((caught: Error) => caught);
    expect((wrong as Error).message).not.toContain('wrong-secret-value');
  });
});

describe('code host Git credentials', () => {
  const remote = 'https://forge.test/acme/app.git';
  function forge(gitCredentials?: (repository: string) => Promise<GitCredentials | undefined>): CodeHostProvider {
    return { id: 'forge', name: 'Forge', repositories: { fromRemote: (url) => /^https:\/\/forge\.test\/([^/]+\/[^/.]+)(?:\.git)?$/.exec(url)?.[1] ?? null, detect: async () => ({ repository: 'acme/app' }) },
      identity: { status: async () => ({ authenticated: true, source: 'test', scopes: [], missing: [] }), ...(gitCredentials ? { gitCredentials } : {}) } };
  }

  it('come from the host the remote URL belongs to', async () => {
    const credentials = vi.fn(async (repository: string) => ({ username: 'bot', password: `${repository}-token` }));
    const hosts = new CodeHosts(() => true); hosts.register('forge-plugin', forge(credentials));
    expect(await hosts.gitAuth(remote)).toEqual({ url: 'https://forge.test', username: 'bot', password: 'acme/app-token' });
    expect(credentials).toHaveBeenCalledWith('acme/app');
    expect(await hosts.gitAuth('https://elsewhere.test/acme/app.git')).toBeUndefined();
    expect(await hosts.gitAuth('git@forge.test:acme/app.git')).toBeUndefined();
    expect(credentials).toHaveBeenCalledTimes(1);
    const without = new CodeHosts(() => true); without.register('forge-plugin', forge());
    expect(await without.gitAuth(remote)).toBeUndefined();
  });

  it('are known to synchronous Git once resolved, and renewed before they expire', async () => {
    let expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    const credentials = vi.fn(async () => ({ username: 'bot', password: 'first', expiresAt }));
    const hosts = new CodeHosts(() => true); const remove = hosts.register('forge-plugin', forge(credentials));
    // The first synchronous lookup has nothing yet; it resolves them in the background for the next command.
    expect(hosts.cachedGitAuth(remote)).toBeUndefined();
    await vi.waitFor(() => expect(hosts.cachedGitAuth(remote)).toMatchObject({ password: 'first' }));
    expect(credentials).toHaveBeenCalledTimes(1);
    // Credentials about to expire are not handed out; new ones are asked for.
    expiresAt = new Date(Date.now() + 10_000).toISOString(); await hosts.gitAuth(remote);
    credentials.mockImplementation(async () => ({ username: 'bot', password: 'second', expiresAt: new Date(Date.now() + 3_600_000).toISOString() }));
    expect(hosts.cachedGitAuth(remote)).toBeUndefined();
    await vi.waitFor(() => expect(hosts.cachedGitAuth(remote)).toMatchObject({ password: 'second' }));
    // A host that is gone leaves nothing behind.
    remove();
    expect(hosts.cachedGitAuth(remote)).toBeUndefined();
  });

  it('report a host that cannot give them without leaking anything', async () => {
    const hosts = new CodeHosts(() => true);
    hosts.register('forge-plugin', forge(async () => { throw new Error('The app installation was removed.'); }));
    await expect(hosts.gitAuth(remote)).rejects.toThrow('Forge could not give Git its credentials: The app installation was removed.');
  });

  it('come from the GitHub service token only', async () => {
    const service = githubCodeHost(new ControlGitHub(TOKEN), TOKEN);
    expect(await service.identity!.gitCredentials!('acme/app')).toEqual({ username: 'x-access-token', password: TOKEN });
    const hosts = new CodeHosts(() => true); hosts.register('aiws.github', service);
    expect(await hosts.gitAuth('https://github.com/acme/app.git')).toEqual({ url: 'https://github.com', username: 'x-access-token', password: TOKEN });
    expect(await hosts.gitAuth('git@github.com:acme/app.git')).toBeUndefined();
    // A desktop signed in with gh keeps its own credential helper.
    expect(githubCodeHost(new ControlGitHub(undefined)).identity!.gitCredentials).toBeUndefined();
    expect(await new ControlGitHub(TOKEN).gitAuth('https://gitlab.com/acme/app.git')).toBeUndefined();
  });
});

describe('the service', () => {
  /** A project whose origin is the served repository, with a code host plugin that has credentials for it. */
  async function serviceSetup() {
    const context = await setup();
    const fromRemote = (url: string) => url === context.remote ? 'acme/app' : null;
    const credentials = vi.fn(async () => ACCOUNT);
    const service = new ControlService({ dataDir: join(context.root, 'data'), history: { codexHome: join(context.root, 'codex'), claudeHome: join(context.root, 'claude') }, liveSessions: { evidence: async () => ({ processes: [], owners: {} }) } }); services.push(service);
    service.codeHosts.register('test.forge', { id: 'forge', name: 'Forge', repositories: { fromRemote, detect: async () => ({ repository: 'acme/app' }) },
      identity: { status: async () => ({ authenticated: true, source: 'test', scopes: [], missing: [] }), gitCredentials: credentials } });
    service.updateSettings({ autoSyncSeconds: 0, taskMergeMode: 'branch' });
    const project = service.createProject({ name: 'App', repositoryPath: context.local, useWorktree: true, mainBranch: 'main', defaultBranch: 'main' });
    return { ...context, service, project, credentials };
  }

  it('pushes, fetches and pulls from the Git panel with the code host credentials', async () => {
    const { local, server, service, project, publish } = await serviceSetup();
    commit(local, 'c.txt', 'local');
    expect(await service.gitCommand(project.id, 'push', {})).toEqual({ message: 'Pushed main to origin.' });
    const sha = publish();
    await service.gitCommand(project.id, 'fetch', {});
    expect(git(local, 'rev-parse', 'refs/remotes/origin/main')).toBe(sha);
    await service.gitCommand(project.id, 'pull', {});
    expect(git(local, 'rev-parse', 'HEAD')).toBe(sha);
    await vi.waitFor(() => expect(server.requests.some((request) => request.authorized && request.user === 'x-access-token')).toBe(true));
    expect(stored(local)).not.toContain(TOKEN);
    expect(JSON.stringify(service.snapshot())).not.toContain(TOKEN);
  });

  it('starts a task from the base branch fetched with the code host credentials', async () => {
    const { local, service, project, publish, credentials } = await serviceSetup();
    const sha = publish();
    // The project's credentials were resolved when it was added, so the synchronous fetch at the task start has them.
    await vi.waitFor(() => expect(credentials).toHaveBeenCalled());
    const task = service.createTask({ projectId: project.id, title: 'Base', provider: 'command', command: { executable: process.execPath, args: ['-e', ''] } });
    service.startTask(task.id);
    const tree = service.task(task.id).worktree!;
    expect(git(tree.path, 'rev-parse', 'HEAD')).toBe(sha);
    expect(git(local, 'rev-parse', 'refs/remotes/origin/main')).toBe(sha);
    await vi.waitFor(() => expect(service.task(task.id).status).not.toBe('running'), { timeout: 15_000 });
  }, 30_000);
});

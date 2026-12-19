import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gitAuthFor, gitClone } from '../git.js';
import { cloneFolderName, cloneSource, ProjectCloner } from '../project-clone.js';
import { ControlService } from '../service.js';
import { startControlServer } from '../server.js';
import { listRepositories } from '../../plugins/github/projects.js';
import { GitHubApi } from '../../plugins/github/api.js';
import { createProgram } from '../../cli/program.js';
import type { CodeHostProvider, CodeHostRepository } from '../code-hosts.js';
import { ControlError } from '../types.js';
import { removeTempRoot } from './helpers/temp-root.js';
import { startGitHttpServer, type GitHttpServer } from './helpers/git-http-server.js';

const TOKEN = 'ghs_clone0123456789abcdefTOKEN';
const ACCOUNT = { username: 'x-access-token', password: TOKEN };
const roots: string[] = [], servers: GitHttpServer[] = [], services: ControlService[] = [];
let home = '';
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// The machine's own Git configuration (a credential manager, gh) stays out, as on a server image without helpers.
const saved = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM };
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'aiws-project-clone-home-'));
  writeFileSync(join(home, 'gitconfig'), ''); process.env.GIT_CONFIG_GLOBAL = join(home, 'gitconfig'); process.env.GIT_CONFIG_NOSYSTEM = '1';
});
afterAll(async () => {
  await removeTempRoot(home);
  if (saved.global === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved.global;
  if (saved.nosystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = saved.nosystem;
});
afterEach(async () => {
  writeFileSync(join(home, 'gitconfig'), '');
  await Promise.all(services.splice(0).map((service) => service.close()));
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const root of roots.splice(0)) await removeTempRoot(root);
});

/** A code host that recognises the test server's repositories and gives Git `credentials` for them. */
function testHost(serverUrl: string, credentials: () => Promise<{ username: string; password: string } | undefined>, list?: () => Promise<CodeHostRepository[]>): CodeHostProvider {
  return { id: 'forge', name: 'Forge',
    repositories: { fromRemote: (url) => url.startsWith(`${serverUrl}/`) ? url.slice(serverUrl.length + 1).replace(/\.git$/, '') : null, detect: async () => ({ repository: 'app' }), ...(list ? { list } : {}) },
    identity: { status: async () => ({ authenticated: true, source: 'test', scopes: [], missing: [] }), gitCredentials: vi.fn(credentials) } };
}

/** A served repository `app.git` whose HEAD is `branch`, behind a server that wants `accounts`, and a service with the test code host. */
async function setup(options: { branch?: string; empty?: boolean; credentials?: () => Promise<{ username: string; password: string } | undefined> } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'aiws-project-clone-')); roots.push(root);
  const served = join(root, 'served'), bare = join(served, 'app.git'), seed = join(root, 'seed'), branch = options.branch ?? 'main';
  mkdirSync(served); git(root, 'init', '--bare', '-b', branch, bare);
  if (!options.empty) {
    git(root, 'init', '-b', branch, seed); git(seed, 'config', 'user.name', 'Test'); git(seed, 'config', 'user.email', 'test@localhost');
    writeFileSync(join(seed, 'a.txt'), '1'); git(seed, 'add', '.'); git(seed, 'commit', '-m', 'First'); git(seed, 'push', bare, branch);
  }
  const server = await startGitHttpServer(served, [ACCOUNT]); servers.push(server);
  const projectsRoot = join(root, 'projects');
  const service = new ControlService({ dataDir: join(root, 'data'), projectsRoot, history: { codexHome: join(root, 'codex'), claudeHome: join(root, 'claude') }, liveSessions: { evidence: async () => ({ processes: [], owners: {} }) } }); services.push(service);
  const host = testHost(server.url, options.credentials ?? (async () => ACCOUNT));
  service.codeHosts.register('test.forge', host);
  return { root, bare, server, service, host, projectsRoot, url: `${server.url}/app.git` };
}
const folders = (path: string) => existsSync(path) ? readdirSync(path) : [];

describe('Clone URLs', () => {
  it('accept HTTPS (HTTP only on this computer) and suggest the repository name as the folder', () => {
    expect(cloneSource('https://github.com/acme/app.git')).toEqual({ url: 'https://github.com/acme/app.git', name: 'app' });
    expect(cloneSource('  https://git.example.com:8443/group/sub/My%20Service  ')).toEqual({ url: 'https://git.example.com:8443/group/sub/My%20Service', name: 'My-Service' });
    expect(cloneSource('http://127.0.0.1:4000/app.git').name).toBe('app');
    expect(cloneSource('https://example.com/acme/con.git').name).toBe('con-repository');
    expect(cloneSource('https://example.com/acme/.hidden.git').name).toBe('hidden');
    expect(cloneSource('https://example.com/acme/...git').name).toBe('repository');
  });

  it('refuse other transports, credentials in the URL and anything Git could read as an option', () => {
    for (const url of ['http://github.com/acme/app.git', 'https://user@github.com/acme/app.git', 'https://x:secret@github.com/acme/app.git', 'git@github.com:acme/app.git',
      'ssh://git@github.com/acme/app.git', 'file:///srv/app.git', '/srv/app.git', 'ext::sh -c touch% /tmp/pwned', '--upload-pack=touch /tmp/pwned', '-uhttps://github.com/a/b',
      'https://github.com/acme/app.git --upload-pack=x', 'https://github.com/acme/app.git\n--upload-pack=x', 'https://github.com/acme/a\tb.git', 'https://github.com\\acme\\app', 'https://github.com/acme/app.git?x=1', 'https://github.com/acme/app.git#main',
      'https://github.com/', 'https://github.com', 'javascript:alert(1)', '', '   '])
      expect(() => cloneSource(url), JSON.stringify(url)).toThrow(ControlError);
    expect(() => cloneSource(42)).toThrow('clone.url is required.');
    expect(() => cloneSource(`https://github.com/${'a'.repeat(2_100)}`)).toThrow(ControlError);
  });

  it('take a chosen folder name only as one plain folder', () => {
    expect(cloneFolderName('my-app_2.0', true)).toBe('my-app_2.0');
    for (const name of ['', '../escape', '..', '.', 'a/b', 'a\\b', '.git', '-rf', 'name.', 'NUL', 'com1.txt', 'with space', 'a'.repeat(101), 'C:', 'ü'])
      expect(() => cloneFolderName(name, true), name).toThrow(ControlError);
    expect(cloneFolderName('../../etc/passwd')).toBe('etc-passwd');
    expect(cloneFolderName('')).toBe('repository');
  });

  it('go only into a new direct folder of the projects root', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiws-project-clone-target-')); roots.push(root);
    const projects = join(root, 'nested', 'projects'), cloner = new ProjectCloner(() => projects, undefined);
    const first = cloner.claim('app', false);
    expect(dirname(first)).toBe(realpathSync.native(projects));
    // The folder is made when it is claimed, so a second clone of the same name gets another one.
    expect(readdirSync(first)).toEqual([]);
    expect(cloner.claim('app', false)).toBe(join(dirname(first), 'app-2'));
    expect(() => cloner.claim('app', true)).toThrow(/already exists/);
    expect(() => cloner.claim('../app', false)).toThrow('inside the projects root');
  });

  it('are never cloned through another protocol, even when Git configuration rewrites the URL', async () => {
    const { root, bare, url } = await setup();
    await expect(gitClone('file:///srv/app.git', join(root, 'file'), undefined)).rejects.toThrow(ControlError);
    await expect(gitClone('ext::sh -c id', join(root, 'ext'), undefined)).rejects.toThrow(ControlError);
    // A rewrite to the file transport (insteadOf) is refused by the protocol allow list.
    writeFileSync(join(home, 'gitconfig'), `[url "file://${bare.replace(/\\/g, '/')}"]\n\tinsteadOf = ${url}\n`);
    await expect(gitClone(url, join(root, 'rewritten'), async (remote) => gitAuthFor(remote, ACCOUNT))).rejects.toThrow(/not allowed|unsupported/i);
    expect(existsSync(join(root, 'rewritten'))).toBe(false);
  });
});

describe('Projects cloned from a URL', () => {
  it('clone with the code host credentials into the projects root and store no token', async () => {
    const { service, server, host, projectsRoot, url } = await setup();
    const project = await service.cloneProject({ name: 'App', clone: { url } });
    expect(project.repositoryPath).toBe(join(projectsRoot, 'app'));
    expect(project).toMatchObject({ name: 'App', mainBranch: 'main', defaultBranch: 'main', useWorktree: true, connection: null });
    expect(readFileSync(join(project.repositoryPath, 'a.txt'), 'utf8')).toBe('1');
    expect(git(project.repositoryPath, 'remote', 'get-url', 'origin')).toBe(url);
    expect(host.identity!.gitCredentials).toHaveBeenCalledWith('app');
    expect(server.requests.some((request) => request.authorized && request.user === 'x-access-token')).toBe(true);
    expect(readFileSync(join(project.repositoryPath, '.git', 'config'), 'utf8')).not.toContain(TOKEN);
    expect(JSON.stringify(service.snapshot())).not.toContain(TOKEN);
    expect(service.snapshot().events.some((event) => event.type === 'project.clone' && event.message.includes(url))).toBe(true);
    // A second clone of the same repository gets its own folder.
    expect((await service.cloneProject({ name: 'App again', clone: { url } })).repositoryPath).toBe(join(projectsRoot, 'app-2'));
    expect((await service.cloneProject({ name: 'Named', clone: { url, folder: 'named' } })).repositoryPath).toBe(join(projectsRoot, 'named'));
    await expect(service.cloneProject({ name: 'Named', clone: { url, folder: 'named' } })).rejects.toThrow(/already exists/);
  }, 60_000);

  it('take the branch the repository HEAD names as main and default branch', async () => {
    const { service, url } = await setup({ branch: 'trunk' });
    expect(await service.cloneProject({ name: 'Trunk', clone: { url } })).toMatchObject({ mainBranch: 'trunk', defaultBranch: 'trunk', useWorktree: true });
    expect(await service.cloneProject({ name: 'Chosen', defaultBranch: 'release', useWorktree: false, clone: { url } })).toMatchObject({ defaultBranch: 'release', useWorktree: false });
  }, 60_000);

  it('add an empty repository without worktrees', async () => {
    const { service, url } = await setup({ empty: true });
    expect(await service.cloneProject({ name: 'Empty', clone: { url } })).toMatchObject({ useWorktree: false, defaultBranch: 'main' });
  }, 30_000);

  it('report a refused clone without credentials and leave no folder behind', async () => {
    const wrong = await setup({ credentials: async () => ({ username: 'x-access-token', password: 'wrong-secret-password' }) });
    const error = await wrong.service.cloneProject({ name: 'App', clone: { url: wrong.url } }).catch((failure: Error) => failure);
    expect(error).toBeInstanceOf(ControlError);
    expect((error as Error).message).toContain(`Could not clone ${wrong.url}.`);
    expect((error as Error).message).toContain('code host');
    expect((error as Error).message).not.toContain('wrong-secret-password');
    expect(folders(wrong.projectsRoot)).toEqual([]);
    expect(wrong.service.snapshot().projects).toHaveLength(0);

    const anonymous = await setup({ credentials: async () => undefined });
    await expect(anonymous.service.cloneProject({ name: 'App', clone: { url: anonymous.url } })).rejects.toThrow(/Could not clone/);
    expect(folders(anonymous.projectsRoot)).toEqual([]);
  }, 60_000);

  it('remove after a failed clone only the folder the clone made, never one made by someone else', async () => {
    let theirs: string | undefined;
    const wrong = await setup({ credentials: async () => {
      // Another process tries to take the clone's folder while Git starts: the clone made it already, so it cannot.
      const target = join(wrong.projectsRoot, 'app-2');
      try { mkdirSync(target); writeFileSync(join(target, 'theirs.txt'), 'keep'); theirs = target; } catch { /* The folder is the clone's own. */ }
      return { username: 'x-access-token', password: 'wrong-secret-password' };
    } });
    // A folder that was there before is skipped and kept.
    mkdirSync(join(wrong.projectsRoot, 'app'), { recursive: true }); writeFileSync(join(wrong.projectsRoot, 'app', 'keep.txt'), 'keep');
    await expect(wrong.service.cloneProject({ name: 'App', clone: { url: wrong.url } })).rejects.toThrow(/Could not clone/);
    expect(theirs).toBeUndefined();
    expect(folders(wrong.projectsRoot)).toEqual(['app']);
    expect(readFileSync(join(wrong.projectsRoot, 'app', 'keep.txt'), 'utf8')).toBe('keep');
    await expect(wrong.service.cloneProject({ name: 'App', clone: { url: wrong.url, folder: 'app' } })).rejects.toThrow(/already exists/);
    expect(readFileSync(join(wrong.projectsRoot, 'app', 'keep.txt'), 'utf8')).toBe('keep');
  }, 60_000);

  it('validate the request before cloning and remove the clone when the project is refused', async () => {
    const { service, server, projectsRoot, url } = await setup();
    await expect(service.cloneProject({ name: ' ', clone: { url } })).rejects.toThrow('Project name is required.');
    await expect(service.cloneProject({ name: 'App', repositoryPath: projectsRoot, clone: { url } })).rejects.toThrow('either repositoryPath or clone');
    await expect(service.cloneProject({ name: 'App', clone: { url: 'file:///etc' } })).rejects.toThrow(ControlError);
    await expect(service.cloneProject({ name: 'App', clone: { url, folder: '../outside' } })).rejects.toThrow('clone.folder');
    await expect(service.cloneProject({ name: 'App', clone: 'https://example.com/a.git' })).rejects.toThrow('clone must be a JSON object.');
    expect(server.requests).toHaveLength(0);
    await expect(service.cloneProject({ name: 'App', maxConcurrent: 99, clone: { url } })).rejects.toThrow('maxConcurrent');
    expect(folders(projectsRoot)).toEqual([]);
    expect(service.snapshot().projects).toHaveLength(0);
  }, 30_000);
});

describe('Repositories to clone', () => {
  it('come from the hosts that list them, with HTTPS clone URLs only', async () => {
    const { service, server } = await setup();
    service.codeHosts.register('test.list', { ...testHost(server.url, async () => ACCOUNT, async () => [{ repository: 'acme/app', url: 'https://forge.test/acme/app.git', private: true }, { repository: 'acme/ssh', url: 'git@forge.test:acme/ssh.git' }, { repository: '', url: 'https://forge.test/x.git' }]), id: 'lister', name: 'Lister' });
    expect(service.codeHosts.info().find((host) => host.id === 'lister')).toMatchObject({ listsRepositories: true });
    expect(service.codeHosts.info().find((host) => host.id === 'forge')?.listsRepositories).toBeUndefined();
    expect(await service.codeHostRepositories('lister')).toEqual([{ repository: 'acme/app', url: 'https://forge.test/acme/app.git', private: true }]);
    await expect(service.codeHostRepositories('forge')).rejects.toThrow('Forge cannot list repositories.');
    await expect(service.codeHostRepositories('missing')).rejects.toMatchObject({ statusCode: 404 });
  }, 30_000);

  it('on GitHub are the repositories the token reaches, page by page', async () => {
    const pages = [Array.from({ length: 100 }, (_, index) => ({ full_name: `acme/r${index}`, clone_url: `https://github.com/acme/r${index}.git`, private: index === 0 })), [{ full_name: 'acme/last', clone_url: 'https://github.com/acme/last.git' }, { full_name: '../bad', clone_url: 'https://github.com/x.git' }, { full_name: 'acme/evil', clone_url: 'https://evil.test/acme/evil.git' }]];
    const request = vi.fn(async (url: string | URL | Request) => new Response(JSON.stringify(pages[Number(new URL(String(url)).searchParams.get('page')) - 1] ?? []), { status: 200 }));
    const listed = await listRepositories(new GitHubApi('token', request as typeof fetch));
    expect(listed).toHaveLength(101);
    expect(listed[0]).toEqual({ repository: 'acme/r0', url: 'https://github.com/acme/r0.git', private: true });
    expect(listed.at(-1)).toEqual({ repository: 'acme/last', url: 'https://github.com/acme/last.git', private: false });
    expect(request).toHaveBeenCalledTimes(2);
    expect(String(request.mock.calls[0]![0])).toContain('user/repos?affiliation=owner,collaborator,organization_member');
  });
});

describe('Clone from the API and the CLI', () => {
  it('aiws control projects create --clone adds the project through a running service', async () => {
    const { root, server, url } = await setup();
    vi.stubEnv('AIWS_CONTROL_TOKEN', '');
    const running = await startControlServer({ port: 0, dataDir: join(root, 'cli-data'), projectsRoot: join(root, 'cli-projects'), signIn: null, history: { codexHome: join(root, 'codex'), claudeHome: join(root, 'claude') } });
    try {
      running.service.codeHosts.register('test.forge', testHost(server.url, async () => ACCOUNT));
      let printed = ''; const write = vi.spyOn(process.stdout, 'write').mockImplementation((value) => { printed += String(value); return true; });
      const run = async (...args: string[]) => { printed = ''; await createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', '--url', running.url, ...args]); return JSON.parse(printed); };
      try {
        const project = await run('projects', 'create', 'App', '--clone', url, '--folder', 'cli-app');
        expect(project.repositoryPath).toBe(join(root, 'cli-projects', 'cli-app'));
        expect(running.service.snapshot().projects.map((item) => item.name)).toEqual(['App']);
        await expect(run('projects', 'create', 'Both', '--clone', url, '--path', root)).rejects.toThrow('Give either --path or --clone.');
        await expect(run('projects', 'create', 'Bad', '--clone', 'file:///etc')).rejects.toThrow(/HTTPS URL/);
        // The HTTP API reports a refused clone as JSON, without the token.
        const response = await fetch(`${running.url}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Missing', clone: { url: `${server.url}/missing.git` } }) });
        expect(response.status).toBeGreaterThanOrEqual(400);
        const body = await response.text();
        expect(body).toContain('Could not clone');
        expect(body).not.toContain(TOKEN);
      } finally { write.mockRestore(); }
    } finally { await running.close(); vi.unstubAllEnvs(); }
  }, 60_000);
});

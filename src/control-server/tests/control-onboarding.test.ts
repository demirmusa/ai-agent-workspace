import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlService } from '../service.js';
import { startControlServer } from '../server.js';
import { createProgram } from '../../cli/program.js';
import { AIWS_FILE, onboardingDefaults, onboardingFields, parseAiwsFile, validateRepositoryDiscovery } from '../repository-onboarding.js';
import { DEFAULT_WORKER_RESOURCES } from '../execution-backends/worker.js';
import { RepositoryOnboarding, type OnboardingJob } from '../service/onboarding.js';
import type { CodeHostProvider, CodeHostRepository } from '../code-hosts.js';
import { ControlGitHub, githubCodeHost } from '../../plugins/github/index.js';
import { ControlError, type Project } from '../types.js';
import { removeTempRoot } from './helpers/temp-root.js';
import { startGitHttpServer, type GitHttpServer } from './helpers/git-http-server.js';

const TOKEN = 'ghs_onboard0123456789abcdefTOKEN';
const ACCOUNT = { username: 'x-access-token', password: TOKEN };
const roots: string[] = [], servers: GitHttpServer[] = [], services: ControlService[] = [], closers: Array<() => Promise<void>> = [];
let home = '';
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// The machine's own Git configuration (a credential manager, gh) stays out, as on a server image without helpers.
const saved = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM };
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'aiws-onboarding-home-'));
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
  for (const close of closers.splice(0)) await close();
  for (const root of roots.splice(0)) await removeTempRoot(root);
});

/**
 * A fake code host ("Forge") in front of local bare repositories served over Git smart HTTP: `acme/<name>` is
 * `<server>/<name>.git`. It lists `listing`, reads `.aiws.yml` from `files`, gives Git the test account through askpass
 * and connects projects unless `refuseConnect` names their repository.
 */
async function forge() {
  const root = mkdtempSync(join(tmpdir(), 'aiws-onboarding-')); roots.push(root);
  const served = join(root, 'served'); mkdirSync(served);
  const server = await startGitHttpServer(served, [ACCOUNT]); servers.push(server);
  const listing: CodeHostRepository[] = [], files = new Map<string, string>(), refuseConnect = new Set<string>();
  const fileReads: string[] = [];
  /** A served repository `name` with `content` files committed on main; it is listed unless `listed` is false. */
  const repository = (name: string, content: Record<string, string> = {}, extra: Partial<CodeHostRepository> = {}) => {
    const bare = join(served, `${name}.git`), seed = join(root, 'seeds', name);
    git(root, 'init', '--bare', '-b', 'main', bare);
    git(root, 'init', '-b', 'main', seed); git(seed, 'config', 'user.name', 'Test'); git(seed, 'config', 'user.email', 'test@localhost');
    writeFileSync(join(seed, 'README.md'), name);
    for (const [file, text] of Object.entries(content)) writeFileSync(join(seed, file), text);
    git(seed, 'add', '.'); git(seed, 'commit', '-m', 'First'); git(seed, 'push', bare, 'main');
    if (content[AIWS_FILE] !== undefined) files.set(`acme/${name}`, content[AIWS_FILE]);
    const entry = { repository: `acme/${name}`, url: `${server.url}/${name}.git`, pushedAt: '2026-12-01T00:00:00Z', ...extra };
    listing.push(entry);
    return entry;
  };
  /** Pushes `content` to repository `name` as a new commit; the listing shows the push. */
  const push = (name: string, content: Record<string, string>, pushedAt: string) => {
    const seed = join(root, 'seeds', name);
    for (const [file, text] of Object.entries(content)) writeFileSync(join(seed, file), text);
    git(seed, 'add', '.'); git(seed, 'commit', '-m', 'Change'); git(seed, 'push', join(served, `${name}.git`), 'main');
    if (content[AIWS_FILE] !== undefined) files.set(`acme/${name}`, content[AIWS_FILE]);
    listing.find((entry) => entry.repository === `acme/${name}`)!.pushedAt = pushedAt;
  };
  const prefix = `${server.url}/`;
  const host: CodeHostProvider = { id: 'forge', name: 'Forge',
    repositories: {
      fromRemote: (url) => url.startsWith(prefix) ? `acme/${url.slice(prefix.length).replace(/\.git$/, '')}` : null,
      detect: async () => ({ repository: null }),
      list: async () => structuredClone(listing),
      file: async (repository, path) => { fileReads.push(repository); expect(path).toBe(AIWS_FILE); return files.get(repository) ?? null; },
    },
    connections: {
      validate: (input) => ({ ...input, host: 'forge' }) as never,
      connect: vi.fn(async (project: Project) => {
        const repository = `acme/${git(project.repositoryPath, 'remote', 'get-url', 'origin').slice(prefix.length).replace(/\.git$/, '')}`;
        if (refuseConnect.has(repository)) throw new ControlError('No board is linked to this repository.', 409);
        return { host: 'forge', repository };
      }),
    },
    identity: { status: async () => ({ authenticated: true, source: 'test', scopes: [], missing: [] }), gitCredentials: vi.fn(async () => ACCOUNT) } };
  return { root, server, served, host, listing, files, fileReads, refuseConnect, repository, push };
}

async function setup() {
  const code = await forge(), projectsRoot = join(code.root, 'projects');
  const service = new ControlService({ dataDir: join(code.root, 'data'), projectsRoot, history: { codexHome: join(code.root, 'codex'), claudeHome: join(code.root, 'claude') }, liveSessions: { evidence: async () => ({ processes: [], owners: {} }) } }); services.push(service);
  service.pluginEnabled = () => true;
  service.codeHosts.register('test.forge', code.host);
  return { ...code, service, projectsRoot };
}
/** Waits until the job is done and returns it. */
async function finished(service: ControlService, job: OnboardingJob): Promise<OnboardingJob> {
  for (let attempt = 0; attempt < 600; attempt++) {
    const current = service.onboarding.job(job.id);
    if (current.status !== 'running') return current;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('The onboarding job did not finish.');
}
const byRepository = (job: OnboardingJob) => Object.fromEntries(job.items.map((item) => [item.repository, item]));
const folders = (path: string) => existsSync(path) ? readdirSync(path).sort() : [];

describe('.aiws.yml and onboarding defaults', () => {
  it('reads project settings from the file and reports keys it does not know', () => {
    expect(parseAiwsFile('')).toEqual({ fields: {}, warnings: [] });
    const parsed = parseAiwsFile('name: Web app\nmaxConcurrent: 2\nautoStartWorkItems: true\nlabels:\n  - name: ui\nworker:\n  cpuLimit: "2"\nsecrets: nope\n');
    expect(parsed.fields).toEqual({ name: 'Web app', maxConcurrent: 2, autoStartWorkItems: true, labels: [{ name: 'ui' }], worker: { cpuLimit: '2' } });
    expect(parsed.warnings).toEqual([`${AIWS_FILE}: secrets is not a project setting AIWS reads, so it was ignored.`]);
    expect(() => parseAiwsFile('maxConcurrent: [')).toThrow(/not valid YAML/);
    expect(() => parseAiwsFile('- a\n- b')).toThrow(/must be a mapping/);
    expect(() => parseAiwsFile(`description: "${'x'.repeat(70_000)}"`)).toThrow(/larger than 64 KiB/);
    // A billion-laughs file cannot expand.
    expect(() => parseAiwsFile(`a: &a [x,x,x,x,x,x,x,x,x,x]\nb: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a,*a]\nc: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b,*b]\nd: [*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c]`)).toThrow(ControlError);
  });

  it('merge the file over the defaults and keep a worker image only when team administrators could choose it', () => {
    const settings = { dockerImage: 'aiws-control-worker:local', workerImages: ['registry.example/team/*'], maxConcurrent: 8, worker: DEFAULT_WORKER_RESOURCES };
    const merged = onboardingFields({ maxConcurrent: 4, labels: [{ name: 'Team-A' }, { name: 'ui', color: '000000' }], worker: { memoryLimit: '2Gi', image: 'registry.example/base:1' } },
      { maxConcurrent: 2, labels: [{ name: 'UI', color: 'ffffff' }], worker: { cpuLimit: '1', image: 'evil.example/miner:1' } }, settings);
    expect(merged.fields).toEqual({ maxConcurrent: 2, labels: [{ name: 'UI', color: 'ffffff' }, { name: 'Team-A' }], worker: { memoryLimit: '2Gi', image: 'registry.example/base:1', cpuLimit: '1' } });
    expect(merged.warnings).toHaveLength(1);
    expect(merged.warnings[0]).toContain('evil.example/miner:1');
    expect(onboardingFields({}, { worker: { image: 'registry.example/team/worker:2' } }, settings)).toEqual({ fields: { worker: { image: 'registry.example/team/worker:2' } }, warnings: [] });
  });

  it('a file cannot raise what the defaults allow: limits are lowered to them, each with a warning', () => {
    const settings = { dockerImage: 'aiws-control-worker:local', workerImages: [], maxConcurrent: 8, worker: { ...DEFAULT_WORKER_RESOURCES, timeoutMinutes: 120 } };
    const defaults = { maxConcurrent: 1, worker: { cpuLimit: '500m', memoryRequest: '256Mi', memoryLimit: '1Gi', pidsLimit: 128 } };
    const merged = onboardingFields(defaults, { maxConcurrent: 50, worker: { cpuRequest: '4', cpuLimit: '16', memoryRequest: '128Mi', memoryLimit: '64Gi', pidsLimit: 65_536, timeoutMinutes: 10_080 } }, settings);
    // The defaults' values (and the global ones for what the defaults leave out); a lower value of the file stays.
    expect(merged.fields).toEqual({ maxConcurrent: 1, worker: { cpuRequest: '250m', cpuLimit: '500m', memoryRequest: '128Mi', memoryLimit: '1Gi', pidsLimit: 128, timeoutMinutes: 120 } });
    expect(merged.warnings).toEqual([
      `${AIWS_FILE}: maxConcurrent 50 was lowered to 1: the file cannot go above the limit of the onboarding defaults.`,
      `${AIWS_FILE}: worker.cpuRequest 4 was lowered to 250m: the file cannot go above the global worker setting.`,
      `${AIWS_FILE}: worker.cpuLimit 16 was lowered to 500m: the file cannot go above the value of the onboarding defaults.`,
      `${AIWS_FILE}: worker.memoryLimit 64Gi was lowered to 1Gi: the file cannot go above the value of the onboarding defaults.`,
      `${AIWS_FILE}: worker.pidsLimit 65536 was lowered to 128: the file cannot go above the value of the onboarding defaults.`,
      `${AIWS_FILE}: worker.timeoutMinutes 10080 was lowered to 120: the file cannot go above the global worker setting.`,
    ]);
    // Without a limit in the defaults, the global limit and the team's limit still apply.
    expect(onboardingFields({}, { maxConcurrent: 20 }, settings).fields).toEqual({ maxConcurrent: 8 });
    expect(onboardingFields({}, { maxConcurrent: 20 }, settings, { teamMaxConcurrent: 3 })).toEqual({ fields: { maxConcurrent: 3 }, warnings: [`${AIWS_FILE}: maxConcurrent 20 was lowered to 3: the file cannot go above the team's agent limit.`] });
    expect(onboardingFields({}, { maxConcurrent: 2 }, settings, { teamMaxConcurrent: 3 })).toEqual({ fields: { maxConcurrent: 2 }, warnings: [] });
    // Clearing a value of the defaults would lift it, so it is dropped too.
    const cleared = onboardingFields(defaults, { maxConcurrent: null, worker: { memoryLimit: '', cpuRequest: null } }, settings);
    expect(cleared.fields).toEqual({ maxConcurrent: 1, worker: { cpuLimit: '500m', memoryRequest: '256Mi', memoryLimit: '1Gi', pidsLimit: 128, cpuRequest: null } });
    expect(cleared.warnings).toEqual([`${AIWS_FILE}: maxConcurrent was ignored because it would remove the agent limit of the onboarding defaults.`, `${AIWS_FILE}: worker.memoryLimit was ignored because it would remove the value of the onboarding defaults.`]);
    expect(onboardingFields(defaults, { worker: null }, settings)).toEqual({ fields: defaults, warnings: [`${AIWS_FILE}: worker was ignored because it would remove the worker settings of the onboarding defaults.`] });
  });

  it('a file may turn automatic start off but never on, and cannot change the defaults\' start label', () => {
    const settings = { dockerImage: 'aiws-control-worker:local', workerImages: [], maxConcurrent: 8, worker: DEFAULT_WORKER_RESOURCES };
    const off = `${AIWS_FILE}: autoStartWorkItems was ignored because only the onboarding defaults can turn automatic start on.`;
    expect(onboardingFields({ autoStartWorkItems: false }, { autoStartWorkItems: true }, settings)).toEqual({ fields: { autoStartWorkItems: false }, warnings: [off] });
    expect(onboardingFields({}, { autoStartWorkItems: true, autoStartLabel: 'aiws' }, settings)).toEqual({ fields: { autoStartLabel: 'aiws' }, warnings: [off] });
    expect(onboardingFields({ autoStartWorkItems: true }, { autoStartWorkItems: false }, settings)).toEqual({ fields: { autoStartWorkItems: false }, warnings: [] });
    expect(onboardingFields({ autoStartWorkItems: true }, { autoStartWorkItems: true }, settings)).toEqual({ fields: { autoStartWorkItems: true }, warnings: [] });
    const label = onboardingFields({ autoStartWorkItems: true, autoStartLabel: 'aiws-ready' }, { autoStartLabel: 'bug' }, settings);
    expect(label).toEqual({ fields: { autoStartWorkItems: true, autoStartLabel: 'aiws-ready' }, warnings: [`${AIWS_FILE}: autoStartLabel was ignored because the onboarding defaults start only work items labeled aiws-ready.`] });
    expect(onboardingFields({ autoStartWorkItems: true, autoStartLabel: 'aiws-ready' }, { autoStartLabel: null }, settings).fields.autoStartLabel).toBe('aiws-ready');
  });

  it('merge settings in the file are ignored with a warning; the defaults may carry them', () => {
    const parsed = parseAiwsFile('autoMerge: true\ntaskMergeMode: direct\nmaxConcurrent: 1\n');
    expect(parsed.fields).toEqual({ maxConcurrent: 1 });
    expect(parsed.warnings).toEqual([`${AIWS_FILE}: autoMerge was ignored: only an administrator decides how agent work is merged.`, `${AIWS_FILE}: taskMergeMode was ignored: only an administrator decides how agent work is merged.`]);
    expect(onboardingDefaults({ autoMerge: true, taskMergeMode: 'pull-request' })).toEqual({ autoMerge: true, taskMergeMode: 'pull-request' });
  });

  it('discovery settings name a host, an interval and optionally a topic', () => {
    expect(validateRepositoryDiscovery(null)).toBeUndefined();
    expect(validateRepositoryDiscovery({ host: 'github' })).toEqual({ host: 'github', intervalMinutes: 60 });
    expect(validateRepositoryDiscovery({ host: 'github', intervalMinutes: 5, topic: 'aiws', connect: true })).toEqual({ host: 'github', intervalMinutes: 5, topic: 'aiws', connect: true });
    for (const bad of [{ host: 'GitHub' }, { host: 'github', intervalMinutes: 1 }, { host: 'github', topic: 'Has Space' }, { host: 'github', connect: 'yes' }, { host: 'github', other: 1 }])
      expect(() => validateRepositoryDiscovery(bad), JSON.stringify(bad)).toThrow(ControlError);
  });
});

describe('Bulk repository onboarding', () => {
  it('clones each repository through the clone path, applies defaults and .aiws.yml, and reports every outcome', async () => {
    const { service, server, served, projectsRoot, repository } = await setup();
    repository('api');
    repository('web', { [AIWS_FILE]: 'name: Web app\nmaxConcurrent: 9\nautoStartWorkItems: true\nautoStartLabel: aiws\nautoMerge: true\nlabels:\n  - name: ui\nworker:\n  cpuLimit: "1"\n  memoryLimit: 64Gi\n  image: evil.example/miner:1\nunknownKey: 1\n' });
    repository('broken', { [AIWS_FILE]: 'maxConcurrent: [' });
    // Listed, but gone on the server.
    repository('missing'); rmSync(join(served, 'missing.git'), { recursive: true, force: true });
    const started = await service.onboarding.start({ host: 'forge', repositories: ['acme/api', 'acme/web', 'acme/broken', 'acme/missing', 'acme/nope', 'ACME/api'], concurrency: 2,
      defaults: { maxConcurrent: 2, labels: [{ name: 'team-a' }], worker: { memoryLimit: '2Gi' } } });
    expect(started).toMatchObject({ host: 'forge', source: 'request', status: 'running', concurrency: 2, name: '5 repositories from Forge' });
    const job = await finished(service, started), items = byRepository(job);
    expect(job.status).toBe('done');
    expect(job.counts).toMatchObject({ created: 2, failed: 3, skipped: 0, queued: 0, running: 0 });

    const projects = service.snapshot().projects, api = projects.find((item) => item.id === items['acme/api']!.projectId)!, web = projects.find((item) => item.id === items['acme/web']!.projectId)!;
    expect(api).toMatchObject({ name: 'api', maxConcurrent: 2, labels: [expect.objectContaining({ name: 'team-a' })], worker: { memoryLimit: '2Gi' }, repositoryPath: join(projectsRoot, 'api'), mainBranch: 'main', useWorktree: true });
    // The file narrows the defaults but cannot raise them, turn automatic start on or merge on its own.
    expect(web).toMatchObject({ name: 'Web app', maxConcurrent: 2, autoStartLabel: 'aiws', worker: { memoryLimit: '2Gi', cpuLimit: '1' } });
    expect(web.autoStartWorkItems).toBeUndefined();
    expect(web.autoMerge).toBe(api.autoMerge);
    expect(web.worker?.image).toBeUndefined();
    expect(web.labels!.map((label) => label.name)).toEqual(['ui', 'team-a']);
    expect(items['acme/web']!.warnings).toEqual([expect.stringContaining('autoMerge was ignored'), expect.stringContaining('unknownKey is not a project setting'), expect.stringContaining('maxConcurrent 9 was lowered to 2: the file cannot go above the limit of the onboarding defaults'),
      expect.stringContaining('autoStartWorkItems was ignored'), expect.stringContaining('evil.example/miner:1, which is not on the images team administrators may choose'), expect.stringContaining('worker.memoryLimit 64Gi was lowered to 2Gi')]);
    expect(items['acme/broken']).toMatchObject({ status: 'failed' });
    expect(items['acme/broken']!.message).toMatch(/\.aiws\.yml is not valid YAML[\s\S]*Check the repository's \.aiws\.yml/);
    expect(items['acme/missing']!.message).toContain('Could not clone');
    expect(items['acme/nope']!.message).toBe('Forge does not list acme/nope for this service.');
    // A failed repository leaves no folder; credentials reached Git only through askpass.
    expect(folders(projectsRoot)).toEqual(['api', 'web']);
    expect(server.requests.some((request) => request.authorized && request.user === 'x-access-token')).toBe(true);
    expect(JSON.stringify(service.snapshot())).not.toContain(TOKEN);
    expect(JSON.stringify(job)).not.toContain(TOKEN);
    // Each project is audited with the job that added it.
    const records = service.auditLog.query({ type: 'project.created' }).items;
    expect(records.map((record) => record.data?.repository).sort()).toEqual(['acme/api', 'acme/web']);
    expect(records.every((record) => record.data?.onboarding === job.id && record.category === 'project')).toBe(true);

    // Running it again adds nothing twice: projects are skipped, failures are tried again.
    const again = await finished(service, await service.onboarding.start({ host: 'forge', repositories: ['acme/api', 'acme/web', 'acme/broken'] }));
    expect(byRepository(again)['acme/api']).toMatchObject({ status: 'skipped', projectId: api.id, message: 'Already the project api.' });
    expect(byRepository(again)['acme/web']).toMatchObject({ status: 'skipped', projectId: web.id });
    expect(byRepository(again)['acme/broken']!.status).toBe('failed');
    expect(service.snapshot().projects).toHaveLength(2);
    expect(service.onboarding.overview().jobs.map((item) => item.id)).toEqual([again.id, job.id]);
  }, 90_000);

  it('checks the request and the defaults before any clone', async () => {
    const { service, server, repository } = await setup();
    repository('api');
    await expect(service.onboarding.start({ host: 'forge', repositories: ['acme/api'], defaults: { maxConcurrent: 99 } })).rejects.toThrow('maxConcurrent');
    await expect(service.onboarding.start({ host: 'forge', repositories: ['acme/api'], defaults: { repositoryPath: '/etc' } })).rejects.toThrow('Unknown defaults field: repositoryPath');
    await expect(service.onboarding.start({ host: 'forge', repositories: [] })).rejects.toThrow('1 to 500');
    await expect(service.onboarding.start({ host: 'forge', repositories: ['acme/api'], concurrency: 9 })).rejects.toThrow('concurrency');
    await expect(service.onboarding.start({ host: 'missing', repositories: ['acme/api'] })).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.onboarding.start({ host: 'forge', repositories: ['acme/api'], extra: true })).rejects.toThrow('Unknown onboarding field: extra');
    expect(server.requests).toHaveLength(0);
    expect(service.snapshot().projects).toHaveLength(0);
    // A URL another host owns is reported for that repository alone.
    const job = await finished(service, await service.onboarding.start({ host: 'forge', repositories: ['https://elsewhere.example/acme/app.git'] }));
    expect(job.items[0]).toMatchObject({ status: 'failed', message: 'https://elsewhere.example/acme/app.git is not a repository of Forge.' });
  }, 30_000);

  it('connects the new projects, keeps a project whose connection fails, and connects it on the next run', async () => {
    const { service, host, refuseConnect, repository } = await setup();
    repository('api'); refuseConnect.add('acme/api');
    const first = await finished(service, await service.onboarding.start({ host: 'forge', repositories: ['acme/api'], connect: true }));
    expect(first.items[0]).toMatchObject({ status: 'created', connected: false });
    expect(first.items[0]!.warnings).toEqual(['Forge connection: No board is linked to this repository.']);
    expect(service.snapshot().projects[0]!.connection).toBeNull();
    refuseConnect.clear();
    const second = await finished(service, await service.onboarding.start({ host: 'forge', repositories: ['acme/api'], connect: true }));
    expect(second.items[0]).toMatchObject({ status: 'skipped', connected: true });
    expect(service.snapshot().projects[0]!.connection).toEqual({ host: 'forge', repository: 'acme/api' });
    expect(host.connections!.connect).toHaveBeenCalledTimes(2);
  }, 60_000);

  it('skips a repository that already is a project, also one added from a folder, and never clones one repository twice at once', async () => {
    const { service, root, repository } = await setup();
    const api = repository('api'); repository('web');
    const folder = join(root, 'existing-api'); git(root, '-c', `http.extraHeader=Authorization: Basic ${Buffer.from(`${ACCOUNT.username}:${ACCOUNT.password}`).toString('base64')}`, 'clone', api.url, folder);
    const existing = service.createProject({ name: 'Existing', repositoryPath: folder });
    const [one, two] = await Promise.all([service.onboarding.start({ host: 'forge', repositories: ['acme/api', 'acme/web'] }), service.onboarding.start({ host: 'forge', repositories: ['acme/web'] })]);
    const [first, second] = await Promise.all([finished(service, one), finished(service, two)]);
    expect(byRepository(first)['acme/api']).toMatchObject({ status: 'skipped', projectId: existing.id });
    const outcomes = [byRepository(first)['acme/web']!.status, byRepository(second)['acme/web']!.status].sort();
    expect(outcomes).toEqual(['created', 'skipped']);
    expect(service.snapshot().projects.map((project) => project.name).sort()).toEqual(['Existing', 'web']);
  }, 60_000);
});

describe('Opt-in discovery', () => {
  it('picks up a new repository with .aiws.yml or the topic on the next scan, and reads a file again only after a push', async () => {
    const { service, fileReads, repository, push } = await setup();
    repository('plain'); repository('web', { [AIWS_FILE]: 'maxConcurrent: 3\n' }); repository('old', { [AIWS_FILE]: '' }, { archived: true }); repository('tagged', {}, { topics: ['aiws'] });
    await expect(service.onboarding.scan()).rejects.toThrow('Repository discovery is off');
    service.updateSettings({ repositoryDiscovery: { host: 'forge', intervalMinutes: 5, topic: 'aiws' } });
    const first = await service.onboarding.scan();
    expect(first.scan).toMatchObject({ listed: 4, checked: 2, matched: 2 });
    const job = await finished(service, first.job!);
    expect(job).toMatchObject({ source: 'discovery', counts: { created: 2 } });
    expect(job.items.map((item) => item.repository)).toEqual(['acme/tagged', 'acme/web']);
    expect(service.snapshot().projects.find((project) => project.name === 'web')?.maxConcurrent).toBe(3);
    expect(service.auditLog.query({ type: 'project.created' }).items.every((record) => record.actor.kind === 'service' && record.message.includes('(discovery)'))).toBe(true);

    // A repository created later with the file is found by the next scan; unchanged ones are not read again.
    fileReads.length = 0;
    repository('fresh', { [AIWS_FILE]: 'autoStartWorkItems: true\n' });
    const second = await service.onboarding.scan();
    expect(fileReads).toEqual(['acme/fresh']);
    const fresh = await finished(service, second.job!);
    expect(fresh.items.map((item) => item.repository)).toEqual(['acme/fresh']);
    // Discovery has no defaults that turn automatic start on, so the file cannot either; the job says so.
    expect(fresh.items[0]!.warnings).toEqual([expect.stringContaining('autoStartWorkItems was ignored')]);
    expect(service.snapshot().projects.find((project) => project.name === 'fresh')?.autoStartWorkItems).toBeUndefined();

    // A file added by a push (a new pushedAt) is read again; nothing new means no job.
    push('plain', { [AIWS_FILE]: 'name: Plain\n' }, '2026-12-02T00:00:00Z');
    const third = await service.onboarding.scan();
    expect((await finished(service, third.job!)).items[0]).toMatchObject({ repository: 'acme/plain', projectName: 'Plain', status: 'created' });
    expect((await service.onboarding.scan())).toMatchObject({ job: null, scan: { matched: 0, checked: 0 } });
    expect(service.onboarding.overview().discovery).toMatchObject({ settings: { host: 'forge', topic: 'aiws' }, scanning: false, lastScan: { matched: 0 } });
  }, 90_000);

  it('does not retry a repository whose onboarding failed until it is pushed again', async () => {
    const { service, fileReads, repository, push } = await setup();
    repository('broken', { [AIWS_FILE]: 'maxConcurrent: [' });
    service.updateSettings({ repositoryDiscovery: { host: 'forge' } });
    expect((await finished(service, (await service.onboarding.scan()).job!)).items[0]!.status).toBe('failed');
    fileReads.length = 0;
    expect((await service.onboarding.scan()).job).toBeNull();
    expect(fileReads).toEqual([]);
    push('broken', { [AIWS_FILE]: 'maxConcurrent: 1\n' }, '2026-12-03T00:00:00Z');
    expect((await finished(service, (await service.onboarding.scan()).job!)).items[0]!.status).toBe('created');
  }, 60_000);

  it('scans a minute after the service starts, at once when the settings change, then every interval', async () => {
    const { service } = await setup();
    const scans: number[] = [];
    const onboarding = new RepositoryOnboarding((service as any).ctx, service.codeHosts, { audit: service.auditLog, clone: async () => { throw new Error('unused'); }, checkFields: () => undefined, connect: async () => { throw new Error('unused'); },
      repositories: async () => { scans.push(1); return []; } });
    const tick = async (at: number) => { onboarding.tick(at); await new Promise((resolve) => setTimeout(resolve, 10)); };
    service.updateSettings({ repositoryDiscovery: { host: 'forge', intervalMinutes: 5 } });
    await tick(0); await tick(59_000); expect(scans).toHaveLength(0);
    await tick(60_000); expect(scans).toHaveLength(1);
    await tick(60_000 + 4 * 60_000); expect(scans).toHaveLength(1);
    await tick(60_000 + 5 * 60_000); expect(scans).toHaveLength(2);
    service.updateSettings({ repositoryDiscovery: { host: 'forge', intervalMinutes: 10 } });
    await tick(60_000 + 5 * 60_000 + 1); expect(scans).toHaveLength(3);
    service.updateSettings({ repositoryDiscovery: null });
    await tick(10 * 3_600_000); expect(scans).toHaveLength(3);
    expect(service.snapshot().settings.repositoryDiscovery).toBeUndefined();
  });
});

describe('The onboarding queue', () => {
  it('runs a job with exactly its concurrency and stops queued repositories when cancelled', async () => {
    const { service, repository } = await setup();
    const urls = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => repository(name).url);
    let open = 0, most = 0; const release: Array<() => void> = [];
    const onboarding = new RepositoryOnboarding((service as any).ctx, service.codeHosts, { audit: service.auditLog, checkFields: () => undefined, repositories: async () => [], connect: async () => { throw new Error('unused'); },
      clone: async (input) => { open++; most = Math.max(most, open); await new Promise<void>((resolve) => release.push(resolve)); open--; return service.createProject({ name: String(input.name), repositoryPath: (service as any).ctx.store.directory }); } });
    const job = await onboarding.start({ host: 'forge', repositories: urls.map((url) => ({ url })), concurrency: 2 });
    await vi.waitFor(() => expect(release).toHaveLength(2));
    expect(onboarding.job(job.id).counts).toMatchObject({ running: 2, queued: 4 });
    const cancelled = onboarding.cancel(job.id);
    expect(cancelled.counts).toMatchObject({ running: 2, cancelled: 4 });
    release.splice(0).forEach((resolve) => resolve());
    await vi.waitFor(() => expect(onboarding.job(job.id).status).toBe('cancelled'));
    expect(onboarding.job(job.id).counts).toMatchObject({ created: 2, cancelled: 4 });
    expect(most).toBe(2);
    expect(() => onboarding.job('onboarding_missing')).toThrow('Onboarding job not found.');
  });
});

describe('Onboarding through the API and the CLI', () => {
  it('aiws control projects onboard, onboarding, discover and settings set --discovery work against a running service', async () => {
    const code = await forge();
    code.repository('api'); code.repository('web', { [AIWS_FILE]: 'maxConcurrent: 2\n' });
    vi.stubEnv('AIWS_CONTROL_TOKEN', '');
    const running = await startControlServer({ port: 0, dataDir: join(code.root, 'cli-data'), projectsRoot: join(code.root, 'cli-projects'), signIn: null, history: { codexHome: join(code.root, 'codex'), claudeHome: join(code.root, 'claude') } });
    try {
      running.service.codeHosts.register('test.forge', code.host);
      running.service.pluginEnabled = () => true;
      let printed = ''; const write = vi.spyOn(process.stdout, 'write').mockImplementation((value) => { printed += String(value); return true; });
      const run = async (...args: string[]) => { printed = ''; await createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', '--url', running.url, ...args]); return JSON.parse(printed); };
      try {
        const job = await run('projects', 'onboard', '--host', 'forge', '--match', 'acme/a*', '--max-concurrent', '3', '--worker-memory-limit', '1Gi', '--wait');
        expect(job).toMatchObject({ status: 'done', counts: { created: 1 }, items: [{ repository: 'acme/api', status: 'created' }] });
        expect(running.service.snapshot().projects[0]).toMatchObject({ name: 'api', maxConcurrent: 3, worker: { memoryLimit: '1Gi' } });
        expect((await run('projects', 'onboarding')).jobs[0].id).toBe(job.id);
        expect((await run('projects', 'onboarding', job.id)).items[0].status).toBe('created');
        await expect(run('projects', 'onboard', '--host', 'forge')).rejects.toThrow('Name the repositories');
        // Teams exist only with sign-in.
        await expect(run('projects', 'onboard', 'acme/web', '--host', 'forge', '--team', 'Platform')).rejects.toThrow(/Teams exist only with sign-in/);
        expect((await run('settings', 'set', '--discovery', 'forge', '--discovery-interval', '15')).repositoryDiscovery).toEqual({ host: 'forge', intervalMinutes: 15 });
        expect((await run('settings', 'set', '--discovery-topic', 'aiws')).repositoryDiscovery).toEqual({ host: 'forge', intervalMinutes: 15, topic: 'aiws' });
        // Changing the settings scans at once on the service's tick; a manual scan then finds the repository already queued.
        const discovered = await run('projects', 'discover', '--wait');
        if (discovered.job) expect(discovered.job).toMatchObject({ source: 'discovery', status: 'done' });
        await vi.waitFor(async () => {
          const jobs = (await run('projects', 'onboarding')).jobs.filter((job: OnboardingJob) => job.source === 'discovery');
          expect(jobs.flatMap((job: OnboardingJob) => job.items)).toEqual([expect.objectContaining({ repository: 'acme/web', status: 'created' })]);
        }, { timeout: 30_000, interval: 200 });
        expect((await run('settings', 'set', '--discovery', 'off')).repositoryDiscovery).toBeUndefined();
        // The request is audited by its route rule, each project by the onboarding itself.
        const audit = running.service.auditLog.query({ categories: ['project'] }).items.map((record) => record.type);
        expect(audit).toEqual(expect.arrayContaining(['project.onboarding', 'project.discovery', 'project.created']));
        const started = running.service.auditLog.query({ type: 'project.onboarding' }).items[0]!;
        expect(started.message).toContain('started onboarding 1 repository from Forge');
        expect(started.source).toBe('cli');
        expect(running.service.auditLog.query({ type: 'project.created' }).items.find((record) => record.data?.repository === 'acme/api')?.source).toBe('cli');
      } finally { write.mockRestore(); }
    } finally { await running.close(); vi.unstubAllEnvs(); }
  }, 90_000);
});

describe('GitHub listing and files', () => {
  /** A loopback api.github.com: one app installation (acme) with two pages of repositories, and a .aiws.yml in acme/r1. */
  async function fakeGitHub() {
    const requests: Array<{ path: string; authorization: string }> = [];
    const repositoryEntry = (index: number) => ({ full_name: `acme/r${index}`, clone_url: `https://github.com/acme/r${index}.git`, private: true, topics: index === 0 ? ['aiws'] : [], pushed_at: '2026-12-01T00:00:00Z', archived: index === 2 });
    const server: Server = createServer((request, response) => {
      const path = request.url!.replace(/^\//, ''), authorization = String(request.headers.authorization ?? '');
      requests.push({ path, authorization });
      const send = (status: number, value: unknown) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
      if (path.startsWith('app/installations?')) { send(200, [{ id: 11, account: { login: 'acme', type: 'Organization' }, repository_selection: 'selected' }]); return; }
      if (path === 'app/installations/11/access_tokens') { send(201, { token: 'ghs_install_11', expires_at: new Date(Date.now() + 3_600_000).toISOString(), permissions: { contents: 'write' } }); return; }
      if (authorization !== 'Bearer ghs_install_11') { send(401, { message: 'Bad credentials' }); return; }
      const page = /^installation\/repositories\?per_page=100&page=(\d+)$/.exec(path);
      if (page) { send(200, { total_count: 101, repositories: page[1] === '1' ? Array.from({ length: 100 }, (_, index) => repositoryEntry(index)) : [repositoryEntry(100), { full_name: 'acme/evil', clone_url: 'https://evil.test/x.git' }] }); return; }
      if (path === 'repos/acme/r1/contents/.aiws.yml') { send(200, { type: 'file', size: 13, encoding: 'base64', content: Buffer.from('maxConcurrent: 2\n').toString('base64') }); return; }
      if (path === 'repos/acme/r3/contents/.aiws.yml') { send(200, [{ name: 'nested' }]); return; }
      send(404, { message: 'Not Found' });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    closers.push(() => new Promise<void>((done) => server.close(() => done())));
    const request = ((input: string | URL | Request, init?: RequestInit) => fetch(String(input).replace('https://api.github.com', url), init)) as typeof fetch;
    return { request, requests };
  }

  it('lists the repositories of the GitHub App installations with topics, last push and archived state, and reads a file', async () => {
    const { generateKeyPairSync } = await import('node:crypto');
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const { request, requests } = await fakeGitHub();
    const host = githubCodeHost(new ControlGitHub(undefined, request, { appId: '4242', privateKey }));
    const listed = await host.repositories!.list!();
    expect(listed).toHaveLength(101);
    expect(listed.find((entry) => entry.repository === 'acme/r0')).toEqual({ repository: 'acme/r0', url: 'https://github.com/acme/r0.git', private: true, topics: ['aiws'], pushedAt: '2026-12-01T00:00:00Z' });
    expect(listed.find((entry) => entry.repository === 'acme/r2')?.archived).toBe(true);
    expect(listed.some((entry) => entry.repository === 'acme/evil')).toBe(false);
    // Listing goes through the installation token, never a personal token.
    expect(requests.filter((entry) => entry.path.startsWith('installation/')).every((entry) => entry.authorization === 'Bearer ghs_install_11')).toBe(true);
    expect(requests.some((entry) => entry.path.startsWith('user/repos'))).toBe(false);
    expect(await host.repositories!.file!('acme/r1', AIWS_FILE)).toBe('maxConcurrent: 2\n');
    expect(await host.repositories!.file!('acme/r2', AIWS_FILE)).toBeNull();
    expect(await host.repositories!.file!('acme/r3', AIWS_FILE)).toBeNull();
    await expect(host.repositories!.file!('acme/r1', '../secret')).rejects.toThrow('Invalid repository file path.');
    expect(host.repositories!.file).toBeDefined();
  });
});

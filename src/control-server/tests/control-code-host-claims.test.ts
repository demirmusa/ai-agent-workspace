import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ControlService } from '../service.js';
import { startControlServer, type RunningControlServer } from '../server.js';
import type { CodeHostChangeQuery, CodeHostProvider } from '../code-hosts.js';
import { CONTROLLER_CLAIMS_ENV, CONTROLLER_ID_ENV, controllerClaimsFromEnv, controllerId } from '../service/code-host-claims.js';
import { ROUTE_PERMISSIONS } from '../http/routes/permissions.js';
import type { ProjectRule } from '../auth/permissions.js';
import type { Project } from '../types.js';
import { removeTempRoot } from './helpers/temp-root.js';
import { claimGitHubRepositoriesInMemory } from './helpers/github-claims.js';

const roots: string[] = [], services: ControlService[] = [], servers: RunningControlServer[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(services.splice(0).map((service) => service.close()));
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await removeTempRoot(root);
});

/**
 * One organization on a fake code host that several controllers watch. `claims` is the host's own record (for GitHub:
 * the repository variable); claiming is atomic: the check and the write happen without a wait in between, after the
 * network wait every call makes.
 */
function fakeOrganization() {
  const claims = new Map<string, string>(), calls: string[] = [];
  const network = () => new Promise((resolve) => setTimeout(resolve, 5));
  /** The code host as one controller's plugin sees it. */
  const host = (controller: string) => {
    const synced: string[] = [], polls: CodeHostChangeQuery[] = [], connected: string[] = [];
    const provider: CodeHostProvider = {
      id: 'fakehost', name: 'Fake Host',
      repositories: { fromRemote: (url) => /^https:\/\/fake\.example\/([\w-]+\/[\w-]+)\.git$/.exec(url)?.[1] ?? null, detect: async () => ({ repository: null }) },
      connections: {
        validate: (input) => ({ ...input, host: 'fakehost', repository: String(input.repository) }),
        connect: async (project) => { connected.push(project.name); return { host: 'fakehost', repository: `acme/${project.repositoryPath.split(/[\\/]/).at(-1)}` }; },
      },
      workItems: {
        noun: 'ticket',
        sync: async (project, tasks) => { synced.push(project.connection!.repository); return { tasks, labels: [] }; },
        download: async () => ({ repository: '', tasks: [], labels: [], untrusted: 0 }),
        lookup: async (_project, number) => ({ number, title: '', body: '', url: '', state: 'open' }),
      },
      changes: {
        scope: (project) => project.connection!.repository.split('/')[0]!,
        poll: async (query) => { polls.push(structuredClone(query)); return { changes: [], cursor: `cursor-${polls.length}` }; },
      },
      claims: {
        read: async (project) => { await network(); calls.push(`${controller} read`); return claims.get(project.connection!.repository) ?? null; },
        claim: async (project, id) => {
          await network(); calls.push(`${controller} claim`);
          const repository = project.connection!.repository, holder = claims.get(repository);
          if (holder) return holder;
          claims.set(repository, id); return id;
        },
        takeOver: async (project, id) => { await network(); calls.push(`${controller} take over`); claims.set(project.connection!.repository, id); },
        release: async (project, id) => { await network(); calls.push(`${controller} release`); if (claims.get(project.connection!.repository) === id) claims.delete(project.connection!.repository); },
      },
    };
    return { provider, synced, polls, connected };
  };
  return { claims, calls, host };
}

/** A controller (its own service and data folder) watching the organization; repository claims are on unless `claims` is false. */
function controller(organization: ReturnType<typeof fakeOrganization>, name: string, dataDir?: string, claims = true) {
  const root = mkdtempSync(join(tmpdir(), `aiws-claims-${name}-`)); roots.push(root);
  const service = new ControlService({ dataDir: dataDir ?? join(root, 'data') }); services.push(service);
  clearInterval((service as any).timer);
  service.pluginEnabled = () => true;
  const host = organization.host(name);
  service.codeHosts.register('test.fakehost', host.provider);
  service.updateSettings({ autoSyncSeconds: 30, ...(claims ? { controllerClaims: true } : {}) });
  const sync = (service as any).codeHostSync, feed = sync.changes;
  const settle = async () => { for (let idle = 0; idle < 3;) { await new Promise((resolve) => setTimeout(resolve, 10)); idle = sync.syncingProjects.size === 0 && feed.automatic === 0 && ![...feed.scopes.values()].some((entry: any) => entry.polling) && feed.probing.size === 0 ? idle + 1 : 0; } await (service as any).ctx.settle(1_000); };
  const tick = async () => { sync.tick(Date.now()); await settle(); };
  /** A project on a folder whose Git remote names acme/<folder>, not connected yet. */
  const project = (folder: string): Project => {
    const path = join(root, folder); mkdirSync(path, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: path }); execFileSync('git', ['remote', 'add', 'origin', `https://fake.example/acme/${folder}.git`], { cwd: path });
    return service.createProject({ useWorktree: false, name: `${name} ${folder}`, repositoryPath: path });
  };
  /** A project saved with a connection, as project settings and the CLI's manual connection do. */
  const saved = (folder: string): Project => service.updateProject(project(folder).id, { connection: { host: 'fakehost', repository: `acme/${folder}` } });
  const id = (service as any).codeHostSync.claims.controller as string;
  return { service, root, host, sync, feed, tick, settle, project, saved, id };
}
const startTask = (service: ControlService, projectId: string) => () => service.startTask(service.createTask({ projectId, title: 'Work', provider: 'codex' }).id);

describe('repository claims between controllers', () => {
  it('claims a repository when a project connects, and refuses it to a second controller before anything changes on the host', async () => {
    const organization = fakeOrganization(), a = controller(organization, 'a'), b = controller(organization, 'b');
    expect(a.id).not.toBe(b.id);
    const connected = await a.service.connectProject(a.project('app').id, {});
    expect(connected.connection).toMatchObject({ repository: 'acme/app' });
    expect(organization.claims.get('acme/app')).toBe(a.id);
    expect(a.service.snapshot().projectClaims?.[connected.id]).toMatchObject({ owner: a.id, own: true });
    expect(a.service.snapshot().controllerId).toBe(a.id);

    const other = b.project('app');
    await expect(b.service.connectProject(other.id, {})).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining(`claimed by another controller (${a.id})`) });
    // Refused before the host's connect ran: no board was linked, and the project stays unconnected.
    expect(b.host.connected).toEqual([]);
    expect(b.service.snapshot().projects.find((item) => item.id === other.id)!.connection).toBeNull();
    expect(organization.claims.get('acme/app')).toBe(a.id);
  });

  it('lets exactly one of two controllers that claim the same repository at once win', async () => {
    const organization = fakeOrganization(), a = controller(organization, 'a'), b = controller(organization, 'b');
    const results = await Promise.allSettled([a.service.connectProject(a.project('app').id, {}), b.service.connectProject(b.project('app').id, {})]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const winner = results[0]!.status === 'fulfilled' ? a : b;
    expect(organization.claims.get('acme/app')).toBe(winner.id);
    expect((results.find((result) => result.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ statusCode: 409 });
  });

  it('ignores a repository another controller claims in polling, webhooks, syncs, comments and runs', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const organization = fakeOrganization(), a = controller(organization, 'a'), b = controller(organization, 'b');
    const owned = await a.service.connectProject(a.project('app').id, {});
    // Saved with a connection (no connect action): the background check (or the first sync) finds the claim and refuses.
    const other = b.saved('app'), mine = b.saved('lib');
    await b.tick();
    expect(b.host.synced).toEqual(['acme/lib']);
    expect(organization.claims.get('acme/lib')).toBe(b.id);
    expect(b.service.snapshot().projectClaims).toMatchObject({ [other.id]: { owner: a.id, own: false }, [mine.id]: { owner: b.id, own: true } });
    expect(b.service.snapshot().events.some((event) => event.type === 'fakehost.claim.refused' && event.data && (event.data as any).projectId === other.id)).toBe(true);
    // Its scope poll no longer names the project, and a change reported for its repository flags nothing.
    b.host.polls.length = 0; b.host.synced.length = 0;
    vi.setSystemTime(Date.now() + 31_000);
    await b.tick();
    expect(b.host.polls.flatMap((query) => query.projects.map((project) => project.connection!.repository))).toEqual(['acme/lib']);
    expect(b.feed.received(b.host.provider, [{ kind: 'workItem', repository: 'acme/app', workItem: 1 }, { kind: 'workItem', repository: 'acme/lib', workItem: 2 }])).toEqual([mine.id]);
    await b.tick();
    expect(new Set(b.host.synced)).toEqual(new Set(['acme/lib']));
    // Nothing runs, and no comment goes out, for the claimed repository.
    b.service.updateSettings({ systemEnabled: true });
    expect(startTask(b.service, other.id)).toThrow(`acme/app is claimed by another controller (${a.id})`);
    expect(b.sync.activeHost(b.service.store.state.projects.find((item) => item.id === other.id))).toBeUndefined();
    // A manual sync reads the claim again and is refused the same way.
    await expect(b.service.sync(other.id)).rejects.toMatchObject({ statusCode: 409 });
    expect(new Set(b.host.synced)).toEqual(new Set(['acme/lib']));
    // The owning controller works on as before.
    await a.tick();
    expect(a.host.synced).toContain('acme/app');
    expect(a.feed.received(a.host.provider, [{ kind: 'workItem', repository: 'acme/app' }])).toEqual([owned.id]);
  });

  it('lets a system administrator take a repository over; the old owner stops at its next sync', async () => {
    const organization = fakeOrganization(), a = controller(organization, 'a'), b = controller(organization, 'b');
    const owned = await a.service.connectProject(a.project('app').id, {});
    const other = b.saved('app');
    await b.tick();
    expect(b.host.synced).toEqual([]);
    await expect(b.service.claimRepository(other.id, { takeOver: 'yes' })).rejects.toThrow('takeOver must be boolean');
    await expect(b.service.claimRepository(other.id, {})).rejects.toMatchObject({ statusCode: 409 });
    expect(await b.service.claimRepository(other.id, { takeOver: true })).toMatchObject({ owner: b.id, own: true });
    expect(organization.claims.get('acme/app')).toBe(b.id);
    expect(b.service.snapshot().events.some((event) => event.type === 'fakehost.claim' && event.message.includes(`Took over acme/app from controller ${a.id}`))).toBe(true);
    await b.tick();
    expect(b.host.synced).toEqual(['acme/app']);

    a.host.synced.length = 0;
    await expect(a.service.sync(owned.id)).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining(`claimed by another controller (${b.id})`) });
    expect(a.host.synced).toEqual([]);
    expect(a.feed.received(a.host.provider, [{ kind: 'workItem', repository: 'acme/app' }])).toEqual([]);
    a.service.updateSettings({ systemEnabled: true });
    expect(startTask(a.service, owned.id)).toThrow(`claimed by another controller (${b.id})`);
    // Taking over while connecting is the same administrator action.
    const third = controller(organization, 'c');
    await expect(third.service.connectProject(third.project('app').id, { takeOver: true })).resolves.toMatchObject({ connection: { repository: 'acme/app' } });
    expect(organization.claims.get('acme/app')).toBe(third.id);
  });

  it('releases the claim when the connection is removed or the project deleted, and never another controller\'s claim', async () => {
    const organization = fakeOrganization(), a = controller(organization, 'a'), b = controller(organization, 'b');
    const one = await a.service.connectProject(a.project('one').id, {}), two = await a.service.connectProject(a.project('two').id, {});
    expect([...organization.claims.keys()].sort()).toEqual(['acme/one', 'acme/two']);
    a.service.updateProject(one.id, { connection: null });
    await a.settle();
    expect(organization.claims.has('acme/one')).toBe(false);
    expect(a.service.snapshot().events.some((event) => event.type === 'fakehost.claim.released')).toBe(true);
    // Released, the repository is free for the other controller.
    await expect(b.service.connectProject(b.project('one').id, {})).resolves.toMatchObject({ connection: { repository: 'acme/one' } });
    expect(organization.claims.get('acme/one')).toBe(b.id);
    a.service.deleteProject(two.id);
    await a.settle();
    expect(organization.claims.has('acme/two')).toBe(false);
    // A controller that lost its repository to a takeover leaves the new owner's claim alone when it disconnects.
    const three = await a.service.connectProject(a.project('three').id, {});
    const taken = b.saved('three');
    await b.service.claimRepository(taken.id, { takeOver: true });
    await expect(a.service.sync(three.id)).rejects.toMatchObject({ statusCode: 409 });
    organization.calls.length = 0;
    a.service.updateProject(three.id, { connection: null });
    await a.settle();
    expect(organization.claims.get('acme/three')).toBe(b.id);
    expect(organization.calls).toEqual([]);
  });

  it('keeps the controller id and what it knows of claims across a restart', async () => {
    const organization = fakeOrganization(), a = controller(organization, 'a'), b = controller(organization, 'b');
    const owned = await a.service.connectProject(a.project('app').id, {});
    const other = b.saved('app');
    await b.tick();
    const dataDir = join(b.root, 'data'), before = b.id;
    await b.service.close(); services.splice(services.indexOf(b.service), 1);
    const restarted = controller(organization, 'b', dataDir);
    expect(restarted.id).toBe(before);
    // Known to be claimed elsewhere before any request: no run starts, and it is not polled.
    restarted.service.updateSettings({ systemEnabled: true });
    expect(startTask(restarted.service, other.id)).toThrow(`claimed by another controller (${a.id})`);
    organization.calls.length = 0;
    await restarted.tick();
    expect(restarted.host.polls.flatMap((query) => query.projects)).toEqual([]);
    expect(organization.calls).toEqual([]);
    // The owner keeps its claim across its own restart and does not claim again.
    const dataA = join(a.root, 'data');
    await a.service.close(); services.splice(services.indexOf(a.service), 1);
    const again = controller(organization, 'a', dataA);
    await again.tick();
    expect(again.host.synced).toEqual(['acme/app']);
    expect(organization.calls.filter((call) => call.startsWith('a '))).toEqual(['a read']);
    expect(again.service.snapshot().projectClaims?.[owned.id]).toMatchObject({ own: true });
  });

  it('reports a claim the host refuses, and works as before with hosts that record no claims', async () => {
    const organization = fakeOrganization(), a = controller(organization, 'a');
    a.host.provider.claims!.claim = async () => { throw new Error('Resource not accessible by integration'); };
    const project = a.saved('app');
    await expect(a.service.sync(project.id)).rejects.toThrow(`Fake Host could not record that this controller (${a.id}) owns acme/app: Resource not accessible by integration`);
    expect(a.host.synced).toEqual([]);
    expect(a.service.snapshot().projectClaims?.[project.id]).toMatchObject({ owner: null, own: false, error: 'Resource not accessible by integration' });
    delete (a.host.provider as { claims?: unknown }).claims;
    await expect(a.service.sync(project.id)).resolves.toMatchObject({ id: project.id });
    expect(a.host.synced).toEqual(['acme/app']);
    await expect(a.service.claimRepository(project.id, {})).rejects.toThrow('does not record which controller owns a repository');
  });

  it('starts no run and posts no comment until it has seen itself hold the claim, and checks a saved connection in the background', async () => {
    const organization = fakeOrganization(), a = controller(organization, 'a'), b = controller(organization, 'b');
    await a.service.connectProject(a.project('app').id, {});
    b.service.updateSettings({ systemEnabled: true });
    const project = (id: string) => b.service.store.state.projects.find((item) => item.id === id)!;
    // Saved with a connection (PATCH): the check runs in the background, and until it ends nothing runs.
    const mine = b.saved('lib'), other = b.saved('app');
    expect(startTask(b.service, mine.id)).toThrow('The claim of acme/lib is being checked on Fake Host');
    expect(b.sync.workHost(project(mine.id))).toBeUndefined();
    await b.settle();
    expect(organization.claims.get('acme/lib')).toBe(b.id);
    expect(b.sync.claims.refusal(project(mine.id))).toBeUndefined();
    expect(b.sync.workHost(project(mine.id))).toBe(b.host.provider);
    // The start gets past the claim (the empty test repository then has no main branch to work from).
    expect(startTask(b.service, mine.id)).toThrow('base branch main was not found');
    // The background check found the other repository owned elsewhere: refused, and not claimed.
    expect(startTask(b.service, other.id)).toThrow(`acme/app is claimed by another controller (${a.id})`);
    expect(b.sync.workHost(project(other.id))).toBeUndefined();
    expect(organization.claims.get('acme/app')).toBe(a.id);
    // A project created with a connection is checked the same way.
    const created = b.service.createProject({ useWorktree: false, name: 'created', repositoryPath: b.project('tool').repositoryPath, connection: { host: 'fakehost', repository: 'acme/tool' } });
    expect(startTask(b.service, created.id)).toThrow('is being checked');
    await b.settle();
    expect(b.sync.claims.refusal(project(created.id))).toBeUndefined();
    // A check the host refuses leaves the project refused with the reason and how to retry.
    b.host.provider.claims!.claim = async () => { throw new Error('Resource not accessible by integration'); };
    const refused = b.saved('ops');
    await b.settle();
    expect(startTask(b.service, refused.id)).toThrow(`The claim of acme/ops could not be checked: Resource not accessible by integration. Fix it, then sync the project or run \`aiws control projects claim ${refused.id}\`.`);
    expect(b.service.snapshot().events.some((event) => event.type === 'fakehost.claim.error' && (event.data as any)?.projectId === refused.id)).toBe(true);
  });

  it('claims the repositories of projects connected before claims existed once the code host is on (an upgrade)', async () => {
    const organization = fakeOrganization(), dataDir = join(mkdtempSync(join(tmpdir(), 'aiws-claims-upgrade-')), 'data'); roots.push(dirname(dataDir));
    // Before the upgrade: a connected project and no claim record (the host is off, so nothing checks it).
    const old = controller(organization, 'u', dataDir); old.service.pluginEnabled = () => false;
    const connected = old.service.createProject({ useWorktree: false, name: 'old', repositoryPath: old.project('legacy').repositoryPath, connection: { host: 'fakehost', repository: 'acme/legacy' } });
    await old.settle();
    expect(organization.calls).toEqual([]);
    await old.service.close(); services.splice(services.indexOf(old.service), 1);
    // After the upgrade the service starts with the project unchecked: no run until the check, which the plugins'
    // start (server.ts calls pluginsChanged) runs without a manual step.
    const upgraded = controller(organization, 'u', dataDir);
    upgraded.service.updateSettings({ systemEnabled: true });
    expect(startTask(upgraded.service, connected.id)).toThrow(`The repository claim of acme/legacy has not been checked yet; sync the project or run \`aiws control projects claim ${connected.id}\`.`);
    upgraded.service.pluginsChanged();
    await upgraded.settle();
    expect(organization.claims.get('acme/legacy')).toBe(upgraded.id);
    expect(upgraded.sync.claims.refusal(upgraded.service.store.state.projects.find((item) => item.id === connected.id))).toBeUndefined();
    // A host that is off is named in the refusal.
    upgraded.service.pluginEnabled = () => false;
    const off = upgraded.service.createProject({ useWorktree: false, name: 'off', repositoryPath: upgraded.project('off').repositoryPath, connection: { host: 'fakehost', repository: 'acme/off' } });
    expect(startTask(upgraded.service, off.id)).toThrow('the Fake Host plugin is turned off');
  });

  it('checks the claims of GitHub projects when the server starts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiws-claims-server-')); roots.push(root); const dataDir = join(root, 'data'), workspace = join(root, 'workspace'); mkdirSync(workspace);
    const first = await startControlServer({ port: 0, dataDir, token: 'claims-test-token' });
    await first.plugins.update('aiws.github', { enabled: true }); await first.close();
    // Connected by a version without claims: no record.
    const before = await ControlService.open({ dataDir });
    const project = before.createProject({ useWorktree: false, name: 'Legacy', repositoryPath: workspace, connection: { host: 'github', repository: 'owner/legacy', owner: 'owner', number: 1 } });
    await before.close();
    const claims = claimGitHubRepositoriesInMemory();
    // Turned on by the environment, as the Helm chart's per-team mode does.
    vi.stubEnv(CONTROLLER_CLAIMS_ENV, 'on');
    const server = await startControlServer({ port: 0, dataDir, token: 'claims-test-token' }); servers.push(server);
    for (let wait = 0; wait < 100 && !server.service.publicState(false).projectClaims?.[project.id]?.own; wait++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(server.service.publicState(false).projectClaims?.[project.id]).toMatchObject({ own: true });
    expect(claims.get('owner/legacy')).toBe(server.service.publicState(false).controllerId);
  });

  it('reads and writes no claim while claims are off (the default), and checks the connected projects when they are turned on', async () => {
    const organization = fakeOrganization(), a = controller(organization, 'a', undefined, false), b = controller(organization, 'b', undefined, false);
    expect(a.service.snapshot().settings.controllerClaims).toBeUndefined();
    a.service.updateSettings({ systemEnabled: true }); b.service.updateSettings({ systemEnabled: true });
    // Off: connecting, saving, syncing and starting work as before claims existed, without one claim request.
    const connected = await a.service.connectProject(a.project('app').id, {}), saved = a.saved('lib');
    await a.settle();
    expect(startTask(a.service, saved.id)).toThrow('base branch main was not found');
    expect(a.sync.workHost(a.service.store.state.projects.find((item) => item.id === saved.id))).toBe(a.host.provider);
    await a.service.sync(connected.id);
    expect(a.host.synced).toEqual(['acme/app']);
    // A second controller with claims off connects the same repository: nothing keeps it out.
    await expect(b.service.connectProject(b.project('app').id, {})).resolves.toMatchObject({ connection: { repository: 'acme/app' } });
    a.service.updateProject(saved.id, { connection: null }); await a.settle();
    expect(organization.calls).toEqual([]);
    expect(organization.claims.size).toBe(0);
    expect(a.service.snapshot().projectClaims).toEqual({});
    // Actions that only make sense with claims say how to turn them on.
    await expect(a.service.claimRepository(connected.id, {})).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining(`controllerClaims setting or ${CONTROLLER_CLAIMS_ENV}=on`) });
    await expect(a.service.connectProject(a.project('other').id, { takeOver: true })).rejects.toThrow('Repository claims are off');
    expect(() => a.service.updateSettings({ controllerClaims: 'yes' })).toThrow('controllerClaims must be a boolean');
    // Turned on: the connected projects are checked in the background without a manual step.
    expect(a.service.updateSettings({ controllerClaims: true }).controllerClaims).toBe(true);
    expect(startTask(a.service, connected.id)).toThrow('The claim of acme/app is being checked');
    await a.settle();
    expect(organization.claims.get('acme/app')).toBe(a.id);
    expect(a.service.snapshot().projectClaims?.[connected.id]).toMatchObject({ owner: a.id, own: true });
    // The other controller, once it turns claims on too, finds the repository owned and stops working on it.
    b.service.updateSettings({ controllerClaims: true });
    await b.settle();
    const other = b.service.store.state.projects.find((item) => item.connection?.repository === 'acme/app')!;
    expect(startTask(b.service, other.id)).toThrow(`acme/app is claimed by another controller (${a.id})`);
    expect(b.sync.activeHost(other)).toBeUndefined();
    // Turned off again: no claim is read and nothing is refused.
    b.service.updateSettings({ controllerClaims: false });
    expect(b.service.snapshot().settings.controllerClaims).toBeUndefined();
    organization.calls.length = 0;
    await b.service.sync(other.id);
    expect(organization.calls).toEqual([]);
    expect(b.sync.activeHost(other)).toBe(b.host.provider);
  });

  it('takes the claims switch from AIWS_CONTROLLER_CLAIMS at every start', async () => {
    expect([controllerClaimsFromEnv({}), controllerClaimsFromEnv({ [CONTROLLER_CLAIMS_ENV]: ' ON ' }), controllerClaimsFromEnv({ [CONTROLLER_CLAIMS_ENV]: 'off' })]).toEqual([undefined, true, false]);
    expect(() => controllerClaimsFromEnv({ [CONTROLLER_CLAIMS_ENV]: 'yes' })).toThrow(`${CONTROLLER_CLAIMS_ENV} must be on or off.`);
    const organization = fakeOrganization(), dataDir = join(mkdtempSync(join(tmpdir(), 'aiws-claims-env-')), 'data'); roots.push(dirname(dataDir));
    const first = controller(organization, 'e', dataDir, false);
    await first.service.close(); services.splice(services.indexOf(first.service), 1);
    vi.stubEnv(CONTROLLER_CLAIMS_ENV, 'on');
    const on = controller(organization, 'e', dataDir, false);
    expect(on.sync.claims.on).toBe(true);
    await on.service.close(); services.splice(services.indexOf(on.service), 1);
    // The environment wins over the saved setting at every start.
    vi.stubEnv(CONTROLLER_CLAIMS_ENV, 'off');
    expect(controller(organization, 'e', dataDir, false).sync.claims.on).toBe(false);
  });

  it('takes the controller id from AIWS_CONTROLLER_ID, else generates one and keeps it', () => {
    const meta = new Map<string, string>(), store = { getMeta: (key: string) => meta.get(key), setMeta: (key: string, value: string) => { meta.set(key, value); } };
    expect(controllerId(store, { [CONTROLLER_ID_ENV]: ' prod-payments ' })).toBe('prod-payments');
    expect(meta.size).toBe(0);
    expect(() => controllerId(store, { [CONTROLLER_ID_ENV]: '-bad id' })).toThrow(CONTROLLER_ID_ENV);
    const generated = controllerId(store, {});
    expect(generated).toMatch(/^[a-z0-9][a-z0-9.-]*-[0-9a-f]{8}$/);
    expect(controllerId(store, {})).toBe(generated);
  });

  it('needs a system administrator to take a repository over', async () => {
    for (const route of ['POST projects/:project/connect', 'POST projects/:project/claim']) {
      const rule = ROUTE_PERMISSIONS[route] as ProjectRule, request = (body: unknown) => ({ body: async () => body }) as never;
      expect(await rule.system!(request({ takeOver: true }), {} as never), route).toBe(true);
      expect(await rule.system!(request({}), {} as never), route).toBe(false);
    }
    expect((ROUTE_PERMISSIONS['POST projects/:project/claim'] as ProjectRule).action).toBe('run');
  });
});

vi.setConfig({ testTimeout: 30_000 });

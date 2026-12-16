import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlService } from '../service.js';
import { ControlGitHub, githubCodeHost } from '../../plugins/github/index.js';
import { CLAIM_VARIABLE } from '../../plugins/github/claims.js';
import { FakeGitHubApi } from './helpers/fake-github-api.js';
import { removeTempRoot } from './helpers/temp-root.js';

const roots: string[] = [], services: ControlService[] = [], fakes: FakeGitHubApi[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()));
  for (const fake of fakes.splice(0)) await fake.close();
  for (const root of roots.splice(0)) await removeTempRoot(root);
});
const start = async () => { const fake = await new FakeGitHubApi().start(); fakes.push(fake); return fake; };
const variable = (fake: FakeGitHubApi, repository: string) => fake.variables.get(`${repository}\n${CLAIM_VARIABLE}`)?.value;
/** A service of its own whose GitHub plugin talks to the fake API, with a project connected to acme/app; claims on unless `claims` is false. */
const service = async (fake: FakeGitHubApi, name: string, claims = true) => {
  const root = mkdtempSync(join(tmpdir(), `aiws-github-claims-${name}-`)); roots.push(root);
  const control = new ControlService({ dataDir: join(root, 'data') }); services.push(control);
  clearInterval((control as any).timer);
  control.pluginEnabled = () => true;
  (control.codeHosts as any).entries.delete('github');
  control.codeHosts.register('aiws.github', githubCodeHost(new ControlGitHub(`token-${name}`, fake.request)));
  control.updateSettings({ autoSyncSeconds: 0, ...(claims ? { controllerClaims: true } : {}) });
  mkdirSync(join(root, 'app'));
  const project = control.createProject({ useWorktree: false, name: 'App', repositoryPath: join(root, 'app'), connection: { host: 'github', repository: 'acme/app', owner: 'acme', ownerType: 'organization', number: 1 } });
  return { control, project, id: control.snapshot().controllerId! };
};
const variableRequests = (fake: FakeGitHubApi) => fake.requests.filter((request) => request.path.includes('/actions/variables'));

describe('GitHub repository claims', () => {
  it('claims through the AIWS_CONTROLLER repository variable: one winner, takeover, release only by its holder', async () => {
    const fake = await start(), a = new ControlGitHub('token-a', fake.request), b = new ControlGitHub('token-b', fake.request);
    expect(await a.repositoryClaim('acme/app')).toBeNull();
    // Two controllers claiming at once: creating the variable is atomic on GitHub, so one of them wins and both agree on it.
    const [first, second] = await Promise.all([a.claimRepository('acme/app', 'ctrl-a'), b.claimRepository('acme/app', 'ctrl-b')]);
    expect(first).toBe(second);
    const winner = variable(fake, 'acme/app');
    expect([first, winner]).toEqual([winner, expect.stringMatching(/^ctrl-[ab]$/)]);
    expect(fake.requests.filter((request) => request.method === 'POST' && request.path === 'repos/acme/app/actions/variables').map((request) => request.status).sort()).toEqual([201, 409]);
    // Claiming again is idempotent, and an unchanged claim is read with its ETag (304, free).
    expect(await a.claimRepository('acme/app', winner!)).toBe(winner);
    const from = fake.requests.length;
    await a.repositoryClaim('acme/app'); await a.repositoryClaim('acme/app');
    expect(fake.count(from)).toMatchObject({ notModified: 2, total: 0 });

    await b.takeOverRepository('acme/app', 'ctrl-b');
    expect(await a.repositoryClaim('acme/app')).toBe('ctrl-b');
    // Only the holder's release deletes the claim.
    await a.releaseRepository('acme/app', 'ctrl-a');
    expect(variable(fake, 'acme/app')).toBe('ctrl-b');
    await b.releaseRepository('acme/app', 'ctrl-b');
    expect(variable(fake, 'acme/app')).toBeUndefined();
    await b.releaseRepository('acme/app', 'ctrl-b');
    // A takeover of an unclaimed repository creates the claim.
    await a.takeOverRepository('acme/app', 'ctrl-a');
    expect(variable(fake, 'acme/app')).toBe('ctrl-a');
  });

  it('says which permission is missing when GitHub refuses the variable', async () => {
    const refusing = ((input: string | URL | Request) => Promise.resolve(new Response(JSON.stringify({ message: 'Resource not accessible by integration' }), { status: 403, headers: { 'content-type': 'application/json' } }))) as typeof fetch;
    const github = new ControlGitHub('token', refusing);
    await expect(github.repositoryClaim('acme/app')).rejects.toThrow(/GitHub refused the repository variable AIWS_CONTROLLER: Resource not accessible by integration\. A GitHub App needs the repository permission Variables/);
    await expect(github.claimRepository('acme/app', 'ctrl')).rejects.toThrow(/Variables \(read and write\)/);
  });

  it('records the claim of a connected repository on the first sync and keeps two services off one repository', async () => {
    const fake = await start();
    const board = fake.board('acme', 1);
    fake.openIssue('acme/app', 'First', { board, status: 'Backlog' });
    const a = await service(fake, 'a'), b = await service(fake, 'b');
    await a.control.sync(a.project.id);
    expect(variable(fake, 'acme/app')).toBe(a.id);
    expect(a.control.snapshot().tasks.map((task) => task.title)).toEqual(['First']);
    const graphql = fake.count().graphql;
    await expect(b.control.sync(b.project.id)).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining(`claimed by another controller (${a.id})`) });
    // The refused sync read only the claim: no board, issue or comment request.
    expect(fake.count().graphql).toBe(graphql);
    expect(b.control.snapshot().tasks).toEqual([]);
    // Disconnecting releases the claim; the other service can then take the repository.
    a.control.updateProject(a.project.id, { connection: null });
    await (a.control as any).ctx.settle(5_000);
    expect(variable(fake, 'acme/app')).toBeUndefined();
    await b.control.sync(b.project.id);
    expect(variable(fake, 'acme/app')).toBe(b.id);
    expect(b.control.snapshot().tasks.map((task) => task.title)).toEqual(['First']);
  });

  it('sends no request to the repository variables while claims are off, and claims when they are turned on', async () => {
    const fake = await start(), board = fake.board('acme', 1);
    fake.openIssue('acme/app', 'First', { board, status: 'Backlog' });
    const a = await service(fake, 'a', false), b = await service(fake, 'b', false);
    a.control.updateSettings({ systemEnabled: true });
    // A single controller as before claims existed: sync and run start need no Variables permission.
    await a.control.sync(a.project.id); await b.control.sync(b.project.id);
    expect(a.control.snapshot().tasks.map((task) => task.title)).toEqual(['First']);
    const sync = (a.control as any).codeHostSync, project = () => a.control.store.state.projects.find((item) => item.id === a.project.id);
    expect(sync.claims.refusal(project())).toBeUndefined();
    expect(sync.workHost(project())).toBeDefined();
    a.control.updateProject(a.project.id, { connection: { ...a.project.connection!, number: 1 } });
    await (a.control as any).ctx.settle(5_000);
    expect(variableRequests(fake)).toEqual([]);
    // Turned on, the connected project is claimed in the background; the other service then is refused.
    a.control.updateSettings({ controllerClaims: true });
    await (a.control as any).ctx.settle(5_000);
    expect(variable(fake, 'acme/app')).toBe(a.id);
    b.control.updateSettings({ controllerClaims: true });
    await (b.control as any).ctx.settle(5_000);
    await expect(b.control.sync(b.project.id)).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining(`claimed by another controller (${a.id})`) });
  });
});

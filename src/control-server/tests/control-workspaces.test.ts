import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ControlService } from '../service.js';
import { startControlServer, type RunningControlServer } from '../server.js';
import { DEFAULT_WORKSPACE_ID, GENERAL_WORKSPACE_ID } from '../service/common.js';
import { CONTROL_DATABASE_FILE } from '../store.js';
import { MASTER, call, ok, oidcOptions, signInTestKit, signedIn, status } from './helpers/sign-in.js';

const kit = signInTestKit();
const roots: string[] = [], services: ControlService[] = [], servers: RunningControlServer[] = [];
function folder(root: string, name: string): string { const path = join(root, name); mkdirSync(path); return path; }
async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'aiws-workspaces-')); roots.push(root);
  const service = await ControlService.open({ dataDir: join(root, 'data') }); services.push(service);
  return { root, service, dataDir: join(root, 'data'), project: (name: string, input: Record<string, unknown> = {}) => service.createProject({ name, repositoryPath: folder(root, name), ...input }) };
}
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(services.splice(0).map((service) => service.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('workspaces', () => {
  it('starts with a default workspace that holds every project and cannot be deleted', async () => {
    const { service, project } = await setup();
    const workspaces = service.workspaces.list();
    expect(workspaces).toEqual([{ id: DEFAULT_WORKSPACE_ID, name: 'Default', default: true, createdAt: expect.any(String), updatedAt: expect.any(String) }]);
    expect(project('App').workspaceId).toBeUndefined();
    expect(() => service.workspaces.delete(DEFAULT_WORKSPACE_ID)).toThrow('default workspace cannot be deleted');
    // The default workspace can be renamed like any other.
    expect(service.workspaces.rename(DEFAULT_WORKSPACE_ID, { name: ' Work ' }).name).toBe('Work');
    expect(service.workspaces.find('work').id).toBe(DEFAULT_WORKSPACE_ID);
  });

  it('creates, renames and deletes workspaces with unique names; a deleted workspace returns its projects to the default one', async () => {
    const { service, project } = await setup();
    const personal = service.workspaces.create({ name: 'Personal' });
    expect(personal).toMatchObject({ id: expect.stringMatching(/^workspace_/), name: 'Personal' });
    expect(personal.default).toBeUndefined();
    expect(() => service.workspaces.create({ name: 'personal' })).toThrow('already exists');
    expect(() => service.workspaces.create({ name: '  ' })).toThrow('1 to 60 characters');
    expect(() => service.workspaces.create({ name: 'x'.repeat(61) })).toThrow('1 to 60 characters');
    expect(() => service.workspaces.rename(personal.id, { name: 'default' })).toThrow('already exists');
    expect(service.workspaces.rename('PERSONAL', { name: 'Home' }).name).toBe('Home');
    expect(() => service.workspaces.find('Personal')).toThrow('Workspace not found');

    // A new project is created in the workspace it names, by id or name; the default one stores no id.
    const home = project('Blog', { workspaceId: 'Home' }), work = project('Api', { workspaceId: DEFAULT_WORKSPACE_ID });
    expect(home.workspaceId).toBe(personal.id); expect(work.workspaceId).toBeUndefined();
    expect(() => project('Lost', { workspaceId: 'workspace_missing' })).toThrow('Workspace not found');

    expect(service.workspaces.delete(personal.id)).toEqual({ movedProjectIds: [home.id] });
    expect(service.project(home.id).workspaceId).toBeUndefined();
    expect(service.workspaces.list().map((workspace) => workspace.id)).toEqual([DEFAULT_WORKSPACE_ID]);
  });

  it('moves projects between workspaces, never the general workspace, and keeps the assignment across a restart', async () => {
    const { service, project, dataDir } = await setup();
    const first = project('First'), second = project('Second'), personal = service.workspaces.create({ name: 'Personal' });
    const moved = service.workspaces.moveProjects(personal.id, { projectIds: [first.id, second.id, first.id] });
    expect(moved.map((item) => [item.id, item.workspaceId])).toEqual([[first.id, personal.id], [second.id, personal.id]]);
    expect(service.workspaces.moveProjects(DEFAULT_WORKSPACE_ID, { projectIds: [second.id] })[0]!.workspaceId).toBeUndefined();
    expect(() => service.workspaces.moveProjects(personal.id, { projectIds: [GENERAL_WORKSPACE_ID] })).toThrow('general workspace');
    expect(() => service.workspaces.moveProjects(personal.id, { projectIds: ['project_missing'] })).toThrow('Project not found');
    expect(() => service.workspaces.moveProjects(personal.id, { projectIds: [] })).toThrow('projectIds');
    // Clients receive the workspaces and each project's workspace with the state.
    const view = service.publicState(false);
    expect(view.workspaces!.map((workspace) => workspace.name)).toEqual(['Default', 'Personal']);
    expect(view.projects.find((item) => item.id === first.id)!.workspaceId).toBe(personal.id);

    await service.close(); services.splice(services.indexOf(service), 1);
    const reopened = await ControlService.open({ dataDir }); services.push(reopened);
    expect(reopened.workspaces.list().map((workspace) => workspace.name)).toEqual(['Default', 'Personal']);
    expect(reopened.project(first.id).workspaceId).toBe(personal.id);
    expect(reopened.project(second.id).workspaceId).toBeUndefined();
  });

  it('serves workspaces over the API', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiws-workspaces-api-')); roots.push(root);
    const server = await startControlServer({ port: 0, dataDir: join(root, 'data'), token: 'workspace-token', signIn: null }); servers.push(server);
    const call = async (path: string, method = 'GET', body?: unknown): Promise<{ status: number; json: any }> => {
      const response = await fetch(`${server.url}/api${path}`, { method, headers: { Authorization: 'Bearer workspace-token', 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, json: await response.json() };
    };
    const project = server.service.createProject({ name: 'Site', repositoryPath: folder(root, 'site') });
    const created = await call('/workspaces', 'POST', { name: 'Personal' });
    expect(created.status).toBe(201);
    expect((await call('/workspaces/Personal/projects', 'POST', { projectIds: [project.id] })).json[0].workspaceId).toBe(created.json.id);
    expect((await call(`/workspaces/${created.json.id}`, 'PATCH', { name: 'Home' })).json.name).toBe('Home');
    expect((await call('/workspaces')).json.map((workspace: { name: string; projectIds: string[] }) => [workspace.name, workspace.projectIds])).toEqual([['Default', []], ['Home', [project.id]]]);
    expect((await call('/projects?workspace=home')).json.map((item: { id: string }) => item.id)).toEqual([project.id]);
    expect((await call('/projects?workspace=Default')).json).toEqual([]);
    expect((await call(`/workspaces/${DEFAULT_WORKSPACE_ID}`, 'DELETE')).status).toBe(409);
    expect((await call('/workspaces/Home', 'DELETE')).json).toEqual({ movedProjectIds: [project.id] });
    expect((await call('/projects', 'POST', { name: 'Docs', repositoryPath: folder(root, 'docs'), workspaceId: 'nope' })).status).toBe(404);
  });

  it('upgrades a service from before workspaces: one default workspace holds every project, and restarts change nothing', async () => {
    const { service, project, dataDir } = await setup();
    const first = project('First'), second = project('Second'), gone = service.workspaces.create({ name: 'Gone' });
    service.workspaces.moveProjects(gone.id, { projectIds: [second.id] });
    await service.close(); services.splice(services.indexOf(service), 1);
    // An older version kept no workspaces; a project may still name one that is gone.
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(dataDir, CONTROL_DATABASE_FILE));
    const removed = db.prepare('DELETE FROM workspaces').run().changes;
    db.close();
    expect(removed).toBe(2);

    const upgraded = await ControlService.open({ dataDir }); services.push(upgraded);
    const [created] = upgraded.workspaces.list();
    expect(upgraded.workspaces.list()).toEqual([{ id: DEFAULT_WORKSPACE_ID, name: 'Default', default: true, createdAt: expect.any(String), updatedAt: expect.any(String) }]);
    expect([upgraded.project(first.id).workspaceId, upgraded.project(second.id).workspaceId]).toEqual([undefined, undefined]);
    await upgraded.close(); services.splice(services.indexOf(upgraded), 1);

    const again = await ControlService.open({ dataDir }); services.push(again);
    expect(again.workspaces.list()).toEqual([created]);
    expect(again.publicState(false).projects.map((item) => [item.name, item.workspaceId])).toEqual([['First', undefined], ['Second', undefined]]);
  });

  it('lets everyone signed in switch workspaces but only system administrators change them', async () => {
    const idp = await kit.provider(), { server } = await kit.boot(oidcOptions(idp), MASTER);
    const root = kit.temporary(), alpha = server.service.createProject({ name: 'alpha', repositoryPath: folder(root, 'alpha') }).id, beta = server.service.createProject({ name: 'beta', repositoryPath: folder(root, 'beta') }).id;
    const team = await ok(call(server, 'token', '/teams', 'POST', { name: 'A' }));
    await ok(call(server, 'token', `/teams/${team.id}/projects/${alpha}`, 'PUT', {}));
    await ok(call(server, 'token', '/teams/default', 'PATCH', { everyone: null }));
    const mia = await signedIn(server, idp, { sub: 'mia', email: 'mia@example.com', name: 'mia', groups: [] });
    await ok(call(server, 'token', `/teams/${team.id}/members/${mia.session.user.id}`, 'PUT', { role: 'admin' }));
    const personal = await ok(call(server, 'token', '/workspaces', 'POST', { name: 'Personal' }));
    await ok(call(server, 'token', '/workspaces/Personal/projects', 'POST', { projectIds: [beta] }));

    // A team member sees the workspaces with only the projects of their teams, in the state too.
    expect((await ok(call(server, mia, '/workspaces'))).map((item: { name: string; projectIds: string[] }) => [item.name, item.projectIds])).toEqual([['Default', [alpha]], ['Personal', []]]);
    expect((await ok(call(server, mia, '/state'))).workspaces.map((item: { name: string }) => item.name)).toEqual(['Default', 'Personal']);
    expect((await ok(call(server, mia, '/projects?workspace=Personal')))).toEqual([]);
    // Creating, renaming, deleting workspaces and moving projects is for system administrators, also for a team admin.
    for (const [path, method, body] of [['/workspaces', 'POST', { name: 'Mine' }], [`/workspaces/${personal.id}`, 'PATCH', { name: 'x' }], [`/workspaces/${personal.id}`, 'DELETE'],
      [`/workspaces/${personal.id}/projects`, 'POST', { projectIds: [alpha] }]] as const) {
      expect(await status(call(server, mia, path, method, body)), `${method} ${path}`).toBe(403);
    }
    expect(server.service.workspaces.list().map((item) => item.name)).toEqual(['Default', 'Personal']);
    expect(server.service.project(alpha).workspaceId).toBeUndefined();
  });
});

import { describe, expect, it } from 'vitest';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { CSRF_HEADER } from '../auth/authentication.js';
import { Access, Permissions, PROJECT_ARGS, isProjectAction, type PermissionRequest } from '../auth/permissions.js';
import { API_ROUTES, Router } from '../http/routes/index.js';
import { ROUTE_PERMISSIONS, missingPermissions } from '../http/routes/permissions.js';
import { route, routeKey } from '../http/routes/context.js';
import { ORGANIZER_TOKEN_ROUTES, RUN_TOKEN_ROUTES } from '../run-tokens.js';
import { VOICE_ROUTE } from '../voice.js';
import type { ControlState } from '../types.js';
import type { RunningControlServer } from '../server.js';
import { WorkRecords } from '../work-records.js';
import { MASTER, call, ok, oidcOptions, openStream, signInTestKit, signedIn, status } from './helpers/sign-in.js';

const { temporary, provider, boot } = signInTestKit();

function folder(name: string): string { const path = join(temporary(), name); mkdirSync(path); return path; }

describe('route permissions', () => {
  it('declares a permission for every API route; a route without one fails this inventory', () => {
    expect(missingPermissions(API_ROUTES)).toEqual([]);
    const keys = new Set(API_ROUTES.map(routeKey));
    // Every declaration belongs to a route (the voice WebSocket is checked when it upgrades).
    expect(Object.keys(ROUTE_PERMISSIONS).filter((key) => !keys.has(key) && key !== VOICE_ROUTE)).toEqual([]);
    // A project action finds its project in the path, unless its rule names the projects itself.
    const unresolved = Object.entries(ROUTE_PERMISSIONS).filter(([key, permission]) => isProjectAction(permission) && !PROJECT_ARGS.some((name) => key.includes(`/:${name}`)));
    expect(unresolved).toEqual([]);
    // What a run token may call is a route of the API too.
    for (const token of [...RUN_TOKEN_ROUTES, ...ORGANIZER_TOKEN_ROUTES]) expect(keys.has(`${token.method} ${token.path}`), token.path).toBe(true);
    // A new route without a declaration is caught.
    expect(missingPermissions([...API_ROUTES, route('POST', 'something-new', () => undefined)])).toEqual(['POST something-new']);
  });

  it('finds the most specific route whatever the declaration order, and refuses duplicates', () => {
    const router = new Router();
    expect(routeKey(router.find('GET', ['tasks', 'search'])!.route)).toBe('GET tasks/search');
    expect(router.find('GET', ['tasks', 'task_1'])!.args).toEqual({ task: 'task_1' });
    expect(routeKey(router.find('POST', ['projects', 'p', 'git', 'merge'])!.route)).toBe('POST projects/:project/git/merge');
    expect(router.find('POST', ['projects', 'p', 'git', 'fetch'])!.args).toEqual({ project: 'p', command: 'fetch' });
    expect(router.find('PATCH', ['plugins', 'acme', 'routes', 'a', 'b'])!.args).toEqual({ plugin: 'acme', '*': 'a/b' });
    expect(router.find('GET', ['tasks', 'task_1', 'unknown'])).toBeUndefined();
    expect(() => new Router([route('GET', 'x/:a', () => undefined), route('GET', 'x/:a', () => undefined)])).toThrow(/twice/);
  });

  it('refuses everyone, also the local user, on a route without a declared permission', async () => {
    const permissions = new Permissions({ state: () => ({ projects: [], tasks: [], runs: [], questions: [], schedules: [] }) as unknown as ControlState, records: () => new WorkRecords(() => ({ tasks: [], runs: [], questions: [] }) as unknown as ControlState), directory: undefined });
    const request: PermissionRequest = { method: 'GET', parts: ['api', 'x'], args: {}, query: new URLSearchParams(), body: async () => undefined };
    await expect(permissions.authorize({ kind: 'local' }, undefined, request)).rejects.toMatchObject({ statusCode: 403 });
    await expect(permissions.authorize({ kind: 'local' }, 'system', request)).resolves.toBeUndefined();
    await expect(permissions.authorize({ kind: 'anonymous' }, 'signed-in', request)).rejects.toMatchObject({ statusCode: 401 });
  });
});

describe('visible state', () => {
  const state = {
    projects: [{ id: 'pa', name: 'A', teamId: 'team_a' }, { id: 'pb', name: 'B', teamId: 'team_b' }], generalWorkspace: { id: 'project_general', name: 'General', general: true },
    tasks: [{ id: 'ta', projectId: 'pa' }, { id: 'tb', projectId: 'pb' }], runs: [{ id: 'ra', taskId: 'ta' }, { id: 'rb', taskId: 'tb' }],
    questions: [{ id: 'qa', runId: 'ra', taskId: 'ta' }, { id: 'qb', runId: 'rb', taskId: 'tb' }],
    events: [{ id: 'ea', taskId: 'ta', runId: null }, { id: 'eb', taskId: null, runId: 'rb' }, { id: 'ec', taskId: null, runId: null, data: { projectId: 'pb' } }, { id: 'ed', taskId: null, runId: null, type: 'auth.sign-in' }],
    messages: [{ id: 'ma', taskId: 'ta' }, { id: 'mb', taskId: 'tb' }], plannerMessages: [{ id: 'pma', projectId: 'pa' }, { id: 'pmb', projectId: 'pb' }],
    schedules: [{ id: 'sa', projectId: 'pa' }, { id: 'sb', projectId: 'pb' }], workflows: [{ id: 'wa', projectId: 'pa' }, { id: 'wb', projectId: 'pb' }, { id: 'wall', projectId: null }],
    terminals: [{ id: 'shell_a', projectId: 'pa' }, { id: 'shell_b', projectId: 'pb' }],
    projectTerminalStatus: { pa: true, pb: false },
    resolvedProviderSettings: { pa: {}, pb: {} }, organizations: { pb: {} }, agentAvailability: { agent: { available: false, runId: 'rb', status: 'running' } }, settings: { systemEnabled: true },
  } as unknown as ControlState;
  const directory = { memberships: () => [{ teamId: 'team_a', role: 'viewer' }], teamOf: (project: { teamId?: string }) => project.teamId ?? 'default' };
  const permissions = new Permissions({ state: () => state, records: () => new WorkRecords(() => state), directory: directory as never });
  const viewer = { kind: 'user', user: { id: 'u', admin: false }, session: {} } as never;

  it('shows a viewer of team A nothing of team B: projects, tasks, runs, questions, journal, schedules, workflows and keyed records', () => {
    const access = permissions.access(viewer), view = permissions.visibleState(state, access) as any, ids = (items: { id: string }[]) => items.map((item) => item.id);
    expect(access.role('pa')).toBe('viewer'); expect(access.sees('pb')).toBe(false); expect(access.sees('project_general')).toBe(false);
    expect([ids(view.projects), ids(view.tasks), ids(view.runs), ids(view.questions), ids(view.events), ids(view.messages), ids(view.plannerMessages), ids(view.schedules), ids(view.workflows)])
      .toEqual([['pa'], ['ta'], ['ra'], ['qa'], ['ea'], ['ma'], ['pma'], ['sa'], ['wa', 'wall']]);
    expect(Object.keys(view.resolvedProviderSettings)).toEqual(['pa']); expect(view.organizations).toEqual({});
    expect(view.projectTerminalStatus).toEqual({});
    expect(permissions.visibleState(state, Access.of(undefined, ['read'])).projectTerminalStatus).toEqual({});
    expect(permissions.visibleState(state, Access.of(new Map([['pa', 'member']]))).projectTerminalStatus).toEqual({ pa: true });
    expect(permissions.visibleState(state, Access.of(new Map([['pb', 'member']]))).projectTerminalStatus).toEqual({ pb: false });
    expect(view.agentAvailability.agent.runId).toBeNull(); expect(view.generalWorkspace).toBeUndefined();
    expect(view.access).toEqual({ roles: { pa: 'viewer' }, actions: expect.objectContaining({ view: 'viewer', run: 'member', manage: 'admin' }) });
    // A state without the journal stays without it, so the stream keeps sending patches.
    const { events: _events, messages: _messages, ...compact } = state as any;
    expect('events' in (permissions.visibleState(compact, access) as any)).toBe(false);
    // The control token, the local user and system administrators see the state unchanged.
    expect(permissions.visibleState(state, permissions.access({ kind: 'control-token' }))).toBe(state);
    expect(permissions.visibleState(state, permissions.access({ kind: 'user', user: { id: 'root', admin: true }, session: {} } as never))).toBe(state);
  });

  it('filters the stream messages: run output, project terminals, files, planning and live updates', () => {
    const scope = permissions.scope(permissions.access(viewer));
    expect(scope.message('terminal', { runId: 'ra', offset: 0, data: 'x' })).toBeDefined();
    expect(scope.message('terminal', { runId: 'rb', offset: 0, data: 'x' })).toBeUndefined();
    // A viewer may not use project terminals, so their output does not reach them either.
    expect(scope.message('terminal', { runId: 'shell_a', offset: 0, data: 'x' })).toBeUndefined();
    expect(scope.message('shells', { projectId: 'pa' })).toBeUndefined();
    expect(scope.message('files', { projectId: 'pa' })).toBeDefined(); expect(scope.message('files', { projectId: 'pb' })).toBeUndefined();
    expect(scope.message('organize', { projectId: 'pb' })).toBeUndefined();
    expect(scope.message('update', { events: state.events, messages: state.messages, runs: [{ id: 'ra' }, { id: 'rb' }], tasks: [{ id: 'ta', journal: { messages: 1, events: [] } }, { id: 'tb', journal: { messages: 1, events: [] } }] })).toEqual({ events: [state.events![0]], messages: [state.messages![0]], runs: [{ id: 'ra' }], tasks: [{ id: 'ta', journal: { messages: 1, events: [] } }] });
    expect(scope.message('plugins', { id: 'acme' })).toEqual({ id: 'acme' });
    expect(scope.message('unknown-type', {})).toBeUndefined();
    // A run created after the scope was made is found in the live state, so its first output is not lost.
    (state.tasks as any[]).push({ id: 'ta2', projectId: 'pa' }); (state.runs as any[]).push({ id: 'ra2', taskId: 'ta2' });
    expect(scope.message('terminal', { runId: 'ra2', offset: 0, data: 'x' })).toBeDefined();
  });
});

describe('authorization on a multi-user service', () => {
  /** Teams A and B own a project each; Vic views A, Mia is a member of A, Ada administers A and Carl is a member of B. */
  async function teams() {
    const idp = await provider(), { server } = await boot(oidcOptions(idp), MASTER);
    const pa = server.service.createProject({ name: 'alpha', repositoryPath: folder('alpha') }).id, pb = server.service.createProject({ name: 'beta', repositoryPath: folder('beta') }).id;
    const a = await ok(call(server, 'token', '/teams', 'POST', { name: 'A' })), b = await ok(call(server, 'token', '/teams', 'POST', { name: 'B' }));
    await ok(call(server, 'token', `/teams/${a.id}/projects/${pa}`, 'PUT', {})); await ok(call(server, 'token', `/teams/${b.id}/projects/${pb}`, 'PUT', {}));
    // Nobody is in the default team by being signed in: only the general workspace belongs to it here.
    await ok(call(server, 'token', '/teams/default', 'PATCH', { everyone: null }));
    const person = async (sub: string, team: string, role: string) => {
      const session = await signedIn(server, idp, { sub, email: `${sub}@example.com`, name: sub, groups: [] });
      await ok(call(server, 'token', `/teams/${team}/members/${session.session.user.id}`, 'PUT', { role }));
      return session;
    };
    const vic = await person('vic', a.id, 'viewer'), mia = await person('mia', a.id, 'member'), ada = await person('ada', a.id, 'admin'), carl = await person('carl', b.id, 'member');
    const ta = server.service.createTask({ projectId: pa, title: 'Alpha work' }), tb = server.service.createTask({ projectId: pb, title: 'Beta secret' });
    return { server, pa, pb, a, b, vic, mia, ada, carl, ta, tb };
  }

  it('scopes dashboard totals to visible projects even when a client requests another team', async () => {
    const { server, pa, pb, vic, ta, tb } = await teams();
    const store = server.service.store;
    for (const id of [ta.id, tb.id]) store.records.task(id)!.status = 'done';
    store.save();
    expect(await ok(call(server, vic, '/dashboard'))).toMatchObject({ recent: { done: 1 }, projects: [{ projectId: pa }] });
    expect(await ok(call(server, vic, `/dashboard?projectId=${pb}`))).toMatchObject({ recent: { done: 0 }, projects: [] });
    expect(await ok(call(server, 'token', '/dashboard'))).toMatchObject({ recent: { done: 2 } });
  });

  it('lets a viewer of team A see team A only, and change nothing', async () => {
    const { server, pa, pb, vic, ta, tb } = await teams();
    // Every task, not only the live ones (the tasks here are in the backlog).
    const state = await ok(call(server, vic, '/state?all=1'));
    expect(state.projects.map((project: any) => project.id)).toEqual([pa]);
    expect(state.tasks.map((task: any) => task.id)).toEqual([ta.id]);
    expect(JSON.stringify(state)).not.toContain(tb.id); expect(JSON.stringify(state)).not.toContain('Beta secret');
    expect(state.access.roles).toEqual({ [pa]: 'viewer' });
    expect((await ok(call(server, vic, '/projects'))).map((project: any) => project.id)).toEqual([pa]);
    expect(await ok(call(server, vic, '/tasks'))).toMatchObject({ items: [{ id: ta.id }], nextCursor: null, total: 1 });
    // A page holds the visible projects' records only, whatever project it asks for.
    expect(await ok(call(server, vic, '/tasks?limit=10'))).toMatchObject({ items: [{ id: ta.id }], nextCursor: null, total: 1 });
    expect(await ok(call(server, vic, `/tasks?projectId=${pb}&limit=10`))).toEqual({ items: [], nextCursor: null, total: 0 });
    // Team B's records are not found, whatever the request.
    for (const [path, method, body] of [[`/tasks/${tb.id}`, 'GET'], [`/tasks/${tb.id}`, 'PATCH', { title: 'x' }], [`/tasks/${tb.id}`, 'DELETE'], [`/tasks/${tb.id}/messages`, 'GET'], [`/projects/${pb}`, 'GET'],
      [`/projects/${pb}/files`, 'GET'], [`/projects/${pb}/git`, 'GET'], ['/tasks', 'POST', { projectId: pb, title: 'x' }], [`/tasks/search?projectId=${pb}&q=Beta`, 'GET'], ['/tasks/archive', 'POST', { taskIds: [tb.id], archived: true }]] as const) {
      expect(await status(call(server, vic, path, method, body)), `${method} ${path}`).toBe(404);
    }
    // Team A: reading works; anything that changes something needs a higher role.
    expect(await status(call(server, vic, `/tasks/${ta.id}`))).toBe(200);
    expect(await status(call(server, vic, `/projects/${pa}/files`))).toBe(200);
    for (const [path, method, body] of [[`/tasks/${ta.id}`, 'PATCH', { title: 'x' }], ['/tasks', 'POST', { projectId: pa, title: 'x' }], [`/tasks/${ta.id}/run`, 'POST', {}],
      ['/tasks/archive', 'POST', { taskIds: [ta.id], archived: true }], [`/projects/${pa}/terminals`, 'GET'], [`/projects/${pa}/files/content`, 'PUT', { path: 'a.txt', content: 'x' }], [`/projects/${pa}`, 'PATCH', { name: 'x' }]] as const) {
      expect(await status(call(server, vic, path, method, body)), `${method} ${path}`).toBe(403);
    }
    expect(server.service.task(tb.id).title).toBe('Beta secret');
  });

  it('gives members work, team admins project settings and system administrators the service', async () => {
    const { server, pa, pb, mia, ada, carl, ta, tb } = await teams();
    const created = await ok(call(server, mia, '/tasks', 'POST', { projectId: pa, title: 'By Mia' }));
    expect(await status(call(server, mia, `/tasks/${ta.id}`, 'PATCH', { title: 'Renamed' }))).toBe(200);
    expect(await status(call(server, mia, `/projects/${pa}/terminals`))).toBe(200);
    // A task cannot be moved into another team's project.
    expect(await status(call(server, mia, `/tasks/${created.id}`, 'PATCH', { projectId: pb }))).toBe(404);
    expect(await status(call(server, carl, `/tasks/${created.id}`, 'PATCH', { projectId: pb }))).toBe(404);
    expect(await status(call(server, mia, `/projects/${pa}`, 'PATCH', { name: 'x' }))).toBe(403);
    // Service-wide changes are for system administrators.
    for (const [path, method, body] of [['/settings', 'PATCH', {}], ['/plugins', 'POST', {}], ['/system/metrics', 'GET'], ['/system/workers', 'GET'], ['/live-sessions', 'GET'], ['/directories', 'GET'], ['/projects', 'POST', { name: 'x', repositoryPath: folder('x') }], ['/agents', 'POST', {}]] as const) {
      expect(await status(call(server, mia, path, method, body)), `${method} ${path}`).toBe(403);
    }
    // Plugin routes run with the service's rights, so they are for system administrators too.
    expect(await status(call(server, ada, '/plugins/acme.tool/routes/anything', 'POST', {}))).toBe(403);
    expect(await status(call(server, ada, `/projects/${pa}`, 'PATCH', { name: 'Alpha 2' }))).toBe(200);
    // A team admin may not point the project at another folder of the server, nor remove it.
    expect(await status(call(server, ada, `/projects/${pa}`, 'PATCH', { repositoryPath: folder('elsewhere') }))).toBe(403);
    expect(await status(call(server, ada, `/projects/${pa}`, 'PATCH', { name: 'Alpha 3', repositoryPath: server.service.project(pa).repositoryPath }))).toBe(200);
    expect(await status(call(server, ada, `/projects/${pa}`, 'DELETE'))).toBe(403);
    expect(await status(call(server, carl, `/tasks/${tb.id}`, 'PATCH', { title: 'Carl was here' }))).toBe(200);
    // The control token acts as a system administrator and sees everything, without an access summary.
    const full = await ok(call(server, 'token', '/state'));
    expect(full.projects.map((project: any) => project.id).sort()).toEqual([pa, pb].sort()); expect(full.access).toBeUndefined();
    expect(await status(call(server, 'token', '/system/metrics'))).toBe(200);
    // Native agents are no workers the service can list.
    expect(await status(call(server, 'token', '/system/workers'))).toBe(409);
  });

  it('lets team admins change worker resources and pick only the worker images a system administrator allows', async () => {
    const { server, pa, mia, ada } = await teams();
    await ok(call(server, 'token', '/settings', 'PATCH', { dockerImage: 'ghcr.io/acme/worker:1', workerImages: ['ghcr.io/acme/python-worker:3.13', 'registry.acme.test/team-a/*'] }));
    expect(await status(call(server, mia, `/projects/${pa}`, 'PATCH', { worker: { cpuLimit: '4' } }))).toBe(403);
    expect(await status(call(server, ada, `/projects/${pa}`, 'PATCH', { worker: { cpuLimit: '4', memoryLimit: '8Gi', timeoutMinutes: 120 } }))).toBe(200);
    // Listed images, images under a listed prefix and the global image need no system administrator.
    for (const image of ['ghcr.io/acme/python-worker:3.13', 'registry.acme.test/team-a/rust:1.80', 'ghcr.io/acme/worker:1']) {
      expect(await status(call(server, ada, `/projects/${pa}`, 'PATCH', { worker: { image } })), image).toBe(200);
    }
    for (const image of ['docker.io/library/ubuntu:latest', 'ghcr.io/acme/python-worker:latest', 'registry.acme.test/team-b/rust:1']) {
      expect(await status(call(server, ada, `/projects/${pa}`, 'PATCH', { worker: { image } })), image).toBe(403);
    }
    // A system administrator may set any image; the team admin may then keep it and change the rest, or clear it.
    expect((await ok(call(server, 'token', `/projects/${pa}`, 'PATCH', { worker: { image: 'docker.io/library/ubuntu:24.04' } }))).worker).toEqual({ image: 'docker.io/library/ubuntu:24.04', cpuLimit: '4', memoryLimit: '8Gi', timeoutMinutes: 120 });
    expect(await status(call(server, ada, `/projects/${pa}`, 'PATCH', { worker: { image: 'docker.io/library/ubuntu:24.04', pidsLimit: 1024 } }))).toBe(200);
    expect((await ok(call(server, ada, `/projects/${pa}`, 'PATCH', { worker: { image: null } }))).worker).toEqual({ cpuLimit: '4', memoryLimit: '8Gi', pidsLimit: 1024, timeoutMinutes: 120 });
    expect(await status(call(server, ada, '/settings', 'PATCH', { workerImages: ['*'] }))).toBe(403);
  });

  it('streams each person only their teams\' records and reconnects them when their access changes', async () => {
    const { server, pa, pb, b, vic, ta, tb } = await teams();
    // Tasks under review are live, so the stream's state holds them.
    for (const item of [ta, tb]) server.service.updateTask(item.id, { status: 'review' });
    const stream = await openStream(server, { cookie: vic.cookie });
    const first = JSON.parse((await stream.next())!);
    expect(first.type).toBe('state'); expect(first.state.tasks.map((task: any) => task.id)).toEqual([ta.id]);
    expect(JSON.stringify(first)).not.toContain(tb.id);
    const hidden = server.service.createTask({ projectId: pb, title: 'Hidden from Vic' });
    const shown = server.service.createTask({ projectId: pa, title: 'Shown to Vic' });
    const seen: string[] = [];
    while (!seen.some((text) => text.includes(shown.id))) { const text = await stream.next(); expect(text).toBeDefined(); seen.push(text!); }
    expect(seen.join('\n')).not.toContain(hidden.id); expect(seen.join('\n')).not.toContain('Hidden from Vic');
    // A change in place of a visible record reaches Vic as a patch of the marked record; one of team B does not.
    await server.service.saveTask({ title: 'Beta renamed' }, tb.id); await server.service.saveTask({ title: 'Alpha renamed' }, ta.id);
    const patched: string[] = [];
    while (!patched.some((text) => text.includes('Alpha renamed'))) { const text = await stream.next(); expect(text).toBeDefined(); patched.push(text!); }
    expect(JSON.parse(patched.find((text) => text.includes('Alpha renamed'))!).patch.collections.tasks.upsert.map((task: any) => task.id)).toEqual([ta.id]);
    expect(patched.join('\n')).not.toContain('Beta renamed');
    expect(patched.join('\n')).not.toContain(tb.id);
    // A removal also discloses an id: only the former audience may receive it, even in a full broadcast.
    server.service.deleteTask(hidden.id);
    server.service.deleteTask(shown.id);
    const removed: string[] = [];
    while (!removed.some((text) => text.includes(shown.id))) { const text = await stream.next(); expect(text).toBeDefined(); removed.push(text!); }
    expect(removed.join('\n')).not.toContain(hidden.id);
    expect(JSON.parse(removed.at(-1)!).records.tasks.remove).toEqual([shown.id]);
    // A visible task moved out of the viewer's scope must be removed without exposing its new fields.
    server.service.updateTask(ta.id, { projectId: pb, title: 'Now private' });
    const moved = JSON.parse((await stream.next())!);
    expect(moved.patch.collections.tasks.remove).toEqual([ta.id]);
    expect(JSON.stringify(moved)).not.toContain('Now private');
    // Moving the project to team B ends Vic's stream; reconnecting gives a state without it.
    await ok(call(server, 'token', `/teams/${b.id}/projects/${pa}`, 'PUT', {}));
    await stream.ended;
    const again = await openStream(server, { cookie: vic.cookie }), state = JSON.parse((await again.next())!).state;
    expect(state.projects).toEqual([]); expect(state.tasks).toEqual([]);
    again.close();
    // Signing out ends the stream at the next broadcast, too.
    const mine = await openStream(server, { cookie: vic.cookie });
    await mine.next();
    await ok(call(server, vic, '/auth/logout', 'POST', {}));
    server.service.createTask({ projectId: pb, title: 'After sign-out' });
    await mine.ended;
  });

  it('shows a workflow of a project only to who sees that project; a shared workflow to everyone signed in', async () => {
    const { server, pa, pb, vic, carl } = await teams();
    const agent = server.service.catalog.createAgent({ name: 'Worker' });
    const workflow = (projectId: string | null) => server.service.workflows.create({ name: `Flow ${projectId}`, projectId, steps: [{ name: 'Work', agentId: agent.id }] });
    const alpha = workflow(pa), beta = workflow(pb), shared = workflow(null);
    expect((await ok(call(server, vic, `/workflows/${alpha.id}`))).id).toBe(alpha.id);
    expect((await ok(call(server, vic, `/workflows/${shared.id}`))).id).toBe(shared.id);
    expect((await ok(call(server, carl, `/workflows/${beta.id}`))).id).toBe(beta.id);
    // Team A cannot read team B's project workflow, nor tell it from a missing one.
    expect(await status(call(server, vic, `/workflows/${beta.id}`))).toBe(404);
    expect(await status(call(server, carl, `/workflows/${alpha.id}`))).toBe(404);
    expect(await status(call(server, vic, '/workflows/workflow_missing'))).toBe(404);
    expect((await ok(call(server, vic, '/workflows'))).map((item: any) => item.id).sort()).toEqual([alpha.id, shared.id].sort());
    // Changing or removing a workflow stays with system administrators, also in the person's own project.
    for (const [path, method, body] of [[`/workflows/${alpha.id}`, 'PATCH', { name: 'x' }], [`/workflows/${alpha.id}`, 'DELETE'], [`/workflows/${beta.id}`, 'PATCH', { name: 'x' }], [`/workflows/${shared.id}`, 'DELETE']] as const) {
      expect(await status(call(server, vic, path, method, body)), `${method} ${path}`).toBe(403);
    }
    expect((await ok(call(server, 'token', `/workflows/${beta.id}`))).id).toBe(beta.id);
  });

  it('keeps each person\'s unsaved task form apart', async () => {
    const { server, vic, mia } = await teams();
    await ok(call(server, vic, '/task-draft', 'PUT', { title: 'Vic draft', description: '' }));
    expect((await ok(call(server, mia, '/task-draft'))).draft).toBeNull();
    expect((await ok(call(server, vic, '/task-draft'))).draft.title).toBe('Vic draft');
    expect((await ok(call(server, 'token', '/task-draft'))).draft).toBeNull();
  });

  it('lets only a system administrator make everyone a team admin, and shows team admins only their teams\' emails', async () => {
    const { server, a, ada, carl, vic } = await teams();
    expect(await status(call(server, ada, `/teams/${a.id}`, 'PATCH', { everyone: 'admin' }))).toBe(403);
    expect(await status(call(server, ada, `/teams/${a.id}`, 'PATCH', { everyone: 'viewer' }))).toBe(200);
    expect(await status(call(server, 'token', `/teams/${a.id}`, 'PATCH', { everyone: 'admin' }))).toBe(200);
    await ok(call(server, 'token', `/teams/${a.id}`, 'PATCH', { everyone: null }));
    const users: any[] = await ok(call(server, ada, '/users')), byId = (id: string) => users.find((user) => user.id === id);
    expect(byId(vic.session.user.id).email).toBe('vic@example.com');
    expect(byId(carl.session.user.id)).toMatchObject({ name: 'carl', teams: [] }); expect(byId(carl.session.user.id).email).toBeUndefined();
    expect((await ok(call(server, 'token', '/users'))).find((user: any) => user.id === carl.session.user.id).email).toBe('carl@example.com');
  });
});

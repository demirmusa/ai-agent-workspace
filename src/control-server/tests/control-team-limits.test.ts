import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ControlService } from '../service.js';
import { launchRuntime } from '../runner.js';
import type { ProjectTeam } from '../types.js';
import { MASTER, call, ok, oidcOptions, signInTestKit, signedIn } from './helpers/sign-in.js';

vi.mock('../runner.js', async importOriginal => ({ ...await importOriginal<typeof import('../runner.js')>(), launchRuntime: vi.fn(() => ({ pid: undefined, stop: async () => {}, pause: async () => 'checkpoint', resume: async () => {}, input: vi.fn() })) }));
const roots: string[] = [], services: ControlService[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map(service => service.close())); vi.clearAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const kit = signInTestKit();

/** A service whose projects belong to the teams the test gives (what the directory does with sign-in); every task has its own project folder. */
async function fixture(teams: Record<string, ProjectTeam>, settings: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'aiws-team-limits-')); roots.push(root);
  const service = await ControlService.open({ dataDir: join(root, 'data'), history: { codexHome: join(root, 'codex'), claudeHome: join(root, 'claude') }, liveSessions: { evidence: async () => ({ processes: [], owners: {} }) } }); services.push(service);
  service.projectTeam = (project) => teams[project.teamId ?? 'default'];
  service.updateSettings({ maxConcurrent: 10, ...settings });
  vi.spyOn(service.history, 'findSession').mockImplementation(async (project: any, provider: any, sessionId: string) => ({ session: { id: `hist_${sessionId}`, sessionId, provider, cwd: project.repositoryPath }, path: '', root: '' }) as any);
  vi.spyOn(service.history, 'assertResume').mockImplementation(() => {});
  const project = (name: string, teamId?: string, more: Record<string, unknown> = {}) => {
    const directory = join(root, name); mkdirSync(directory);
    const created = service.createProject({ name, repositoryPath: directory, ...more });
    if (teamId) service.setProjectTeam(created.id, teamId);
    return created.id;
  };
  let count = 0;
  const task = (projectId: string, title = `Task ${++count}`, more: Record<string, unknown> = {}) => service.createTask({ projectId, title, provider: 'codex', terminalMode: 'pty', ...more });
  const running = () => service.snapshot().tasks.filter(item => item.status === 'running').map(item => item.title).sort();
  return { service, project, task, running };
}
function end(service: ControlService, runId: string, code = 0) { const found = vi.mocked(launchRuntime).mock.calls.find(item => item[2].id === runId)!; found[5].close(code); }
const tick = async (service: ControlService) => { (service as any).tick(); await new Promise(resolve => setTimeout(resolve, 20)); };

describe('team and project limits on concurrent agents', () => {
  it('checks the global, team and project limits together, naming the limit a waiting task meets', async () => {
    const { service, project, task, running } = await fixture({ alpha: { id: 'alpha', name: 'Alpha', maxConcurrent: 2 }, default: { id: 'default', name: 'Default' } }, { maxConcurrent: 4 });
    // Tasks run side by side only in folders of their own: these folders are no Git repositories, so no worktrees.
    const narrow = project('Narrow', 'alpha', { maxConcurrent: 1 }), wide = project('Wide', 'alpha'), wider = project('Wider', 'alpha');
    const other = (name: string) => project(name);
    service.startTask(task(narrow, 'A1').id);
    expect(() => service.startTask(task(narrow).id)).toThrow('All execution slots of this project are occupied (project limit 1).');
    service.startTask(task(wide, 'A2').id);
    // Wider has no limit of its own, but its team is full.
    const waiting = task(wider, 'A3');
    expect(() => service.startTask(waiting.id)).toThrow('All execution slots of team Alpha are occupied (team limit 2).');
    await expect(service.startTaskOrQueue(waiting.id)).resolves.toMatchObject({ queued: true, task: { status: 'ready', queueReason: 'All execution slots of team Alpha are occupied (team limit 2).' } });
    // Another team still starts up to the global limit.
    service.startTask(task(other('B1'), 'B1').id); service.startTask(task(other('B2'), 'B2').id);
    expect(() => service.startTask(task(other('B3')).id)).toThrow('All execution slots are occupied.');
    expect(running()).toEqual(['A1', 'A2', 'B1', 'B2']);
    // The global limit is named first, then the team's, then the project's.
    expect((service as any).launcher.capacityError(service.task(waiting.id))?.message).toBe('All execution slots are occupied.');
    service.updateSettings({ maxConcurrent: 10 });
    expect((service as any).launcher.capacityError(service.task(waiting.id))?.message).toMatch(/team Alpha/);
    // Without its team limit the task starts on the next tick of the ready queue.
    const teams = { alpha: { id: 'alpha', name: 'Alpha' } };
    service.projectTeam = (item) => teams[item.teamId as 'alpha'];
    await tick(service);
    expect(running()).toEqual(['A1', 'A2', 'A3', 'B1', 'B2']);
    expect(service.task(waiting.id).queueReason).toBeUndefined();
  });

  it('lets other teams start while a team at its limit waits, in queue order and with continuations', async () => {
    const { service, project, task, running } = await fixture({ alpha: { id: 'alpha', name: 'Alpha', maxConcurrent: 1 }, beta: { id: 'beta', name: 'Beta' } }, { maxConcurrent: 3, reviewSlot: 'release' });
    const alpha = project('Alpha', 'alpha'), beta = project('Beta', 'beta');
    // Alpha's tasks are first in the queue; the second one meets the team limit and Beta's task starts past it.
    for (const title of ['A1', 'A2']) task(alpha, title, { status: 'ready', priority: 3 });
    const b1 = task(beta, 'B1', { status: 'ready', priority: 1 });
    await tick(service);
    expect(running()).toEqual(['A1', 'B1']);
    const a2 = service.snapshot().tasks.find(item => item.title === 'A2')!;
    expect(a2).toMatchObject({ status: 'ready', queueReason: 'All execution slots of team Alpha are occupied (team limit 1).' });
    // A1 finishes into review and releases its slot: A2 takes the team's slot on the next tick.
    const a1 = service.snapshot().tasks.find(item => item.title === 'A1')!;
    { const run = service.run(a1.currentRunId!); run.sessionId = randomUUID(); service.store.scheduleSave({ runs: [run] }); } end(service, a1.currentRunId!);
    { const stored = service.task(a1.id); stored.pullRequest = { number: 7, url: 'https://code.example/pr/7' }; service.store.scheduleSave({ tasks: [stored] }); }
    end(service, service.task(b1.id).currentRunId!);
    await tick(service);
    expect(running()).toEqual(['A2']);
    // A follow-up on A1 waits for its team, not for the global limit, and holds no global slot meanwhile.
    await expect(service.sendTaskMessage(a1.id, { text: 'Rename the helper', continueSession: true })).resolves.toBeNull();
    expect(service.task(a1.id)).toMatchObject({ status: 'ready', queueReason: 'All execution slots of team Alpha are occupied (team limit 1).', queuedContinuation: { awaitingSlot: true } });
    expect(service.snapshot().events.filter(event => event.taskId === a1.id && event.type === 'queued').at(-1)?.message).toBe('All execution slots of team Alpha are occupied (team limit 1). The continuation starts when a slot frees up.');
    // With one global slot left after A2, B2 starts only because the waiting follow-up does not reserve it.
    service.updateSettings({ maxConcurrent: 2 });
    service.startTask(task(beta, 'B2').id);
    expect(running()).toEqual(['A2', 'B2']);
    // When A2 ends, the continuation takes the team's slot ahead of Alpha's other ready tasks.
    task(alpha, 'A3', { status: 'ready' });
    end(service, service.task(a2.id).currentRunId!);
    await tick(service);
    await vi.waitFor(() => expect(running()).toEqual(['A1', 'B2']));
    expect(service.snapshot().tasks.find(item => item.title === 'A3')).toMatchObject({ status: 'ready', queueReason: expect.stringMatching(/team Alpha|All execution slots are occupied/) });
  });

  it('keeps the project limit between 1 and the bound of the execution mode', async () => {
    const { service, project } = await fixture({});
    const id = project('Bounded');
    expect(() => service.updateProject(id, { maxConcurrent: 51 })).toThrow('Project maxConcurrent must be between 1 and 50 in native execution mode.');
    expect(() => service.updateSettings({ maxConcurrent: 51 })).toThrow('maxConcurrent must be between 1 and 50 in native execution mode.');
    expect(service.snapshot().executionBackends?.map(backend => [backend.id, backend.capabilities.maxConcurrent])).toEqual([['native', 50], ['docker', 50], ['kubernetes', 500]]);
  });
});

describe('team limits with sign-in', () => {
  it('lets only system administrators set them, audits each change, shows them per project and keeps them after a restart', async () => {
    const idp = await kit.provider(), { server, data } = await kit.boot(oidcOptions(idp), MASTER);
    const ada = await signedIn(server, idp, { sub: 'ada', email: 'ada@example.com', name: 'Ada', groups: [] });
    const vic = await signedIn(server, idp, { sub: 'vic', email: 'vic@example.com', name: 'Vic', groups: [] });
    const team = await ok(call(server, 'token', '/teams', 'POST', { name: 'Platform', maxConcurrent: 1, members: [{ userId: ada.session.user.id, role: 'admin' }] }));
    expect(team.maxConcurrent).toBe(1);
    const folder = (name: string) => { const path = join(kit.temporary(), name); mkdirSync(path); return path; };
    const api = server.service.createProject({ name: 'api', repositoryPath: folder('api') }).id, web = server.service.createProject({ name: 'web', repositoryPath: folder('web') }).id;
    const other = server.service.createProject({ name: 'other', repositoryPath: folder('other') }).id;
    await ok(call(server, 'token', `/teams/${team.id}/projects/${api}`, 'PUT', {})); await ok(call(server, 'token', `/teams/${team.id}/projects/${web}`, 'PUT', {}));
    // A team admin edits the team but cannot raise its limit; sending the current value back is no change.
    expect(await call(server, ada, `/teams/${team.id}`, 'PATCH', { maxConcurrent: 5 })).toMatchObject({ status: 403, body: { error: 'Only a system administrator may change the agent limit of a team.' } });
    expect((await ok(call(server, ada, `/teams/${team.id}`, 'PATCH', { description: 'Backend', maxConcurrent: 1 }))).maxConcurrent).toBe(1);
    for (const maxConcurrent of [0, 51, 1.5, 'two']) expect((await call(server, 'token', `/teams/${team.id}`, 'PATCH', { maxConcurrent })).status).toBe(400);
    expect((await ok(call(server, 'token', `/teams/${team.id}`, 'PATCH', { maxConcurrent: 2 }))).maxConcurrent).toBe(2);
    const audit = server.service.auditLog.query({ teamId: team.id, type: 'team.changed' }, 50).items;
    expect(audit.map(record => [record.message, record.data])).toContainEqual(['The control token changed maxConcurrent of team Platform.', expect.objectContaining({ changed: ['maxConcurrent'], maxConcurrent: 2, previousMaxConcurrent: 1 })]);
    // Each project shows the team that owns it with the team's limit; a person sees only the projects of their teams.
    expect((await ok(call(server, 'token', '/state'))).projectTeams).toMatchObject({ [api]: { id: team.id, name: 'Platform', maxConcurrent: 2 }, [web]: { id: team.id, maxConcurrent: 2 }, [other]: { id: 'default', name: 'Default' } });
    expect(Object.keys((await ok(call(server, vic, '/state'))).projectTeams)).toEqual([other, 'project_general']);
    // The run launcher counts both projects of the team against its limit.
    const start = (projectId: string, title: string) => server.service.startTask(server.service.createTask({ projectId, title, provider: 'codex', terminalMode: 'pty' }).id);
    start(api, 'One'); start(web, 'Two');
    expect(() => start(api, 'Three')).toThrow('All execution slots of team Platform are occupied (team limit 2).');
    start(other, 'Elsewhere');
    // Clearing the limit removes it; the next value survives a restart in auth.json.
    expect((await ok(call(server, 'token', `/teams/${team.id}`, 'PATCH', { maxConcurrent: null }))).maxConcurrent).toBeUndefined();
    expect((await ok(call(server, 'token', '/state'))).projectTeams[api]).toEqual({ id: team.id, name: 'Platform' });
    await ok(call(server, 'token', `/teams/${team.id}`, 'PATCH', { maxConcurrent: 3 }));
    await kit.stop(server);
    const restarted = await kit.start(data, oidcOptions(idp), MASTER);
    expect(restarted.service.projectTeam(restarted.service.project(api))).toEqual({ id: team.id, name: 'Platform', maxConcurrent: 3 });
  });
});

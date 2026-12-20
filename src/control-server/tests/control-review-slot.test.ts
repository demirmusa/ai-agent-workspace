import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ControlService } from '../service.js';
import { launchRuntime } from '../runner.js';

vi.mock('../runner.js', async importOriginal => ({ ...await importOriginal<typeof import('../runner.js')>(), launchRuntime: vi.fn(() => ({ pid: undefined, stop: async () => {}, pause: async () => 'checkpoint', resume: async () => {}, input: vi.fn() })) }));
const roots: string[] = [], services: ControlService[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map(service => service.close())); vi.clearAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** One slot in total; every task has its own project folder, so only the slot limit keeps tasks apart. */
async function fixture(settings: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'aiws-review-slot-')); roots.push(root);
  const service = await ControlService.open({ dataDir: join(root, 'data'), history: { codexHome: join(root, 'codex'), claudeHome: join(root, 'claude') }, liveSessions: { evidence: async () => ({ processes: [], owners: {} }) } }); services.push(service);
  service.updateSettings({ maxConcurrent: 1, ...settings });
  vi.spyOn(service.history, 'findSession').mockImplementation(async (project: any, provider: any, sessionId: string) => ({ session: { id: `hist_${sessionId}`, sessionId, provider, cwd: project.repositoryPath }, path: '', root: '' }) as any);
  vi.spyOn(service.history, 'assertResume').mockImplementation(() => {});
  const make = (title: string, project: Record<string, unknown> = {}, task: Record<string, unknown> = {}) => {
    const directory = join(root, title); mkdirSync(directory);
    const created = service.createProject({ name: title, repositoryPath: directory, ...project });
    return service.createTask({ projectId: created.id, title, provider: 'codex', terminalMode: 'pty', ...task });
  };
  /** Runs the task to a successful end; it then waits in review with an open pull request. */
  const reviewed = (task: { id: string }) => {
    const run = service.startTask(task.id); { const stored = service.run(run.id); stored.sessionId = randomUUID(); service.store.scheduleSave({ runs: [stored] }); } end(service, run.id);
    const stored = service.task(task.id); expect(stored.status).toBe('review');
    stored.pullRequest = { number: 7, url: 'https://code.example/pr/7' };
  };
  const running = () => service.snapshot().tasks.filter(task => task.status === 'running').map(task => task.title);
  return { service, make, reviewed, running };
}
function end(service: ControlService, runId: string, code = 0) { const call = vi.mocked(launchRuntime).mock.calls.find(call => call[2].id === runId)!; call[5].close(code); }

describe('execution slot of a task in review', () => {
  it('is kept by default: the next task waits and a follow-up on the reviewed task starts at once', async () => {
    const { service, make, reviewed, running } = await fixture();
    expect(service.snapshot().settings.reviewSlot).toBe('keep');
    const first = make('First'); reviewed(first);
    const second = make('Second');
    expect(() => service.startTask(second.id)).toThrow(/slots/);
    await expect(service.startTaskOrQueue(second.id)).resolves.toMatchObject({ queued: true, task: { status: 'ready', queueReason: expect.stringContaining('slots') } });
    // The reviewed task still holds its slot, so answering its review needs no other one.
    await expect(service.sendTaskMessage(first.id, { text: 'Rename the helper', continueSession: true })).resolves.not.toBeNull();
    expect(running()).toEqual(['First']);
    expect(service.task(second.id).status).toBe('ready');
  });

  it('is released when the option is on: a second task starts, and a follow-up waits for a free slot ahead of ready tasks', async () => {
    const { service, make, reviewed, running } = await fixture({ reviewSlot: 'release' });
    const first = make('First'); reviewed(first);
    const second = service.startTask(make('Second').id);
    expect(running()).toEqual(['Second']);
    await expect(service.sendTaskMessage(first.id, { text: 'Rename the helper', continueSession: true })).resolves.toBeNull();
    expect(service.task(first.id)).toMatchObject({ status: 'ready', queueReason: expect.stringContaining('slots'), queuedContinuation: { instruction: 'Rename the helper', awaitingSlot: true } });
    const waiting = make('Waiting', {}, { status: 'ready' });
    (service as any).tick(); await new Promise(resolve => setTimeout(resolve, 20));
    expect(running()).toEqual(['Second']);
    end(service, second.id);
    (service as any).tick();
    await vi.waitFor(() => expect(running()).toEqual(['First']));
    expect(service.task(first.id).historyResume?.initialMessage).toBe('Rename the helper');
    expect(service.task(waiting.id).status).toBe('ready');
  });

  it('makes a conflict recovery of a released task wait for a free slot', async () => {
    const { service, make, reviewed, running } = await fixture({ reviewSlot: 'release' });
    const first = make('First'); reviewed(first);
    const second = service.startTask(make('Second').id);
    // What delivery does when the code host reports the pull request as conflicting.
    Object.assign(service.task(first.id), { status: 'ready', queuedContinuation: { instruction: 'Resolve the conflicts', confirmationRequired: false, mergeRecovery: true } }); service.store.scheduleSave({ tasks: [service.task(first.id)] });
    (service as any).tick();
    await vi.waitFor(() => expect(service.task(first.id).queueReason).toMatch(/slots/));
    expect(running()).toEqual(['Second']);
    end(service, second.id);
    (service as any).tick();
    await vi.waitFor(() => expect(running()).toEqual(['First']));
  });

  it('follows the project setting before the global one', async () => {
    const { service, make, reviewed } = await fixture({ reviewSlot: 'release' });
    const kept = make('Kept', { reviewSlot: 'keep' }); reviewed(kept);
    expect(service.snapshot().projects.find(project => project.id === kept.projectId)?.reviewSlot).toBe('keep');
    const next = make('Next');
    expect(() => service.startTask(next.id)).toThrow(/slots/);
    // null returns the project to the global setting.
    expect(service.updateProject(kept.projectId, { reviewSlot: null }).reviewSlot).toBeUndefined();
    expect(service.startTask(next.id).taskId).toBe(next.id);

    // With the global setting back on keep, the inheriting project holds the slot again until it releases it itself.
    service.updateSettings({ reviewSlot: 'keep' }); end(service, service.task(next.id).currentRunId!);
    const third = make('Third');
    expect(() => service.startTask(third.id)).toThrow(/slots/);
    service.updateProject(kept.projectId, { reviewSlot: 'release' });
    expect(service.startTask(third.id).taskId).toBe(third.id);
  });

  it('rejects invalid values', async () => {
    const { service, make } = await fixture();
    expect(() => service.updateSettings({ reviewSlot: 'free' })).toThrow(/reviewSlot/);
    const task = make('Project');
    expect(() => service.updateProject(task.projectId, { reviewSlot: true })).toThrow(/reviewSlot/);
    expect(service.updateProject(task.projectId, { reviewSlot: 'release' }).reviewSlot).toBe('release');
    // Leaving the field out keeps the project's choice.
    expect(service.updateProject(task.projectId, { name: 'Renamed' }).reviewSlot).toBe('release');
  });
});

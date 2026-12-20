import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlService } from '../service.js';
import { prepareRuntime } from '../runner.js';
import { withRunTimeout } from '../execution-backends/docker.js';
import { cpuMillicores, DEFAULT_WORKER_RESOURCES, memoryBytes, resolveWorker, validateProjectWorker, validateWorkerImages, validateWorkerResources, workerChangeNeedsSystem, workerImageAllowed } from '../execution-backends/worker.js';
import type { RuntimeCallbacks } from '../execution-backends/index.js';
import type { Run } from '../types.js';

const roots: string[] = [], services: ControlService[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await Promise.all(services.splice(0).map((service) => service.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'aiws-worker-settings-')); roots.push(root);
  const folder = (name: string): string => { const path = join(root, name); mkdirSync(path); return path; };
  const dataDir = join(root, 'data');
  const service = await ControlService.open({ dataDir, history: { codexHome: join(root, 'codex'), claudeHome: join(root, 'claude') }, liveSessions: { evidence: async () => ({ processes: [], owners: {} }) } });
  services.push(service);
  return { service, folder, dataDir };
}
/** The docker arguments of a turn of `task`, with the worker its project resolves to. */
function dockerArgs(service: ControlService, taskId: string): string[] {
  const task = service.task(taskId), project = service.project(task.projectId);
  const run = { id: `run_${taskId}`, taskId, provider: 'command', executionMode: 'docker', terminalMode: 'stream', status: 'running' } as unknown as Run;
  return prepareRuntime(project, task, run, 'Work', { worker: resolveWorker(service.snapshot().settings, project), controlUrl: 'http://control:4317' }).args;
}
const flag = (args: string[], name: string): string | undefined => { const index = args.indexOf(name); return index < 0 ? undefined : args[index + 1]; };

describe('worker quantities', () => {
  it('reads Kubernetes CPU and memory quantities', () => {
    expect(['250m', '0.5', '2', '1.25', '128'].map(cpuMillicores)).toEqual([250, 500, 2000, 1250, 128_000]);
    expect(['512Mi', '4Gi', '1G', '1.5Gi', '64Mi', '1Ti'].map(memoryBytes)).toEqual([512 * 1024 ** 2, 4 * 1024 ** 3, 1e9, 1.5 * 1024 ** 3, 64 * 1024 ** 2, 1024 ** 4]);
    for (const value of ['', '-1', '2 ', '1.2345', '0x10', '2e3', '500mi', '1.5m']) expect(cpuMillicores(value), value).toBeUndefined();
    for (const value of ['', '-1Gi', '4gb', '4g', '1Pi', '512 Mi', '1e9']) expect(memoryBytes(value), value).toBeUndefined();
  });

  it('rejects invalid, negative and huge values and requests above their limits', () => {
    for (const [input, message] of [
      [{ cpuLimit: '-1' }, 'worker.cpuLimit must be a Kubernetes CPU quantity'], [{ cpuLimit: '500' }, 'worker.cpuLimit must be'], [{ cpuRequest: '1m' }, 'worker.cpuRequest must be'],
      [{ memoryLimit: '4g' }, 'worker.memoryLimit must be a Kubernetes memory quantity'], [{ memoryLimit: '2Ti' }, 'worker.memoryLimit must be'], [{ memoryRequest: '1Mi' }, 'worker.memoryRequest must be'],
      [{ pidsLimit: 10 }, 'worker.pidsLimit must be a whole number of processes from 64 to 65536'], [{ pidsLimit: 1.5 }, 'worker.pidsLimit'], [{ pidsLimit: '512' }, 'worker.pidsLimit'],
      [{ timeoutMinutes: 0 }, 'worker.timeoutMinutes must be a whole number of minutes from 1 to 10080'], [{ timeoutMinutes: 10081 }, 'worker.timeoutMinutes'],
      [{ cpuRequest: '3' }, 'worker.cpuRequest cannot be more than worker.cpuLimit'], [{ memoryLimit: '256Mi' }, 'worker.memoryRequest cannot be more than worker.memoryLimit'],
      [{ cpus: 2 }, 'Unknown worker field: cpus'], [[], 'worker must be'],
    ] as const) expect(() => validateWorkerResources(input), JSON.stringify(input)).toThrow(message);
    expect(() => validateProjectWorker({ image: 'not an image' }, undefined)).toThrow('worker.image must be an image reference');
    expect(() => validateProjectWorker({ image: '-rm' }, undefined)).toThrow('worker.image must be');
    for (const image of ['ghcr.io/acme/../evil:1', 'ghcr.io//acme/py:1', 'ghcr.io/acme/./py:1', 'ghcr.io/acme/py/.', 'ghcr.io/acme/py:1..2']) expect(() => validateProjectWorker({ image }, undefined), image).toThrow('worker.image must be an image reference');
    for (const entry of ['ghcr.io/acme/../*', 'ghcr.io//*', 'ghcr.io/acme/./*']) expect(() => validateWorkerImages([entry]), entry).toThrow('is not an image reference or a prefix ending in *');
    expect(() => validateProjectWorker({ cpuRequest: '2', cpuLimit: '1' }, undefined)).toThrow('worker.cpuRequest cannot be more than worker.cpuLimit');
    expect(validateWorkerResources({ cpuLimit: 4, memoryLimit: ' 8Gi ' })).toEqual({ ...DEFAULT_WORKER_RESOURCES, cpuLimit: '4', memoryLimit: '8Gi' });
  });

  it('merges a project change into its own values: null or empty clears a field, null clears them all', () => {
    const previous = validateProjectWorker({ image: 'ghcr.io/acme/py:1', cpuLimit: '4' }, undefined);
    expect(previous).toEqual({ image: 'ghcr.io/acme/py:1', cpuLimit: '4' });
    expect(validateProjectWorker(undefined, previous)).toEqual(previous);
    expect(validateProjectWorker({ memoryLimit: '8Gi', image: '' }, previous)).toEqual({ cpuLimit: '4', memoryLimit: '8Gi' });
    expect(validateProjectWorker({ image: null, cpuLimit: null }, previous)).toBeUndefined();
    expect(validateProjectWorker(null, previous)).toBeUndefined();
  });

  it('resolves a project worker from its own values and the global ones, lowering requests to the limits', () => {
    const settings = { dockerImage: 'ghcr.io/acme/worker:1', worker: { ...DEFAULT_WORKER_RESOURCES } };
    expect(resolveWorker(settings)).toEqual({ image: 'ghcr.io/acme/worker:1', ...DEFAULT_WORKER_RESOURCES });
    expect(resolveWorker(settings, { worker: { image: 'ghcr.io/acme/py:1', cpuLimit: '100m', memoryLimit: '256Mi', timeoutMinutes: 30 } }))
      .toEqual({ image: 'ghcr.io/acme/py:1', cpuRequest: '100m', cpuLimit: '100m', memoryRequest: '256Mi', memoryLimit: '256Mi', pidsLimit: 512, timeoutMinutes: 30 });
  });

  it('selects provider and purpose defaults below project overrides and validates the image', () => {
    const settings = { dockerImage: 'base:1', worker: { ...DEFAULT_WORKER_RESOURCES } };
    const profile = { task: { image: 'small:1', cpuRequest: '400m' }, assistant: { image: 'planner:1', memoryLimit: '256Mi' } };
    vi.stubEnv('AIWS_CONTROL_WORKER_PROFILES', JSON.stringify({ codex: profile }));
    expect(resolveWorker(settings, undefined, 'codex')).toMatchObject(profile.task);
    expect(resolveWorker(settings, { worker: { image: 'project:1', cpuLimit: '100m' } }, 'codex')).toMatchObject({ image: 'project:1', cpuRequest: '100m' });
    expect(resolveWorker(settings, undefined, 'codex', 'assistant')).toMatchObject({ ...profile.assistant, memoryRequest: '256Mi' });
    for (const provider of ['command', 'claude'] as const) expect(resolveWorker(settings, undefined, provider).image).toBe(settings.dockerImage);
    vi.stubEnv('AIWS_CONTROL_WORKER_PROFILES', '{"codex":{"task":{"image":"../bad"}}}');
    expect(() => resolveWorker(settings, undefined, 'codex')).toThrow(/image reference/);
    vi.stubEnv('AIWS_CONTROL_WORKER_PROFILES', '{broken');
    expect(() => resolveWorker(settings, undefined, 'codex')).toThrow(/valid JSON/);
    expect(resolveWorker({ ...settings, executionMode: 'native' }, undefined, 'codex').image).toBe(settings.dockerImage);
  });

  it('needs a system administrator only for a new image outside the allow-list', () => {
    const settings = { dockerImage: 'ghcr.io/acme/worker:1', workerImages: ['ghcr.io/acme/py:3.13', 'registry.acme.test/team-a/*'] };
    expect(workerChangeNeedsSystem({ cpuLimit: '4' }, undefined, settings)).toBe(false);
    expect(workerChangeNeedsSystem({ image: null }, { worker: { image: 'x/y:1' } }, settings)).toBe(false);
    expect(workerChangeNeedsSystem({ image: 'x/y:1' }, { worker: { image: 'x/y:1' } }, settings)).toBe(false);
    expect(workerChangeNeedsSystem({ image: ' ghcr.io/acme/py:3.13 ' }, undefined, settings)).toBe(false);
    expect(workerChangeNeedsSystem({ image: 'registry.acme.test/team-a/go:1' }, undefined, settings)).toBe(false);
    expect(workerChangeNeedsSystem({ image: 'registry.acme.test/team-ab/go:1' }, undefined, settings)).toBe(true);
    expect(workerChangeNeedsSystem({ image: 'ghcr.io/acme/py:latest' }, undefined, settings)).toBe(true);
    // A prefix cannot be left with `..` or `//`.
    for (const image of ['registry.acme.test/team-a/../evil:1', 'registry.acme.test/team-a//evil:1', 'registry.acme.test/team-a/./evil:1']) {
      expect(workerImageAllowed(image, settings), image).toBe(false); expect(workerChangeNeedsSystem({ image }, undefined, settings), image).toBe(true);
    }
  });
});

describe('worker settings', () => {
  it('stores global defaults and the image allow-list, and fills defaults into older settings files', async () => {
    const { service, dataDir } = await fixture();
    expect(service.snapshot().settings).toMatchObject({ dockerImage: 'aiws-control-worker:local', worker: DEFAULT_WORKER_RESOURCES, workerImages: [] });
    const saved = service.updateSettings({ worker: { cpuLimit: '4', memoryLimit: '8Gi' }, workerImages: ['ghcr.io/acme/*', 'ghcr.io/acme/*', 'ghcr.io/other/py:1'] });
    expect(saved).toMatchObject({ worker: { ...DEFAULT_WORKER_RESOURCES, cpuLimit: '4', memoryLimit: '8Gi' }, workerImages: ['ghcr.io/acme/*', 'ghcr.io/other/py:1'] });
    expect(() => service.updateSettings({ workerImages: ['*'] })).toThrow('workerImages: "*" is not an image reference');
    expect(() => service.updateSettings({ dockerImage: 'bad image' })).toThrow('dockerImage must be an image reference');
    expect(() => service.updateSettings({ worker: { timeoutMinutes: -5 } })).toThrow('worker.timeoutMinutes');
    await service.close(); services.splice(0);
    const file = join(dataDir, 'settings.json'), stored = JSON.parse(readFileSync(file, 'utf8'));
    delete stored.workerImages; stored.worker = { cpuLimit: '3' }; writeFileSync(file, JSON.stringify(stored));
    const reopened = await ControlService.open({ dataDir, history: { codexHome: join(dataDir, '..', 'codex'), claudeHome: join(dataDir, '..', 'claude') }, liveSessions: { evidence: async () => ({ processes: [], owners: {} }) } });
    services.push(reopened);
    expect(reopened.snapshot().settings).toMatchObject({ worker: { ...DEFAULT_WORKER_RESOURCES, cpuLimit: '3' }, workerImages: [] });
  });

  it('runs projects in Docker with their own image and limits, as the worker user', async () => {
    const { service, folder } = await fixture();
    service.updateSettings({ dockerImage: 'ghcr.io/acme/worker:1' });
    const node = service.createProject({ name: 'Node', repositoryPath: folder('node') });
    const python = service.createProject({ name: 'Python', repositoryPath: folder('python'), worker: { image: 'ghcr.io/acme/python-worker:3.13', cpuLimit: '500m', memoryLimit: '1536Mi', pidsLimit: 2048 } });
    const ours = service.createTask({ projectId: node.id, title: 'Node work', provider: 'command', command: { executable: 'tool', args: [] } });
    const theirs = service.createTask({ projectId: python.id, title: 'Python work', provider: 'command', command: { executable: 'tool', args: [] } });
    const a = dockerArgs(service, ours.id), b = dockerArgs(service, theirs.id);
    expect([flag(a, '--cpus'), flag(a, '--memory'), flag(a, '--pids-limit'), flag(a, '--user')]).toEqual(['2', '4g', '512', '1000:1000']);
    expect(a.slice(-2)).toEqual(['ghcr.io/acme/worker:1', 'tool']);
    expect([flag(b, '--cpus'), flag(b, '--memory'), flag(b, '--pids-limit'), flag(b, '--user')]).toEqual(['0.5', '1536m', '2048', '1000:1000']);
    expect(b.slice(-2)).toEqual(['ghcr.io/acme/python-worker:3.13', 'tool']);
    // A memory limit that is no whole number of KiB goes to Docker in bytes.
    service.updateProject(node.id, { worker: { memoryLimit: '1G' } });
    expect(flag(dockerArgs(service, ours.id), '--memory')).toBe('1000000000');
    // Changing the global defaults reaches every project that does not set its own.
    service.updateSettings({ worker: { cpuLimit: '3' } });
    expect([flag(dockerArgs(service, ours.id), '--cpus'), flag(dockerArgs(service, theirs.id), '--cpus')]).toEqual(['3', '0.5']);
    expect(() => service.updateProject(python.id, { worker: { memoryLimit: '-1Gi' } })).toThrow('worker.memoryLimit');
    expect(() => service.updateProject(python.id, { worker: { cpuRequest: '1' } })).toThrow('worker.cpuRequest cannot be more than worker.cpuLimit');
    expect(service.project(python.id).worker).toEqual({ image: 'ghcr.io/acme/python-worker:3.13', cpuLimit: '500m', memoryLimit: '1536Mi', pidsLimit: 2048 });
    expect(service.updateProject(python.id, { worker: null }).worker).toBeUndefined();
  });

  it('stops a Docker worker at its run timeout, not counting paused time', async () => {
    vi.useFakeTimers();
    const output: string[] = [], closed: Array<[number, string | undefined]> = [];
    let inner: RuntimeCallbacks | undefined;
    const handle = { pid: 1, pause: vi.fn(async () => 'suspended' as const), resume: vi.fn(async () => {}), stop: vi.fn(async () => { inner!.close(137); }) };
    const guarded = withRunTimeout(2, { output: (_stream, text) => output.push(text), close: (code, error) => closed.push([code, error]) }, (callbacks) => { inner = callbacks; return handle; });
    await vi.advanceTimersByTimeAsync(60_000);
    await guarded.pause();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(handle.stop).not.toHaveBeenCalled();
    await guarded.resume();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(handle.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(handle.stop).toHaveBeenCalledOnce();
    expect(output.join('')).toContain('run timeout (2 minutes)');
    expect(closed).toEqual([[137, 'The worker ran longer than its run timeout (2 minutes) and was stopped.']]);
    // A worker that ends by itself leaves no timer behind.
    const quick = withRunTimeout(1, { output: () => {}, close: () => {} }, (callbacks) => { inner = callbacks; return { ...handle, stop: vi.fn(async () => {}) }; });
    inner!.close(0); await vi.advanceTimersByTimeAsync(120_000);
    expect(vi.getTimerCount()).toBe(0); void quick;
  });
});

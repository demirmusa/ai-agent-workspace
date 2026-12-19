import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { ControlService } from '../service.js';
import { executionBackends, type AgentPaths, type ExecutionBackend, type LaunchSpec, type PreparedLaunch, type ReattachSpec, type RuntimeCallbacks, type RuntimeHandle } from '../execution-backends/index.js';
import { prepareRuntime } from '../runner.js';
import type { Run } from '../types.js';
import { defaultWorker } from '../execution-backends/worker.js';
import { everyProvider } from './helpers/every-provider.js';

/**
 * A backend outside the core, the shape of a remote one (Kubernetes): the agent runs elsewhere, sees its own paths,
 * has no terminal and cannot pause, and is found again after a service restart.
 */
class RemoteTestBackend implements ExecutionBackend {
  readonly id = 'test-remote';
  readonly name = 'Remote test workers';
  readonly label = 'Uzak test worker\'ları';
  readonly capabilities = { host: false, pause: false, pty: false };
  launches: Array<{ spec: LaunchSpec; prepared: PreparedLaunch; callbacks: RuntimeCallbacks; handle: RuntimeHandle & { stop: ReturnType<typeof vi.fn>; detach: ReturnType<typeof vi.fn> } }> = [];
  reattached: Array<{ spec: ReattachSpec; callbacks: RuntimeCallbacks }> = [];
  cleaned: string[] = [];
  /** What reattach finds: the agent still working, or nothing. */
  alive = true;
  agentPaths(): AgentPaths { return { workspace: '/remote/workspace', input: '/remote/input', skills: '/remote/skills', join: posix.join }; }
  prepare(spec: LaunchSpec): PreparedLaunch {
    return { executable: 'remote-worker', args: ['submit', spec.run.id, spec.invocation.executable, ...spec.invocation.args], input: spec.invocation.input, env: { AIWS_CONTROL_TOKEN: spec.options.token ?? '' } };
  }
  launch(spec: LaunchSpec, prepared: PreparedLaunch, callbacks: RuntimeCallbacks): RuntimeHandle {
    const handle = this.handle(callbacks);
    this.launches.push({ spec, prepared, callbacks, handle });
    return handle;
  }
  async reattach(spec: ReattachSpec, callbacks: RuntimeCallbacks): Promise<RuntimeHandle | undefined> {
    this.reattached.push({ spec, callbacks });
    return this.alive ? this.handle(callbacks) : undefined;
  }
  async cleanup(run: Run): Promise<void> { this.cleaned.push(run.id); }
  private handle(callbacks: RuntimeCallbacks) {
    return { pid: undefined, pause: vi.fn(async () => 'suspended' as const), resume: vi.fn(async () => {}), detach: vi.fn(), stop: vi.fn(async () => { callbacks.close(137, 'Removed.'); }) };
  }
}

const roots: string[] = [], services: ControlService[] = [];
let backend: RemoteTestBackend;
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()));
  executionBackends.unregister('test-remote');
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function open(dataDir: string): Promise<ControlService> {
  const service = await ControlService.open({ dataDir: everyProvider(dataDir), history: { codexHome: join(dataDir, '..', 'codex'), claudeHome: join(dataDir, '..', 'claude') }, liveSessions: { evidence: async () => ({ processes: [], owners: {} }) } });
  services.push(service); return service;
}
async function fixture() {
  backend = new RemoteTestBackend(); executionBackends.register(backend);
  const root = mkdtempSync(join(tmpdir(), 'aiws-backends-')); roots.push(root);
  const workspace = join(root, 'workspace'); mkdirSync(workspace);
  const dataDir = join(root, 'data'), service = await open(dataDir);
  const project = service.createProject({ name: 'Remote', repositoryPath: workspace });
  service.updateSettings({ executionMode: 'test-remote' });
  return { service, project, dataDir };
}

describe('execution backends', () => {
  it('lists native, Docker and Kubernetes as the built-in execution modes', () => {
    expect(executionBackends.ids()).toEqual(['native', 'docker', 'kubernetes']);
    expect(executionBackends.capabilities('native')).toEqual({ host: true, pause: true, pty: true });
    expect(executionBackends.capabilities('docker')).toEqual({ host: false, pause: true, pty: true });
    // A run of a backend that is no longer registered can do nothing that needs one.
    expect(executionBackends.capabilities('removed')).toEqual({ host: false, pause: false, pty: false });
    expect(() => executionBackends.require('removed')).toThrow('Unknown execution mode: removed. Choose native, docker or kubernetes.');
  });

  it('accepts a registered backend as the execution mode and lists it in the state', async () => {
    const { service } = await fixture();
    expect(service.snapshot().settings.executionMode).toBe('test-remote');
    expect(service.snapshot().executionBackends?.map((item) => item.id)).toEqual(['native', 'docker', 'kubernetes', 'test-remote']);
    expect(service.snapshot().executionBackends?.at(-1)).toEqual({ id: 'test-remote', name: 'Remote test workers', label: 'Uzak test worker\'ları', capabilities: { host: false, pause: false, pty: false, maxConcurrent: 50 } });
    expect(() => service.updateSettings({ executionMode: 'bogus' })).toThrow('Invalid executionMode. Choose native, docker, kubernetes or test-remote.');
    executionBackends.unregister('test-remote');
    expect(() => service.updateSettings({ executionMode: 'test-remote' })).toThrow('Invalid executionMode. Choose native, docker or kubernetes.');
  });

  it('runs a task through the backend with its paths and capabilities, without touching the core', async () => {
    const { service, project } = await fixture();
    const task = service.createTask({ projectId: project.id, title: 'Remote work', description: 'Do it remotely', provider: 'claude', terminalMode: 'pty' });
    const run = service.startTask(task.id);
    expect(run).toMatchObject({ executionMode: 'test-remote', terminalMode: 'stream' });
    // Session IDs are assigned up front only where the provider history is on this machine.
    expect(run.sessionId).toBeUndefined();
    expect(run.executionInfo?.cwd).toBe('/remote/workspace');
    await vi.waitFor(() => expect(backend.launches).toHaveLength(1));
    const [{ spec, prepared, callbacks, handle }] = backend.launches as [typeof backend.launches[number]];
    expect(spec.paths.workspace).toBe('/remote/workspace');
    expect(spec.env.AIWS_AGENT_DIRECTORY_FILE).toBe('/remote/input/agents.json');
    expect(spec.env.AIWS_SKILLS_DIR).toBe('/remote/skills');
    expect(prepared.args.slice(0, 2)).toEqual(['submit', run.id]);
    // A worker outside the service's account gets a token for its own run, never the control token.
    expect(spec.options.token).toMatch(/^aiws_run_/);
    expect(readFileSync(join(service.run(run.id).inputDirectory!, 'prompt.md'), 'utf8')).toContain('Do it remotely');
    await expect(service.pause(run.id)).rejects.toThrow('Runs in test-remote execution mode cannot pause.');
    expect(handle.pause).not.toHaveBeenCalled();
    callbacks.output('stdout', 'remote output\n');
    callbacks.close(0);
    expect(service.run(run.id).status).toBe('completed');
    await vi.waitFor(() => expect(backend.cleaned).toEqual([run.id]));
  });

  it('stops the agent through its handle', async () => {
    const { service, project } = await fixture();
    const task = service.createTask({ projectId: project.id, title: 'Stop me', provider: 'command', command: { executable: 'worker', args: [] } });
    const run = service.startTask(task.id);
    await vi.waitFor(() => expect(backend.launches).toHaveLength(1));
    await service.stop(run.id);
    expect(backend.launches[0]!.handle.stop).toHaveBeenCalled();
    expect(service.run(run.id).status).toBe('cancelled');
  });

  it('lets the agent work on while the service restarts and attaches it again', async () => {
    const { service, project, dataDir } = await fixture();
    const task = service.createTask({ projectId: project.id, title: 'Long remote work', provider: 'command', command: { executable: 'worker', args: [] } });
    const run = service.startTask(task.id);
    await vi.waitFor(() => expect(backend.launches).toHaveLength(1));
    await service.close(); services.splice(services.indexOf(service), 1);
    expect(backend.launches[0]!.handle.detach).toHaveBeenCalled();
    expect(backend.launches[0]!.handle.stop).not.toHaveBeenCalled();

    const restarted = await open(dataDir);
    await vi.waitFor(() => expect(restarted.snapshot().events.some((event) => event.runId === run.id && event.type === 'reattached')).toBe(true));
    expect(restarted.run(run.id).status).toBe('running');
    const [{ spec, callbacks }] = backend.reattached as [typeof backend.reattached[number]];
    expect(spec.run.id).toBe(run.id);
    // The earlier run token died with the service; the agent is offered a new one.
    expect(spec.options.token).toMatch(/^aiws_run_/);
    expect(spec.options.token).not.toBe(backend.launches[0]!.spec.options.token);
    callbacks.close(0);
    expect(restarted.run(run.id).status).toBe('completed');
    expect(restarted.task(task.id).status).not.toBe('failed');
  });

  it('interrupts a run whose agent is gone after the restart', async () => {
    const { service, project, dataDir } = await fixture();
    const task = service.createTask({ projectId: project.id, title: 'Lost remote work', provider: 'command', command: { executable: 'worker', args: [] } });
    const run = service.startTask(task.id);
    await vi.waitFor(() => expect(backend.launches).toHaveLength(1));
    await service.close(); services.splice(services.indexOf(service), 1);
    backend.alive = false;
    const restarted = await open(dataDir);
    await vi.waitFor(() => expect(restarted.run(run.id).status).toBe('interrupted'));
    expect(restarted.task(task.id).status).toBe('failed');
    expect(backend.cleaned).toContain(run.id);
  });

  it('keeps the native and Docker command lines of a run', () => {
    const root = mkdtempSync(join(tmpdir(), 'aiws-backends-')); roots.push(root);
    const project = { id: 'project', name: 'P', repositoryPath: root, createdAt: '', updatedAt: '' } as never;
    const task = { id: 'task', projectId: 'project', title: 'T', description: '', provider: 'command', command: { executable: 'tool', args: ['--flag'] }, status: 'running', priority: 0, dependsOn: [], autoStart: false, createdAt: '', updatedAt: '' } as never;
    const run = { id: 'run_1', taskId: 'task', provider: 'command', status: 'running', startedAt: '', finishedAt: null, exitCode: null, executionMode: 'native', pendingCommands: [], continuation: 0, terminalMode: 'stream', inputDirectory: join(root, 'input') } as Run;
    const native = prepareRuntime(project, task, run, 'prompt', { worker: defaultWorker('worker'), controlUrl: 'http://control' });
    expect(native).toMatchObject({ executable: 'tool', args: ['--flag'], input: 'prompt' });
    expect(native.env.AIWS_AGENT_DIRECTORY_FILE).toBe(join(root, 'input', 'agents.json'));
    const docker = prepareRuntime(project, task, { ...run, executionMode: 'docker' }, 'prompt', { worker: defaultWorker('worker'), controlUrl: 'http://control', token: 'aiws_run_x' });
    expect(docker.executable).toBe('docker');
    expect(docker.args.slice(0, 4)).toEqual(['run', '--rm', '--init', '--name']);
    expect(docker.args).toContain('AIWS_AGENT_DIRECTORY_FILE=/run/aiws/input/agents.json');
    expect(docker.args.slice(-3)).toEqual(['worker', 'tool', '--flag']);
    expect(docker.env.AIWS_AGENT_DIRECTORY_FILE).toBe('/run/aiws/input/agents.json');
    expect(existsSync(join(root, 'input'))).toBe(false);
  });
});

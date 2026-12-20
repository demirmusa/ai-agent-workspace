import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlService } from '../service.js';
import { executionBackends, KubernetesBackend, kubernetesSettingsFromEnv, KUBERNETES_LABELS, type KubernetesClient } from '../execution-backends/index.js';
import { connectKubernetes, type CoreV1Event, type LogSink, type V1Job, type V1OwnerReference, type V1Pod, type V1Secret } from '../execution-backends/kubernetes-client.js';
import { ExecutionBackendsService, RUN_WORKER_WARNING } from '../execution-backends/service.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CONTROL_TOKEN_FILE_ENV, replacedControlToken, resolveControlToken } from '../../shared/core/control-endpoint.js';
import { controlFetch } from '../../cli/commands/control/client.js';
import { defaultWorker } from '../execution-backends/worker.js';
import type { ProjectTeam } from '../types.js';

/** A Kubernetes API in memory: Jobs get one pod whose state and log the test drives. */
class FakeCluster implements KubernetesClient {
  readonly namespace = 'aiws-runs';
  readonly secrets = new Map<string, V1Secret>();
  readonly jobs = new Map<string, V1Job>();
  readonly pods = new Map<string, V1Pod>();
  readonly logs = new Map<string, Array<{ time: string; text: string }>>();
  readonly followers: Array<{ pod: string; sinceTime: string | undefined; sink: LogSink; stopped: boolean }> = [];
  readonly deleted: string[] = [];
  readonly events: CoreV1Event[] = [];
  readonly eventRequests: Array<{ selector: string; limit: number }> = [];
  /** Pod clock: log lines are stamped like the kubelet does, never before the service's own clock. */
  private clock = Date.now();
  private uid = 0;
  async createSecret(secret: V1Secret) { this.secrets.set(secret.metadata!.name!, structuredClone(secret)); }
  async patchSecret(name: string, patch: { stringData?: Record<string, string>; ownerReferences?: V1OwnerReference[] }) {
    const secret = this.secrets.get(name); if (!secret) throw Object.assign(new Error('not found'), { code: 404 });
    if (patch.stringData) secret.stringData = { ...secret.stringData, ...patch.stringData };
    if (patch.ownerReferences) secret.metadata!.ownerReferences = patch.ownerReferences;
  }
  async deleteSecret(name: string) { this.secrets.delete(name); this.deleted.push(`secret/${name}`); }
  async createJob(job: V1Job) {
    const name = job.metadata!.name!, created = { ...structuredClone(job), metadata: { ...job.metadata, uid: `uid-${++this.uid}`, creationTimestamp: new Date(this.clock).toISOString() } };
    this.jobs.set(name, created);
    const pod = `${name}-x1y2z`;
    this.pods.set(pod, { metadata: { name: pod, labels: { ...job.spec!.template.metadata!.labels }, creationTimestamp: new Date(this.clock).toISOString() },
      status: { phase: 'Pending', initContainerStatuses: [{ name: 'download', state: { running: {} } } as never] } });
    this.logs.set(pod, []);
    return structuredClone(created);
  }
  async listJobs(selector: string) { return [...this.jobs.values()].filter((job) => matches(job.metadata!.labels!, selector)).map((job) => structuredClone(job)); }
  async deleteJob(name: string) {
    this.deleted.push(`job/${name}`);
    if (!this.jobs.delete(name)) return;
    for (const [pod, value] of this.pods) if (value.metadata!.labels![KUBERNETES_LABELS.job] === name) { this.pods.delete(pod); this.endLogs(pod); }
  }
  waitForPodChange?: NonNullable<KubernetesClient['waitForPodChange']>;
  async listPods(selector: string, version?: (value: string) => void) {
    version?.('list-version');
    return [...this.pods.values()].filter((pod) => matches(pod.metadata!.labels!, selector)).map((pod) => structuredClone(pod));
  }
  async listEvents(selector: string, limit: number) {
    this.eventRequests.push({ selector, limit });
    return this.events.filter((event) => `involvedObject.kind=${event.involvedObject.kind},involvedObject.name=${event.involvedObject.name}` === selector).slice(0, limit).map((event) => structuredClone(event));
  }
  async readLog(pod: string, container: string) { return container === 'download' ? 'fatal: the source could not be downloaded\n' : (this.logs.get(pod) ?? []).map((line) => line.text).join(''); }
  followLog(pod: string, container: string, sinceTime: string | undefined, sink: LogSink) {
    expect(container).toBe('agent');
    const follower = { pod, sinceTime, sink, stopped: false };
    this.followers.push(follower);
    const since = sinceTime ? Date.parse(sinceTime) : 0;
    const lines = (this.logs.get(pod) ?? []).filter((line) => Date.parse(line.time) >= Math.floor(since / 1000) * 1000);
    queueMicrotask(() => {
      if (lines.length) sink.data(lines.map((line) => `${line.time} ${line.text}`).join(''));
      if (this.agent(pod)?.terminated) sink.end();
    });
    return () => { follower.stopped = true; };
  }

  /** The newest pod of the only Job. */
  pod(): string { return [...this.pods.keys()].at(-1)!; }
  job(): V1Job { return [...this.jobs.values()].at(-1)!; }
  private agent(pod: string) { return this.pods.get(pod)?.status?.containerStatuses?.[0]?.state; }
  downloaded(pod = this.pod()): void {
    this.pods.get(pod)!.status = { phase: 'Running', initContainerStatuses: [{ name: 'download', state: { terminated: { exitCode: 0 } } } as never], containerStatuses: [{ name: 'agent', state: { running: {} } } as never] };
  }
  downloadFailed(pod = this.pod()): void {
    this.pods.get(pod)!.status = { phase: 'Failed', initContainerStatuses: [{ name: 'download', state: { terminated: { exitCode: 3, reason: 'Error' } } } as never] };
  }
  /** The agent writes a line, which open followers receive. */
  write(text: string, pod = this.pod()): void {
    this.clock = Math.max(Date.now(), this.clock + 1500);
    const time = new Date(this.clock).toISOString().replace('Z', '123456Z');
    this.logs.get(pod)!.push({ time, text });
    for (const follower of this.followers) if (follower.pod === pod && !follower.stopped) follower.sink.data(`${time} ${text}`);
  }
  exited(code: number, pod = this.pod()): void {
    this.pods.get(pod)!.status = { phase: code ? 'Failed' : 'Succeeded', initContainerStatuses: [{ name: 'download', state: { terminated: { exitCode: 0 } } } as never], containerStatuses: [{ name: 'agent', state: { terminated: { exitCode: code, reason: code ? 'Error' : 'Completed' } } } as never] };
    this.endLogs(pod);
  }
  /** The connection of every follower breaks. */
  endLogs(pod = this.pod()): void { for (const follower of this.followers) if (follower.pod === pod && !follower.stopped) { follower.stopped = true; follower.sink.end(); } }
}
/** A worker Job (and its pod) that no run of the service follows. */
function leftover(runId: string, created?: string): string {
  const name = `aiws-${runId.replace('_', '-')}-abc123`;
  const labels = { [KUBERNETES_LABELS.managedBy]: 'ai-agent-workspace', [KUBERNETES_LABELS.component]: 'worker', [KUBERNETES_LABELS.run]: runId, [KUBERNETES_LABELS.task]: 'task_gone', [KUBERNETES_LABELS.project]: 'project_gone', [KUBERNETES_LABELS.job]: name };
  void cluster.createJob({ metadata: { name, labels }, spec: { template: { metadata: { labels }, spec: { containers: [] } } } });
  if (created) cluster.jobs.get(name)!.metadata!.creationTimestamp = new Date(created).toISOString();
  return name;
}
const event = (kind: string, name: string, type: string, reason: string, message: string, at: string, count = 1): CoreV1Event =>
  ({ metadata: { name: `${name}.${reason}` }, involvedObject: { kind, name }, type, reason, message, count, lastTimestamp: new Date(at).toISOString() });
const matches = (labels: Record<string, string>, selector: string): boolean => selector.split(',').every((term) => { const [key, value] = term.split('='); return labels[key!] === value; });

const roots: string[] = [], services: ControlService[] = [];
let cluster: FakeCluster;
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()));
  executionBackends.register(KubernetesBackend);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function open(dataDir: string): Promise<ControlService> {
  const service = await ControlService.open({ dataDir, history: { codexHome: join(dataDir, '..', 'codex'), claudeHome: join(dataDir, '..', 'claude') }, liveSessions: { evidence: async () => ({ processes: [], owners: {} }) } });
  services.push(service); return service;
}
async function fixture(env: NodeJS.ProcessEnv = {}) {
  cluster = new FakeCluster();
  executionBackends.register(new KubernetesBackend({ connect: async () => cluster, pollMs: 5, env }));
  const root = mkdtempSync(join(tmpdir(), 'aiws-k8s-')); roots.push(root);
  const workspace = join(root, 'workspace'); mkdirSync(workspace);
  const dataDir = join(root, 'data'), service = await open(dataDir);
  const project = service.createProject({ name: 'Cluster', repositoryPath: workspace });
  service.updateSettings({ executionMode: 'kubernetes', dockerImage: 'registry.example/aiws-worker:1' });
  const task = service.createTask({ projectId: project.id, title: 'Cluster work', description: 'Work in the cluster', provider: 'command', command: { executable: 'worker', args: ['--fast'] } });
  return { service, project, task, dataDir };
}
const events = (service: ControlService, runId: string, type: string) => service.snapshot().events.filter((event) => event.runId === runId && event.type === type).map((event) => event.message);

describe('Kubernetes execution backend', () => {
  it('runs a turn as a Job whose pod downloads its workspace, gets a run token and no host access', async () => {
    const { service, project, task } = await fixture({ AIWS_CONTROL_K8S_TTL_SECONDS: '120', AIWS_CONTROL_K8S_PROVIDER_SECRET: 'team-keys' });
    service.updateSettings({ worker: { timeoutMinutes: 60 } });
    expect(executionBackends.capabilities('kubernetes')).toEqual({ host: false, pause: false, pty: false, maxConcurrent: 500, workloads: true });
    const run = service.startTask(task.id);
    expect(run).toMatchObject({ executionMode: 'kubernetes', terminalMode: 'stream' });
    expect(run.executionInfo?.cwd).toBe('/workspace');
    await vi.waitFor(() => expect(cluster.jobs.size).toBe(1));
    const job = cluster.job(), name = job.metadata!.name!;
    expect(name).toMatch(new RegExp(`^aiws-${run.id.replace('_', '-')}-[0-9a-f]{6}$`));
    expect(job.metadata!.labels).toMatchObject({ [KUBERNETES_LABELS.run]: run.id, [KUBERNETES_LABELS.task]: task.id, [KUBERNETES_LABELS.project]: project.id, [KUBERNETES_LABELS.job]: name });
    expect(job.spec).toMatchObject({ backoffLimit: 0, activeDeadlineSeconds: 3600, ttlSecondsAfterFinished: 120 });
    const pod = job.spec!.template.spec!;
    expect(pod).toMatchObject({ restartPolicy: 'Never', automountServiceAccountToken: false, securityContext: { runAsUser: 1000, fsGroup: 1000 } });
    // No host paths, no Docker socket: emptyDir volumes and the run's own token Secret.
    expect(pod.volumes!.map((volume) => volume.emptyDir ? `${volume.name}:emptyDir` : `${volume.name}:${volume.secret?.secretName}`)).toEqual(['workspace:emptyDir', 'input:emptyDir', 'skills:emptyDir', `token:${name}-token`]);
    const [download] = pod.initContainers!, [agent] = pod.containers;
    expect(download!.image).toBe('registry.example/aiws-worker:1');
    expect(agent!.resources).toEqual({ requests: { cpu: '250m', memory: '512Mi' }, limits: { cpu: '2', memory: '4Gi' } });
    expect(download!.command).toEqual(['aiws', 'control', 'transfer', 'download', '--workspace', '/workspace', '--input', '/run/aiws/input']);
    expect(agent!.command!.slice(0, 2)).toEqual(['sh', '-c']);
    expect(agent!.command![2]).toContain('aiws control transfer upload --workspace /workspace');
    expect(agent!.command!.slice(3)).toEqual(['aiws-agent', 'worker', '--fast']);
    expect(agent!.securityContext).toMatchObject({ allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } });
    expect(agent!.volumeMounts!.find((mount) => mount.name === 'input')).toMatchObject({ readOnly: true });
    const env = Object.fromEntries(agent!.env!.map((item) => [item.name, item.value ?? item.valueFrom?.secretKeyRef]));
    expect(env).toMatchObject({ AIWS_RUN_ID: run.id, AIWS_TASK_ID: task.id, AIWS_SKILLS_DIR: '/run/aiws/skills', AIWS_AGENT_DIRECTORY_FILE: '/run/aiws/input/agents.json', [CONTROL_TOKEN_FILE_ENV]: '/run/aiws/token/token' });
    expect(env.ANTHROPIC_API_KEY).toEqual({ name: 'team-keys', key: 'ANTHROPIC_API_KEY', optional: true });
    expect(env.AIWS_CONTROL_TOKEN).toBeUndefined();
    expect(JSON.stringify(job)).not.toMatch(/aiws_run_/);
    // The run token lives only in the Job's Secret, which goes with the Job.
    const secret = cluster.secrets.get(`${name}-token`)!;
    expect(secret.stringData!.token).toMatch(/^aiws_run_/);
    expect(secret.metadata!.ownerReferences).toEqual([{ apiVersion: 'batch/v1', kind: 'Job', name, uid: job.metadata!.uid }]);
    expect(readFileSync(join(service.run(run.id).inputDirectory!, 'provider-input.txt'), 'utf8')).toContain('Work in the cluster');
    await vi.waitFor(() => expect(events(service, run.id, 'stderr').join('')).toContain(`Started Kubernetes Job ${name} in namespace aiws-runs.`));
    await expect(service.pause(run.id)).rejects.toThrow('Runs in kubernetes execution mode cannot pause.');
    await service.stop(run.id);
  });

  it('gives the pod only its team\'s provider credentials: its own from the run\'s Secret, the installation\'s from the provider Secret', async () => {
    const { service, task } = await fixture();
    const team = 'sk-ant-team-alpha-0000000000000000';
    // What auth/provider-credentials.ts resolves for a team with its own Anthropic key that may use the installation's OpenAI key.
    service.teamCredentials = { secrets: () => [team], forProject: () => ({ teamId: 'team_alpha', team: { ANTHROPIC_API_KEY: team }, installation: ['OPENAI_API_KEY'], sources: { claude: 'team', codex: 'installation', agy: 'none', copilot: 'none', opencode: 'none' } }) };
    const run = service.startTask(task.id);
    await vi.waitFor(() => expect(cluster.jobs.size).toBe(1));
    const job = cluster.job(), name = job.metadata!.name!, [agent] = job.spec!.template.spec!.containers;
    const env = Object.fromEntries(agent!.env!.map((item) => [item.name, item.value ?? item.valueFrom?.secretKeyRef]));
    expect(env.ANTHROPIC_API_KEY).toEqual({ name: `${name}-token`, key: 'ANTHROPIC_API_KEY' });
    expect(env.OPENAI_API_KEY).toEqual({ name: 'aiws-provider-keys', key: 'OPENAI_API_KEY', optional: true });
    // No other provider's variable is named, so the operator's Secret cannot hand the pod a key the team may not use.
    for (const other of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'COPILOT_GITHUB_TOKEN', 'OPENCODE_API_KEY']) expect(env[other]).toBeUndefined();
    // The value is in the run's Secret only: not in the Job, and not mounted as a file next to the token.
    expect(JSON.stringify(job)).not.toContain(team);
    expect(cluster.secrets.get(`${name}-token`)!.stringData).toEqual({ ANTHROPIC_API_KEY: team, token: expect.stringMatching(/^aiws_run_/) });
    expect(job.spec!.template.spec!.volumes!.find((volume) => volume.name === 'token')!.secret!.items).toEqual([{ key: 'token', path: 'token' }]);
    await service.stop(run.id);
    expect(cluster.secrets.has(`${name}-token`)).toBe(false);
  });

  it('suspends repeated lists until the pod changes or the log breaks and cancels its watch when stopped', async () => {
    const { service, task } = await fixture();
    const lists = vi.spyOn(cluster, 'listPods');
    const watches: Array<{ selector: string; version: string; signal: AbortSignal; change(): void }> = [];
    cluster.waitForPodChange = (selector, version, signal) => new Promise<void>(resolve => {
      watches.push({ selector, version, signal, change: resolve });
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
    const run = service.startTask(task.id);
    await vi.waitFor(() => expect(cluster.pods.size).toBe(1));
    cluster.downloaded();
    await vi.waitFor(() => expect(watches).toHaveLength(1));
    expect(watches[0]!.version).toBe('list-version');
    expect(watches[0]!.selector).toBe(lists.mock.calls.at(-1)![0]);
    const pending = lists.mock.calls.length;
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(lists).toHaveBeenCalledTimes(pending);
    watches[0]!.change();
    await vi.waitFor(() => expect(watches).toHaveLength(2));
    cluster.endLogs();
    await vi.waitFor(() => expect(watches).toHaveLength(3));
    expect(watches[1]!.signal.aborted).toBe(true);
    await service.stop(run.id);
    expect(watches[2]!.signal.aborted).toBe(true);
  });

  it('re-lists after an expired version and polls when a Role refuses pod watches', async () => {
    const { service, task } = await fixture();
    const lists = vi.spyOn(cluster, 'listPods');
    const watch = vi.fn().mockRejectedValueOnce({ code: 410 }).mockRejectedValue({ code: 403 });
    cluster.waitForPodChange = watch;
    const run = service.startTask(task.id);
    await vi.waitFor(() => expect(cluster.pods.size).toBe(1));
    cluster.downloaded();
    await vi.waitFor(() => expect(watch).toHaveBeenCalledTimes(2));
    const before = lists.mock.calls.length;
    await vi.waitFor(() => expect(lists.mock.calls.length).toBeGreaterThan(before));
    expect(watch).toHaveBeenCalledTimes(2);
    cluster.exited(0);
    await vi.waitFor(() => expect(service.run(run.id).status).toBe('completed'));
  });

  it('streams the pod log, takes the exit code from the pod status and removes the Job and its token', async () => {
    const { service, task } = await fixture();
    const run = service.startTask(task.id);
    await vi.waitFor(() => expect(cluster.pods.size).toBe(1));
    const token = cluster.secrets.get(`${cluster.job().metadata!.name}-token`)!.stringData!.token!;
    expect(service.runTokens.verify(token)).toBeDefined();
    cluster.write('first line\n');
    cluster.downloaded();
    await vi.waitFor(() => expect(cluster.followers).toHaveLength(1));
    cluster.write('second line\n');
    // A broken log connection is followed again from the last line, without repeating it.
    cluster.endLogs();
    await vi.waitFor(() => expect(cluster.followers).toHaveLength(2));
    expect(cluster.followers[1]!.sinceTime).toBe(cluster.logs.get(cluster.pod())![1]!.time);
    expect(cluster.followers[1]!.sinceTime).toMatch(/\.\d{3}123456Z$/);
    cluster.write('third line\n');
    cluster.exited(0);
    await vi.waitFor(() => expect(service.run(run.id).status).toBe('completed'));
    expect(events(service, run.id, 'stdout').join('')).toBe('first line\nsecond line\nthird line\n');
    expect(service.run(run.id).exitCode).toBe(0);
    await vi.waitFor(() => expect(cluster.jobs.size).toBe(0));
    expect(cluster.secrets.size).toBe(0);
    expect(service.runTokens.verify(token)).toBeUndefined();
  });

  it('fails the run with the exit code of the agent or of the download step', async () => {
    const { service, task } = await fixture();
    const run = service.startTask(task.id);
    await vi.waitFor(() => expect(cluster.pods.size).toBe(1));
    cluster.downloaded(); cluster.write('crash\n'); cluster.exited(2);
    await vi.waitFor(() => expect(service.run(run.id).status).toBe('failed'));
    expect(service.run(run.id).exitCode).toBe(2);

    const second = service.createTask({ projectId: service.task(task.id).projectId, title: 'No source', provider: 'command', command: { executable: 'worker', args: [] } });
    const failed = service.startTask(second.id);
    await vi.waitFor(() => expect(cluster.jobs.size).toBe(1));
    cluster.downloadFailed();
    await vi.waitFor(() => expect(service.run(failed.id).status).toBe('failed'));
    expect(service.run(failed.id).exitCode).toBe(3);
    expect(events(service, failed.id, 'stderr').join('')).toContain('fatal: the source could not be downloaded');
    expect(service.snapshot().messages.some((message) => message.runId === failed.id && message.text.includes("could not download the run's workspace"))).toBe(true);
    await vi.waitFor(() => expect(cluster.jobs.size).toBe(0));
  });

  it('fails a run whose pod cannot start and one whose Job could not be created', async () => {
    const { service, task } = await fixture();
    const run = service.startTask(task.id);
    await vi.waitFor(() => expect(cluster.pods.size).toBe(1));
    cluster.pods.get(cluster.pod())!.status = { phase: 'Pending', initContainerStatuses: [{ name: 'download', state: { waiting: { reason: 'ImagePullBackOff', message: 'Back-off pulling image' } } } as never] };
    await vi.waitFor(() => expect(service.run(run.id).status).toBe('failed'));
    expect(service.snapshot().messages.some((message) => message.runId === run.id && message.text.includes('ImagePullBackOff: Back-off pulling image'))).toBe(true);

    cluster.createJob = async () => { throw new Error('jobs.batch is forbidden'); };
    const second = service.createTask({ projectId: service.task(task.id).projectId, title: 'Forbidden', provider: 'command', command: { executable: 'worker', args: [] } });
    const refused = service.startTask(second.id);
    await vi.waitFor(() => expect(service.run(refused.id).status).toBe('failed'));
    expect(service.run(refused.id).exitCode).toBe(127);
    // The token Secret made before the Job is removed again.
    expect(cluster.secrets.size).toBe(0);
  });

  it('stops a run by deleting its Job', async () => {
    const { service, task } = await fixture();
    const run = service.startTask(task.id);
    await vi.waitFor(() => expect(cluster.pods.size).toBe(1));
    cluster.downloaded();
    await service.stop(run.id);
    expect(service.run(run.id).status).toBe('cancelled');
    expect(cluster.jobs.size).toBe(0);
    expect(cluster.secrets.size).toBe(0);
    expect(cluster.deleted.some((item) => item.startsWith(`job/aiws-${run.id.replace('_', '-')}-`))).toBe(true);
  });

  it('gives each project its own worker image, resources and deadline', async () => {
    const { service, project, task } = await fixture();
    const workspace = join(roots.at(-1)!, 'python'); mkdirSync(workspace);
    const python = service.createProject({ name: 'Python', repositoryPath: workspace, worker: { image: 'registry.example/python-worker:3.13', cpuRequest: '1', cpuLimit: '4', memoryRequest: '2Gi', memoryLimit: '8Gi', timeoutMinutes: 90 } });
    service.updateProject(project.id, { worker: { cpuLimit: '100m', memoryLimit: '256Mi' } });
    const other = service.createTask({ projectId: python.id, title: 'Python work', description: 'Work', provider: 'command', command: { executable: 'worker', args: [] } });
    const first = service.startTask(task.id); await vi.waitFor(() => expect(cluster.jobs.size).toBe(1));
    const own = cluster.job().spec!;
    const second = service.startTask(other.id); await vi.waitFor(() => expect(cluster.jobs.size).toBe(2));
    const theirs = cluster.job().spec!;
    // The first project keeps the global image; its requests are lowered to its own smaller limits.
    expect(own.template.spec!.containers[0]).toMatchObject({ image: 'registry.example/aiws-worker:1', resources: { requests: { cpu: '100m', memory: '256Mi' }, limits: { cpu: '100m', memory: '256Mi' } } });
    expect(own.activeDeadlineSeconds).toBe(24 * 3600);
    for (const container of [...theirs.template.spec!.initContainers!, ...theirs.template.spec!.containers]) {
      expect(container).toMatchObject({ image: 'registry.example/python-worker:3.13', resources: { requests: { cpu: '1', memory: '2Gi' }, limits: { cpu: '4', memory: '8Gi' } } });
    }
    expect(theirs.activeDeadlineSeconds).toBe(90 * 60);
    await service.stop(first.id); await service.stop(second.id);
  });

  it('follows a Job again after a restart with a new run token, from the last output it had', async () => {
    const { service, task, dataDir } = await fixture();
    const run = service.startTask(task.id);
    await vi.waitFor(() => expect(cluster.pods.size).toBe(1));
    const secret = `${cluster.job().metadata!.name}-token`, first = cluster.secrets.get(secret)!.stringData!.token!;
    cluster.downloaded(); cluster.write('before restart\n');
    await vi.waitFor(() => expect(events(service, run.id, 'stdout').join('')).toBe('before restart\n'));
    await service.close(); services.splice(services.indexOf(service), 1);
    // The Job keeps working while the service is away.
    expect(cluster.jobs.size).toBe(1);
    cluster.write('while away\n');

    const restarted = await open(dataDir);
    await vi.waitFor(() => expect(events(restarted, run.id, 'reattached')).toHaveLength(1));
    expect(restarted.run(run.id).status).toBe('running');
    const second = cluster.secrets.get(secret)!.stringData!.token!;
    expect(second).toMatch(/^aiws_run_/);
    expect(second).not.toBe(first);
    expect(restarted.runTokens.verify(second)).toBeDefined();
    cluster.write('after restart\n');
    cluster.exited(0);
    await vi.waitFor(() => expect(restarted.run(run.id).status).toBe('completed'));
    expect(events(restarted, run.id, 'stdout').join('')).toBe('before restart\nwhile away\nafter restart\n');
    await vi.waitFor(() => expect(cluster.jobs.size).toBe(0));
  });

  it('respects the global, team and project limits up to its own bound, also for Jobs that kept working through a restart', async () => {
    const { service, project, dataDir } = await fixture();
    // What the directory says with sign-in: two projects belong to team Alpha, which runs one agent at a time.
    const teams: Record<string, ProjectTeam> = { alpha: { id: 'alpha', name: 'Alpha', maxConcurrent: 1 } };
    const withTeams = (target: ControlService): ControlService => { target.projectTeam = (item) => item.teamId ? teams[item.teamId] : undefined; return target; };
    withTeams(service);
    // A cluster allows higher limits than one machine; leaving it needs a limit that machine accepts.
    expect(service.updateSettings({ maxConcurrent: 200 }).maxConcurrent).toBe(200);
    expect(() => service.updateSettings({ maxConcurrent: 501 })).toThrow('maxConcurrent must be between 1 and 500 in kubernetes execution mode.');
    expect(() => service.updateSettings({ executionMode: 'native' })).toThrow('maxConcurrent must be between 1 and 50 in native execution mode.');
    service.updateSettings({ maxConcurrent: 3 });
    const folder = (name: string): string => { const path = join(dataDir, '..', name); mkdirSync(path); return path; };
    const alpha = ['a1', 'a2'].map((name) => service.setProjectTeam(service.createProject({ name, repositoryPath: folder(name) }).id, 'alpha'));
    const make = (projectId: string, title: string, target = service) => target.createTask({ projectId, title, provider: 'command', command: { executable: 'worker', args: [] } });
    const first = service.startTask(make(alpha[0]!.id, 'First').id);
    const waiting = make(alpha[1]!.id, 'Waiting');
    expect(() => service.startTask(waiting.id)).toThrow('All execution slots of team Alpha are occupied (team limit 1).');
    service.startTask(make(project.id, 'Other team').id);
    await vi.waitFor(() => expect(cluster.jobs.size).toBe(2));
    await service.close(); services.splice(services.indexOf(service), 1);

    // The Jobs kept working while the service was away; once attached again they still count.
    const restarted = withTeams(await open(dataDir));
    await vi.waitFor(() => expect(events(restarted, first.id, 'reattached')).toHaveLength(1));
    expect(() => restarted.startTask(waiting.id)).toThrow('All execution slots of team Alpha are occupied (team limit 1).');
    restarted.updateProject(project.id, { maxConcurrent: 1 });
    expect(() => restarted.startTask(make(project.id, 'Second', restarted).id)).toThrow('All execution slots of this project are occupied (project limit 1).');
    const pod = [...cluster.pods.keys()].find((name) => cluster.pods.get(name)!.metadata!.labels![KUBERNETES_LABELS.run] === first.id)!;
    cluster.downloaded(pod); cluster.exited(0, pod);
    await vi.waitFor(() => expect(restarted.run(first.id).status).toBe('completed'));
    expect(restarted.startTask(waiting.id).executionMode).toBe('kubernetes');
  });

  it('interrupts a run whose Job is gone after a restart', async () => {
    const { service, task, dataDir } = await fixture();
    const run = service.startTask(task.id);
    await vi.waitFor(() => expect(cluster.pods.size).toBe(1));
    await service.close(); services.splice(services.indexOf(service), 1);
    await cluster.deleteJob(cluster.job().metadata!.name!);
    const restarted = await open(dataDir);
    await vi.waitFor(() => expect(restarted.run(run.id).status).toBe('interrupted'));
    expect(restarted.task(task.id).status).toBe('failed');
  });

  it('lists the workers of its runs and leftover Jobs, with the events of those that do not run', async () => {
    const { service, project, task } = await fixture();
    const run = service.startTask(task.id);
    await vi.waitFor(() => expect(cluster.pods.size).toBe(1));
    const job = cluster.job().metadata!.name!, pod = cluster.pod();
    cluster.pods.get(pod)!.status = { phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable', message: '0/1 nodes are available: 1 Insufficient memory.' }] };
    cluster.events.push(event('Pod', pod, 'Warning', 'FailedScheduling', '0/1 nodes are available: 1 Insufficient memory.', '2026-12-17T10:15:00Z', 3),
      event('Job', job, 'Normal', 'SuccessfulCreate', `Created pod: ${pod}`, '2026-12-17T10:14:40Z'));
    // A Job no run of this service follows: its run ended and removing it failed. Its pod cannot pull its image.
    const left = leftover('run_gone'), leftPod = cluster.pod();
    cluster.pods.get(leftPod)!.status = { phase: 'Pending', initContainerStatuses: [{ name: 'download', restartCount: 0, ready: false, state: { waiting: { reason: 'ImagePullBackOff', message: 'Back-off pulling image "registry.example/missing:1"' } } } as never] };
    cluster.events.push(event('Pod', leftPod, 'Warning', 'Failed', 'Failed to pull image "registry.example/missing:1"', '2026-12-17T10:16:00Z'));

    const report = await service.workers();
    expect(report).toMatchObject({ backend: 'kubernetes', namespace: 'aiws-runs', warnings: [] });
    expect(Date.parse(report.generatedAt)).not.toBeNaN();
    const own = report.workers.find((worker) => worker.job === job)!;
    expect(own).toEqual({ runId: run.id, taskId: task.id, projectId: project.id, namespace: 'aiws-runs', job, pod, state: 'pending', phase: 'Pending',
      reason: 'Unschedulable', message: '0/1 nodes are available: 1 Insufficient memory.', createdAt: expect.any(String), restarts: 0, containers: [],
      events: [{ type: 'Warning', reason: 'FailedScheduling', message: '0/1 nodes are available: 1 Insufficient memory.', object: `Pod/${pod}`, count: 3, lastSeen: '2026-12-17T10:15:00.000Z' }],
      followed: true });
    expect(report.workers.find((worker) => worker.job === left)).toMatchObject({ runId: 'run_gone', pod: leftPod, state: 'stuck', reason: 'ImagePullBackOff', followed: false,
      containers: [{ name: 'download', init: true, state: 'waiting', reason: 'ImagePullBackOff', restarts: 0, ready: false }],
      events: [{ reason: 'Failed', object: `Pod/${leftPod}` }] });

    // One run's worker: running, so no events are read.
    cluster.downloaded(pod);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const mine = await service.runWorker(run.id);
    expect(mine).toMatchObject({ runId: run.id, backend: 'kubernetes', namespace: 'aiws-runs', warnings: [],
      worker: { job, state: 'running', phase: 'Running', events: [], containers: [{ name: 'download', init: true, state: 'terminated', exitCode: 0 }, { name: 'agent', init: false, state: 'running' }] } });
    expect(mine.worker!.reason).toBeUndefined();
    cluster.exited(0, pod);
    await vi.waitFor(() => expect(service.run(run.id).status).toBe('completed'));
    await vi.waitFor(async () => expect((await service.runWorker(run.id)).worker).toBeNull());
    expect((await service.workers()).workers.map((worker) => worker.job)).toEqual([left]);
  });

  it('explains a Job without a pod and a failed one, newest first, and reuses a report for one poll interval', async () => {
    cluster = new FakeCluster();
    const backend = new KubernetesBackend({ connect: async () => cluster, pollMs: 60_000, env: {} });
    const quota = leftover('run_quota', '2026-12-17T10:00:00Z');
    cluster.pods.delete(cluster.pod());
    cluster.events.push(event('Job', quota, 'Warning', 'FailedCreate', 'exceeded quota: aiws-runs, requested: limits.memory=4Gi', '2026-12-17T10:00:05Z', 7));
    const late = leftover('run_late', '2026-12-17T10:05:00Z'), latePod = cluster.pod();
    cluster.jobs.get(late)!.status = { conditions: [{ type: 'Failed', status: 'True', reason: 'DeadlineExceeded', message: 'Job was active longer than specified deadline' }] };
    cluster.pods.get(latePod)!.status = { phase: 'Failed', containerStatuses: [{ name: 'agent', restartCount: 0, ready: false, state: { terminated: { exitCode: 137, reason: 'Error' } } } as never] };
    const listJobs = vi.spyOn(cluster, 'listJobs');
    const report = await backend.workloads();
    expect(report.workers.map((worker) => [worker.job, worker.state, worker.reason])).toEqual([[late, 'failed', 'DeadlineExceeded'], [quota, 'creating', undefined]]);
    // Each lookup names the kind of its object and reads a bounded number of events.
    expect(cluster.eventRequests).toEqual([{ selector: `involvedObject.kind=Pod,involvedObject.name=${latePod}`, limit: 50 },
      { selector: `involvedObject.kind=Job,involvedObject.name=${late}`, limit: 50 }, { selector: `involvedObject.kind=Job,involvedObject.name=${quota}`, limit: 50 }]);
    expect(report.workers[1]!.events).toEqual([{ type: 'Warning', reason: 'FailedCreate', message: 'exceeded quota: aiws-runs, requested: limits.memory=4Gi', object: `Job/${quota}`, count: 7, lastSeen: '2026-12-17T10:00:05.000Z' }]);
    expect(report.workers[1]!.pod).toBeUndefined();
    await backend.workloads();
    expect(listJobs).toHaveBeenCalledTimes(1);
    // Without the rights for events, the rest is still reported, with the cluster's error for system administrators.
    cluster.listEvents = async () => { throw Object.assign(new Error('events is forbidden: User "system:serviceaccount:aiws:aiws-control" cannot list resource "events"'), { code: 403 }); };
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const refused = await backend.workloads({ runId: 'run_late' });
      expect(refused.workers.map((worker) => worker.job)).toEqual([late]);
      expect(refused.workers[0]!.events).toEqual([]);
      expect(refused.warnings).toEqual(['The events of the workers could not be read: events is forbidden: User "system:serviceaccount:aiws:aiws-control" cannot list resource "events". The service\'s Role needs get, list and watch on events in the aiws-runs namespace.']);
      // A run's viewers get a generic sentence instead; the service log has the error once, not on every report.
      const runWorker = await new ExecutionBackendsService().register(backend).runWorker({ id: 'run_quota', executionMode: 'kubernetes' });
      expect(runWorker).toMatchObject({ worker: { job: quota }, warnings: [RUN_WORKER_WARNING] });
      expect(JSON.stringify(runWorker)).not.toContain('serviceaccount');
      // A report in between that needs no events (here a run without a worker) does not make the next refusal look new.
      expect(await backend.workloads({ runId: 'run_none' })).toMatchObject({ workers: [], warnings: [] });
      leftover('run_again', '2026-12-17T10:10:00Z');
      expect((await backend.workloads({ runId: 'run_again' })).warnings).toEqual(refused.warnings);
      expect(stderr.mock.calls.map(([text]) => String(text))).toEqual(['AIWS: The events of the Kubernetes workers could not be read: events is forbidden: User "system:serviceaccount:aiws:aiws-control" cannot list resource "events"\n']);
    } finally { stderr.mockRestore(); }
    // A mode whose agents are no workers it can list.
    await expect(executionBackends.workloads('native')).rejects.toMatchObject({ statusCode: 409, message: 'The native execution mode has no workers to show.' });
  });

  it('reports a request the cluster refused by its status and reason, never with the response headers', async () => {
    // A Kubernetes API that lists one worker Job and refuses its events the way a real cluster does.
    const forbidden = 'events is forbidden: User "system:serviceaccount:aiws:aiws-control" cannot list resource "events" in API group "" in the namespace "aiws-runs"';
    const audit = 'f3a1c2d4-audit-header-value';
    const labels = { [KUBERNETES_LABELS.managedBy]: 'ai-agent-workspace', [KUBERNETES_LABELS.component]: 'worker', [KUBERNETES_LABELS.run]: 'run_denied', [KUBERNETES_LABELS.job]: 'aiws-run-denied-abc123' };
    const server = createServer((request, response) => {
      const path = new URL(request.url!, 'http://cluster').pathname;
      const reply = (status: number, body: object, headers: Record<string, string> = {}) => { response.writeHead(status, { 'content-type': 'application/json', ...headers }); response.end(JSON.stringify(body)); };
      if (path === '/apis/batch/v1/namespaces/aiws-runs/jobs') reply(200, { kind: 'JobList', apiVersion: 'batch/v1', metadata: {}, items: [{ metadata: { name: 'aiws-run-denied-abc123', labels, creationTimestamp: '2026-12-17T10:00:00Z' } }] });
      else if (path === '/api/v1/namespaces/aiws-runs/pods') reply(200, { kind: 'PodList', apiVersion: 'v1', metadata: {}, items: [] });
      else if (path === '/api/v1/namespaces/aiws-runs/events') reply(403, { kind: 'Status', apiVersion: 'v1', status: 'Failure', message: forbidden, reason: 'Forbidden', details: { kind: 'events' }, code: 403 }, { 'audit-id': audit, 'x-kubernetes-pf-flowschema-uid': audit });
      else reply(404, { kind: 'Status', apiVersion: 'v1', status: 'Failure', message: `pods "${path.split('/')[6]}" not found`, reason: 'NotFound', code: 404 }, { 'audit-id': audit });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const root = mkdtempSync(join(tmpdir(), 'aiws-k8s-api-')); roots.push(root);
    writeFileSync(join(root, 'kubeconfig'), JSON.stringify({ apiVersion: 'v1', kind: 'Config', 'current-context': 'fake',
      clusters: [{ name: 'fake', cluster: { server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'insecure-skip-tls-verify': true } }],
      users: [{ name: 'fake', user: {} }], contexts: [{ name: 'fake', context: { cluster: 'fake', user: 'fake', namespace: 'aiws-runs' } }] }));
    vi.stubEnv('KUBECONFIG', join(root, 'kubeconfig'));
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const backend = new KubernetesBackend({ pollMs: 60_000, env: {} });
      const report = await backend.workloads();
      expect(report.workers.map((worker) => worker.job)).toEqual(['aiws-run-denied-abc123']);
      const refusal = `Kubernetes refused to list events (403 Forbidden): ${forbidden}`;
      expect(report.warnings).toEqual([`The events of the workers could not be read: ${refusal}. The service's Role needs get, list and watch on events in the aiws-runs namespace.`]);
      const logged = stderr.mock.calls.map(([text]) => String(text));
      expect(logged).toEqual([`AIWS: The events of the Kubernetes workers could not be read: ${refusal}\n`]);
      for (const text of [...report.warnings, ...logged]) for (const raw of [audit, 'audit-id', 'flowschema', 'Headers', 'HTTP-Code', 'Unknown API Status Code', '\\"']) expect(text).not.toContain(raw);
      // A run's viewers still get the generic sentence.
      expect(await new ExecutionBackendsService().register(backend).runWorker({ id: 'run_denied', executionMode: 'kubernetes' })).toMatchObject({ warnings: [RUN_WORKER_WARNING] });
      // The log requests, which the client makes itself, word a refusal the same way and keep its status for the backend.
      const client = await connectKubernetes({});
      await expect(client.readLog('gone-pod', 'agent', 10)).rejects.toMatchObject({ code: 404, message: 'Kubernetes refused to read the log of pod gone-pod (404 NotFound): pods "gone-pod" not found' });
    } finally {
      stderr.mockRestore(); vi.unstubAllEnvs();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('refuses turns that cannot move their workspace through the transfer API', () => {
    const backend = new KubernetesBackend({ connect: async () => new FakeCluster() });
    const spec = { run: { id: 'planner_1' }, options: { worker: defaultWorker('worker'), controlUrl: '', readOnly: true }, invocation: { executable: 'claude', args: [], input: '' }, env: {}, providerEnv: {} };
    expect(() => backend.prepare(spec as never)).toThrow('Kubernetes workers run task runs only');
  });

  it('reads its settings from the environment', () => {
    expect(kubernetesSettingsFromEnv({})).toEqual({ connection: {}, providerSecret: 'aiws-provider-keys', ttlSeconds: 600 });
    expect(kubernetesSettingsFromEnv({ AIWS_CONTROL_K8S_CONTEXT: 'aiws-k8s', AIWS_CONTROL_K8S_NAMESPACE: 'runs' }).connection).toEqual({ context: 'aiws-k8s', namespace: 'runs' });
    expect(() => kubernetesSettingsFromEnv({ AIWS_CONTROL_K8S_TTL_SECONDS: '-1' })).toThrow('AIWS_CONTROL_K8S_TTL_SECONDS must be a whole number of seconds above 0.');
  });
});

describe('control token file', () => {
  it('reads the token from AIWS_CONTROL_TOKEN_FILE on every call, after AIWS_CONTROL_TOKEN', () => {
    const root = mkdtempSync(join(tmpdir(), 'aiws-token-')); roots.push(root);
    const file = join(root, 'token');
    writeFileSync(file, 'aiws_run_first\n');
    expect(resolveControlToken({ [CONTROL_TOKEN_FILE_ENV]: file })).toBe('aiws_run_first');
    writeFileSync(file, 'aiws_run_second');
    expect(resolveControlToken({ [CONTROL_TOKEN_FILE_ENV]: file })).toBe('aiws_run_second');
    expect(resolveControlToken({ AIWS_CONTROL_TOKEN: 'control', [CONTROL_TOKEN_FILE_ENV]: file })).toBe('control');
    expect(resolveControlToken({})).toBeUndefined();
    expect(existsSync(join(root, 'missing'))).toBe(false);
    expect(() => resolveControlToken({ [CONTROL_TOKEN_FILE_ENV]: join(root, 'missing') })).toThrow('Cannot read the control token');
  });

  it('waits for the token file to change after its token was refused, and only for a token from that file', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiws-token-')); roots.push(root);
    const file = join(root, 'token'), env = { [CONTROL_TOKEN_FILE_ENV]: file };
    writeFileSync(file, 'aiws_run_old');
    setTimeout(() => writeFileSync(file, 'aiws_run_new'), 50);
    await expect(replacedControlToken('aiws_run_old', 5_000, env, 10)).resolves.toBe('aiws_run_new');
    await expect(replacedControlToken('aiws_run_new', 50, env, 10)).resolves.toBeUndefined();
    // The file changed while the refused request was on its way: its token is the next one.
    await expect(replacedControlToken('aiws_run_other', 5_000, env, 10)).resolves.toBe('aiws_run_new');
    await expect(replacedControlToken('aiws_run_new', 5_000, { ...env, AIWS_CONTROL_TOKEN: 'aiws_run_new' }, 10)).resolves.toBeUndefined();
  });

  it('sends a refused request again, streamed body included, once the token file holds a new token', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiws-token-')); roots.push(root);
    const file = join(root, 'token'), seen: Array<{ token: string | undefined; body: string }> = [];
    writeFileSync(file, 'aiws_run_old');
    const server = createServer((request, response) => {
      let body = ''; request.on('data', (chunk) => { body += chunk; }).on('end', () => {
        seen.push({ token: request.headers.authorization, body });
        const ok = request.headers.authorization === 'Bearer aiws_run_new';
        response.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' }).end(JSON.stringify(ok ? { ok: true } : { error: 'The run token is not valid.' }));
        if (!ok) setTimeout(() => writeFileSync(file, 'aiws_run_new'), 100);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const saved = { file: process.env[CONTROL_TOKEN_FILE_ENV], token: process.env.AIWS_CONTROL_TOKEN };
    process.env[CONTROL_TOKEN_FILE_ENV] = file; delete process.env.AIWS_CONTROL_TOKEN;
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const response = await controlFetch(url, 'aiws_run_old', '/api/upload', () => ({ method: 'POST', body: new Blob(['bundle bytes']).stream(), duplex: 'half' } as RequestInit));
      expect(await response.json()).toEqual({ ok: true });
      expect(seen).toEqual([{ token: 'Bearer aiws_run_old', body: 'bundle bytes' }, { token: 'Bearer aiws_run_new', body: 'bundle bytes' }]);
    } finally {
      if (saved.file === undefined) delete process.env[CONTROL_TOKEN_FILE_ENV]; else process.env[CONTROL_TOKEN_FILE_ENV] = saved.file;
      if (saved.token !== undefined) process.env.AIWS_CONTROL_TOKEN = saved.token;
      server.close();
    }
  });
});

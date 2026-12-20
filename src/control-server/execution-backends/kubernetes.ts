import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CONTROL_TOKEN_FILE_ENV, CONTROL_URL_ENV, RUN_ID_ENV } from '../../shared/core/control-endpoint.js';
import { ControlError, type Run } from '../types.js';
import type { CoreV1Event, KubernetesClient, KubernetesConnection, V1Container, V1ContainerStatus, V1EnvVar, V1Job, V1Pod, V1Secret } from './kubernetes-client.js';
import type { AgentPaths, ExecutionBackend, ExecutionCapabilities, LaunchSpec, PreparedLaunch, ReattachSpec, RuntimeCallbacks, RuntimeHandle, WorkerContainer, WorkerEvent, WorkerState, WorkerWorkload, WorkloadsSnapshot } from './types.js';
import { WORKER_PATHS, WORKER_USER, workerAgentPaths } from './worker.js';

/** What the operator configures for Kubernetes workers (see wiki Configuration). */
export interface KubernetesSettings {
  connection: KubernetesConnection;
  /** The Secret whose keys are the installation's provider credential variables (ANTHROPIC_API_KEY, OPENAI_API_KEY, ...); a missing Secret or key is skipped. */
  providerSecret: string;
  /** `ttlSecondsAfterFinished` of each Job: how long a finished Job the service could not remove stays. */
  ttlSeconds: number;
}
export const DEFAULT_KUBERNETES_SETTINGS = Object.freeze({ providerSecret: 'aiws-provider-keys', ttlSeconds: 600 });

/** The settings from the AIWS_CONTROL_K8S_* variables. */
export function kubernetesSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): KubernetesSettings {
  const seconds = (name: string, fallback: number): number => {
    const value = env[name]?.trim();
    if (!value) return fallback;
    if (!/^\d+$/.test(value) || Number(value) < 1) throw new ControlError(`${name} must be a whole number of seconds above 0.`);
    return Number(value);
  };
  const context = env.AIWS_CONTROL_K8S_CONTEXT?.trim(), namespace = env.AIWS_CONTROL_K8S_NAMESPACE?.trim();
  return {
    connection: { ...(context ? { context } : {}), ...(namespace ? { namespace } : {}) },
    providerSecret: env.AIWS_CONTROL_K8S_PROVIDER_SECRET?.trim() || DEFAULT_KUBERNETES_SETTINGS.providerSecret,
    ttlSeconds: seconds('AIWS_CONTROL_K8S_TTL_SECONDS', DEFAULT_KUBERNETES_SETTINGS.ttlSeconds),
  };
}

/** Labels on every Job, pod and Secret of a run; the service finds a run's Jobs by them after a restart. */
export const KUBERNETES_LABELS = Object.freeze({ managedBy: 'app.kubernetes.io/managed-by', component: 'app.kubernetes.io/component', run: 'aiws/run', task: 'aiws/task', project: 'aiws/project', job: 'aiws/job' });
const MANAGED_BY = 'ai-agent-workspace', WORKER_COMPONENT = 'worker';
/** Every worker Job and pod of AI Agent Workspace in the namespace. */
const WORKER_SELECTOR = `${KUBERNETES_LABELS.managedBy}=${MANAGED_BY},${KUBERNETES_LABELS.component}=${WORKER_COMPONENT}`;
const CONTAINERS = { download: 'download', agent: 'agent' } as const;
/** The run token's mount: one file the service rewrites when it issues a new token, which the CLI reads on every call (AIWS_CONTROL_TOKEN_FILE). */
const TOKEN_FOLDER = '/run/aiws/token', TOKEN_KEY = 'token';
/** The provider's standard input travels in the run input as this file. */
export const PROVIDER_INPUT_FILE = 'provider-input.txt';
/** Waiting reasons after which a pod never starts by itself. */
const STUCK_REASONS = new Set(['ImagePullBackOff', 'ErrImageNeverPull', 'InvalidImageName', 'CreateContainerConfigError', 'CreateContainerError']);
/**
 * Events reported per worker, the most Jobs or pods whose events one workloads report reads, and the most events read
 * for one of them. Kubernetes counts repeats on one event, so an object rarely has that many; as they come in name
 * order, which follows their creation, the bound stays well above the events reported.
 */
const WORKER_EVENTS = 5, EVENT_LOOKUPS = 20, EVENTS_PER_LOOKUP = 50;
/** States whose events are not read: nothing needs explaining. */
const QUIET_STATES = new Set<WorkerState>(['running', 'succeeded', 'terminating']);
/** How long polling may keep failing before the run is given up. */
const API_OUTAGE_MS = 5 * 60_000;
/** The highest limit on concurrent runs with this backend: the namespace's ResourceQuota and the nodes bound what really runs. */
const KUBERNETES_MAX_CONCURRENT = 500;

/**
 * The agent container: the provider reads its standard input from the run input; when it ends, the finish step uploads
 * the task branch (`aiws control transfer upload`). A failed upload fails a turn that succeeded.
 */
const AGENT_SCRIPT = [
  `"$@" < ${WORKER_PATHS.input}/${PROVIDER_INPUT_FILE}`,
  'code=$?',
  `aiws control transfer upload --workspace ${WORKER_PATHS.workspace} > /dev/null || { echo "AIWS: the result upload failed." >&2; [ "$code" -ne 0 ] || code=1; }`,
  'exit "$code"',
].join('\n');

/** A label value: at most 63 letters, digits, `-`, `_` or `.`, starting and ending with a letter or digit. */
const labelValue = (value: string): string => value.replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 63).replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
const tokenSecret = (job: string): string => `${job}-token`;
/** Where a detached worker notes the time of the last log line it reported, in the run's folder next to its input. */
const logPositionFile = (run: Run): string | undefined => run.inputDirectory ? join(dirname(run.inputDirectory), 'kubernetes-log.json') : undefined;
/** The log time to follow a Job again from: the last line reported before the service closed, else the run's last activity. */
function logPosition(run: Run, job: string): string | undefined {
  try {
    const saved = JSON.parse(readFileSync(logPositionFile(run) ?? '', 'utf8')) as { job?: unknown; time?: unknown };
    if (saved.job === job && typeof saved.time === 'string') return saved.time;
  } catch { /* Not detached gracefully: the service stopped without noting it. */ }
  return run.lastActivityAt;
}
const runSelector = (run: Pick<Run, 'id'>): string => `${KUBERNETES_LABELS.run}=${labelValue(run.id)}`;
const jobSelector = (job: string): string => `${KUBERNETES_LABELS.job}=${job}`;
const newer = <T extends { metadata?: { creationTimestamp?: string } }>(previous: T | undefined, item: T): T => {
  const created = (value: T): number => Date.parse(value.metadata?.creationTimestamp ?? '') || 0;
  return !previous || created(item) > created(previous) ? item : previous;
};
const newest = <T extends V1Pod | V1Job>(items: T[]): T | undefined => items.reduce<T | undefined>(newer, undefined);

/**
 * Runs each provider turn as a Kubernetes Job of one pod in the configured namespace. The pod shares no disk with the
 * service: its init container downloads the run's source and input through the run workspace transfer API into
 * emptyDir volumes, the agent container runs the provider in stream mode and then uploads the result. Output comes
 * from the pod log, the end and the exit code from the pod status. The pod gets its run token from a Secret of its
 * own, with the provider credentials of the run's team; the installation's come from the operator's provider Secret
 * where the team may use them. No control token, code host credentials, service account token or Docker socket. Stopping deletes the Job; pausing and terminals are not supported. After a
 * service restart, the run's Job is found by its labels and followed again with a new run token.
 */
export class KubernetesBackend implements ExecutionBackend {
  readonly id = 'kubernetes';
  readonly name = 'Kubernetes Job';
  readonly label = 'Kubernetes Job';
  readonly capabilities: ExecutionCapabilities = { host: false, pause: false, pty: false, maxConcurrent: KUBERNETES_MAX_CONCURRENT, workloads: true };
  /** Workers this service follows, by run: their own Job is removed once their pod ended, not by cleanup. */
  private readonly workers = new Map<string, KubernetesWorker>();
  private client: { key: string; value: Promise<KubernetesClient> } | undefined;
  /** Workloads reports by run filter (`''`: all), reused for one poll interval: the workers screen polls, maybe from several browsers. */
  private readonly reports = new Map<string, Promise<WorkloadsSnapshot>>();
  /** Why the events of the workers could not be read in the last report, already written to the service log. */
  private eventsRefusal: string | undefined;
  private readonly connect: (connection: KubernetesConnection) => Promise<KubernetesClient>;
  private readonly pollMs: number;
  private readonly env: NodeJS.ProcessEnv;

  /** `connect` and `pollMs` are for tests: a fake cluster and fast polling. */
  constructor(options: { connect?: (connection: KubernetesConnection) => Promise<KubernetesClient>; pollMs?: number; env?: NodeJS.ProcessEnv } = {}) {
    // The client (HTTP, TLS, the kubeconfig parser) loads when the backend first connects: the backend registry, which
    // every process reads (`aiws control settings set` offers its IDs), would otherwise load it for any command.
    this.connect = options.connect ?? (async (connection) => (await import('./kubernetes-client.js')).connectKubernetes(connection));
    this.pollMs = options.pollMs ?? 2_000;
    this.env = options.env ?? process.env;
  }
  agentPaths(): AgentPaths { return workerAgentPaths(); }
  prepare({ run, options, invocation, env, providerEnv }: LaunchSpec): PreparedLaunch {
    // Planning, drafting and organizing turns are not runs of the state: the transfer API cannot serve them.
    if (!run.inputDirectory || !options.token || options.readOnly) throw new ControlError('Kubernetes workers run task runs only, which move their workspace through the run transfer API. Planning, drafting and organizing need the native or Docker execution mode.', 409);
    const names = [RUN_ID_ENV, 'AIWS_TASK_ID', 'AIWS_AGENT_ID', 'AIWS_SKILLS_DIR', 'AIWS_AGENT_DIRECTORY_FILE', CONTROL_URL_ENV, ...Object.keys(providerEnv)];
    const values: Record<string, string> = Object.fromEntries(names.filter((name) => env[name] !== undefined).map((name) => [name, env[name]!]));
    return { executable: 'sh', args: ['-c', AGENT_SCRIPT, 'aiws-agent', invocation.executable, ...invocation.args], input: invocation.input,
      env: { ...values, ...workerEnv() } };
  }
  launch(spec: LaunchSpec, prepared: PreparedLaunch, callbacks: RuntimeCallbacks): RuntimeHandle {
    const { run } = spec, settings = kubernetesSettingsFromEnv(this.env);
    writeFileSync(join(run.inputDirectory!, PROVIDER_INPUT_FILE), prepared.input, { mode: 0o644 });
    const job = `aiws-${labelValue(run.id).toLowerCase().replace(/[^a-z0-9-]/g, '-')}-${randomBytes(3).toString('hex')}`;
    const worker = this.track(new KubernetesWorker(this.client$(settings), run, job, callbacks, this.pollMs, (released) => this.release(run.id, released)));
    worker.start(async (client) => {
      // The run's Secret holds its token (mounted as a file) and its team's provider credentials (only as env references).
      const secret: V1Secret = { metadata: { name: tokenSecret(job), labels: labels(spec, job) }, type: 'Opaque', stringData: { ...spec.credentials.team, [TOKEN_KEY]: spec.options.token! } };
      await client.createSecret(secret);
      let created: V1Job;
      try { created = await client.createJob(jobManifest(spec, prepared, job, settings)); }
      catch (error) { await client.deleteSecret(secret.metadata!.name!).catch(() => {}); throw error; }
      // The Secret goes with its Job, also when Kubernetes removes a finished Job by itself (ttlSecondsAfterFinished).
      if (created.metadata?.uid) await client.patchSecret(secret.metadata!.name!, { ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: job, uid: created.metadata.uid }] }).catch(() => {});
      callbacks.output('stderr', `Started Kubernetes Job ${job} in namespace ${client.namespace}.\n`);
    });
    return worker;
  }
  async reattach({ run, options }: ReattachSpec, callbacks: RuntimeCallbacks): Promise<RuntimeHandle | undefined> {
    const settings = kubernetesSettingsFromEnv(this.env), client$ = this.client$(settings), client = await client$;
    const job = newest((await client.listJobs(runSelector(run))).filter((item) => !item.metadata?.deletionTimestamp))?.metadata?.name;
    if (!job) return undefined;
    // The token the pod started with died with the service; the mounted Secret file takes the new one.
    if (options.token) await client.patchSecret(tokenSecret(job), { stringData: { [TOKEN_KEY]: options.token } }).catch((error: { code?: number }) => { if (error.code !== 404) throw error; });
    const worker = this.track(new KubernetesWorker(client$, run, job, callbacks, this.pollMs, (released) => this.release(run.id, released), logPosition(run, job)));
    worker.start();
    return worker;
  }
  async cleanup(run: Run): Promise<void> {
    // A worker still followed removes its Job once its pod ended: the finish step may still be uploading.
    if (this.workers.has(run.id)) return;
    const client = await this.client$(kubernetesSettingsFromEnv(this.env));
    for (const job of await client.listJobs(runSelector(run))) {
      const name = job.metadata?.name; if (!name) continue;
      await Promise.all([client.deleteJob(name), client.deleteSecret(tokenSecret(name))]);
    }
  }
  /** The worker Jobs and their pods in the namespace, also leftovers no run follows, newest first; events for those that are not running or finished cleanly. */
  workloads(filter: { runId?: string } = {}): Promise<WorkloadsSnapshot> {
    const key = filter.runId ?? '', cached = this.reports.get(key);
    if (cached) return cached;
    const value = this.readWorkloads(filter.runId);
    // Dropped after one poll interval, and at once when it failed.
    const forget = (): void => { if (this.reports.get(key) === value) this.reports.delete(key); };
    setTimeout(forget, this.pollMs).unref();
    value.catch(forget);
    this.reports.set(key, value);
    return value;
  }
  private async readWorkloads(runId: string | undefined): Promise<WorkloadsSnapshot> {
    const client = await this.client$(kubernetesSettingsFromEnv(this.env));
    const selector = runId ? `${WORKER_SELECTOR},${runSelector({ id: runId })}` : WORKER_SELECTOR;
    const [jobs, pods] = await Promise.all([client.listJobs(selector), client.listPods(selector)]);
    const followed = new Set([...this.workers.values()].map((worker) => worker.job));
    const byName = new Map<string, V1Job>(), podsByJob = new Map<string, V1Pod>();
    for (const job of jobs) if (job.metadata?.name) byName.set(job.metadata.name, job);
    for (const pod of pods) {
      const job = pod.metadata?.labels?.[KUBERNETES_LABELS.job];
      if (job) podsByJob.set(job, newer(podsByJob.get(job), pod));
    }
    // A pod whose Job is already gone is still shown while it terminates.
    const names = new Set([...byName.keys(), ...podsByJob.keys()]);
    const workers = Array.from(names, name => workload(client.namespace, name, byName.get(name), podsByJob.get(name), followed.has(name)))
      .sort((a, b) => Date.parse(b.createdAt ?? '') - Date.parse(a.createdAt ?? '') || 0);
    const { read, refused } = await readEvents(client, workers);
    // A report that needed no events (every worker running cleanly, or none) says nothing about the rights for them.
    if (read) this.logEventsRefusal(refused);
    // For system administrators: project viewers of one run get a generic warning (ExecutionBackendsService.runWorker).
    return { namespace: client.namespace, workers,
      warnings: refused ? [`The events of the workers could not be read: ${refused}. The service's Role needs get, list and watch on events in the ${client.namespace} namespace.`] : [] };
  }
  /** Writes why events cannot be read to the service log (stderr) when it changes, not on every report the workers screen polls. */
  private logEventsRefusal(refused: string | undefined): void {
    if (refused && refused !== this.eventsRefusal) process.stderr.write(`AIWS: The events of the Kubernetes workers could not be read: ${refused}\n`);
    this.eventsRefusal = refused;
  }
  private client$(settings: KubernetesSettings): Promise<KubernetesClient> {
    const key = JSON.stringify(settings.connection);
    if (this.client?.key !== key) {
      const value = this.connect(settings.connection);
      // A failed connection is tried again on the next run.
      value.catch(() => { if (this.client?.value === value) this.client = undefined; });
      this.client = { key, value };
    }
    return this.client.value;
  }
  private track(worker: KubernetesWorker): KubernetesWorker { this.workers.set(worker.run.id, worker); return worker; }
  private release(runId: string, worker: KubernetesWorker): void { if (this.workers.get(runId) === worker) this.workers.delete(runId); }
}

/** Environment both containers get: the run token file and a Git that accepts the workspace volume, which root owns. */
function workerEnv(): Record<string, string> {
  return { [CONTROL_TOKEN_FILE_ENV]: `${TOKEN_FOLDER}/${TOKEN_KEY}`, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: WORKER_PATHS.workspace };
}
function labels({ run, task, project }: Pick<LaunchSpec, 'run' | 'task' | 'project'>, job: string): Record<string, string> {
  return { [KUBERNETES_LABELS.managedBy]: MANAGED_BY, [KUBERNETES_LABELS.component]: WORKER_COMPONENT, [KUBERNETES_LABELS.run]: labelValue(run.id),
    [KUBERNETES_LABELS.task]: labelValue(task.id), [KUBERNETES_LABELS.project]: labelValue(project.id), [KUBERNETES_LABELS.job]: job };
}

/** The Job of one provider turn. */
export function jobManifest(spec: LaunchSpec, prepared: PreparedLaunch, job: string, settings: KubernetesSettings): V1Job {
  const { run, options } = spec, { image, ...worker } = options.worker;
  const env = (values: Record<string, string>): V1EnvVar[] => Object.entries(values).map(([name, value]) => ({ name, value }));
  // Provider credentials: the team's own from the run's Secret, the installation's from the operator's provider Secret
  // (a missing one is skipped). Only the variables the run's team may use (auth/provider-credentials.ts) are named.
  const { credentials: allowed } = spec;
  const credentials: V1EnvVar[] = [
    ...Object.keys(allowed.team).map((name) => ({ name, valueFrom: { secretKeyRef: { name: tokenSecret(job), key: name } } })),
    ...allowed.installation.map((name) => ({ name, valueFrom: { secretKeyRef: { name: settings.providerSecret, key: name, optional: true } } })),
  ];
  // The run's worker resources; Kubernetes has no per-pod PID limit (the kubelet's podPidsLimit sets it for every pod).
  const resources = { requests: { cpu: worker.cpuRequest, memory: worker.memoryRequest }, limits: { cpu: worker.cpuLimit, memory: worker.memoryLimit } };
  const securityContext = { allowPrivilegeEscalation: false, runAsNonRoot: true, capabilities: { drop: ['ALL'] } };
  const mounts = (readOnly: boolean) => [{ name: 'workspace', mountPath: WORKER_PATHS.workspace },
    { name: 'input', mountPath: WORKER_PATHS.input, readOnly }, { name: 'skills', mountPath: WORKER_PATHS.skills, readOnly },
    { name: 'token', mountPath: TOKEN_FOLDER, readOnly: true }];
  const download: V1Container = { name: CONTAINERS.download, image, imagePullPolicy: 'IfNotPresent', resources, securityContext,
    command: ['aiws', 'control', 'transfer', 'download', '--workspace', WORKER_PATHS.workspace, '--input', WORKER_PATHS.input, ...(run.skillsDirectory ? ['--skills', WORKER_PATHS.skills] : [])],
    env: env({ [RUN_ID_ENV]: run.id, [CONTROL_URL_ENV]: options.controlUrl, ...workerEnv() }), volumeMounts: mounts(false) };
  const agent: V1Container = { name: CONTAINERS.agent, image, imagePullPolicy: 'IfNotPresent', resources, securityContext, workingDir: WORKER_PATHS.workspace,
    command: [prepared.executable, ...prepared.args], env: [...env(prepared.env as Record<string, string>), ...credentials], volumeMounts: mounts(true) };
  const metadata = { labels: labels(spec, job) };
  return {
    apiVersion: 'batch/v1', kind: 'Job', metadata: { name: job, ...metadata },
    spec: {
      backoffLimit: 0, activeDeadlineSeconds: worker.timeoutMinutes * 60, ttlSecondsAfterFinished: settings.ttlSeconds,
      template: {
        metadata,
        spec: {
          restartPolicy: 'Never', automountServiceAccountToken: false, enableServiceLinks: false, terminationGracePeriodSeconds: 10,
          securityContext: { runAsUser: WORKER_USER.uid, runAsGroup: WORKER_USER.gid, fsGroup: WORKER_USER.gid, seccompProfile: { type: 'RuntimeDefault' } },
          initContainers: [download], containers: [agent],
          volumes: [{ name: 'workspace', emptyDir: {} }, { name: 'input', emptyDir: {} }, { name: 'skills', emptyDir: {} },
            { name: 'token', secret: { secretName: tokenSecret(job), defaultMode: 0o440, items: [{ key: TOKEN_KEY, path: TOKEN_KEY }] } }],
        },
      },
    },
  };
}

const iso = (value: string | undefined): string | undefined => {
  const time = value === undefined ? NaN : new Date(value).getTime();
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
};
/** `value` without its undefined fields, so reports carry only what is known. */
const known = <T extends object>(value: { [K in keyof T]: T[K] | undefined }): T => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;

/** The containers of one kind (init or not) of a pod: those its spec names, then those only its status names. */
function containersOf(specs: Array<{ name: string }> | undefined, statuses: V1ContainerStatus[] | undefined, init: boolean): WorkerContainer[] {
  const names = [...new Set([...(specs ?? []).map((item) => item.name), ...(statuses ?? []).map((item) => item.name)])];
  return names.map((name) => {
    const status = statuses?.find((item) => item.name === name), state = status?.state;
    const { running, waiting, terminated } = state ?? {};
    // No status yet: the pod waits for a node, or this container for the ones before it.
    return known<WorkerContainer>({ name, init, state: terminated ? 'terminated' : running ? 'running' : waiting || !status ? 'waiting' : 'unknown',
      reason: terminated?.reason ?? waiting?.reason, message: terminated?.message ?? waiting?.message, exitCode: terminated?.exitCode,
      restarts: status?.restartCount ?? 0, ready: status?.ready ?? false, startedAt: iso(running?.startedAt ?? terminated?.startedAt), finishedAt: iso(terminated?.finishedAt) });
  });
}
/** The worker's state, and what explains it. */
function workerState(job: V1Job | undefined, pod: V1Pod | undefined, containers: WorkerContainer[]): { state: WorkerState; reason?: string | undefined; message?: string | undefined } {
  if (job?.metadata?.deletionTimestamp || pod?.metadata?.deletionTimestamp) return { state: 'terminating' };
  const condition = (type: string) => job?.status?.conditions?.find((item) => item.type === type && item.status === 'True');
  const failed = condition('Failed');
  if (!pod) {
    if (failed) return { state: 'failed', reason: failed.reason, message: failed.message };
    return { state: condition('Complete') ? 'succeeded' : 'creating' };
  }
  const status = pod.status ?? {};
  // The states after which the backend gives the run up (check).
  const stuck = containers.find((item) => item.state === 'waiting' && item.reason && STUCK_REASONS.has(item.reason));
  if (stuck) return { state: 'stuck', reason: stuck.reason, message: stuck.message };
  switch (status.phase) {
    case 'Running': return { state: 'running' };
    case 'Succeeded': return { state: 'succeeded' };
    case 'Unknown': return { state: 'unknown', reason: status.reason, message: status.message };
    case 'Failed': {
      const ended = containers.find((item) => item.state === 'terminated' && item.exitCode !== 0);
      return { state: 'failed', reason: status.reason ?? failed?.reason ?? ended?.reason, message: status.message ?? failed?.message ?? ended?.message };
    }
  }
  const scheduled = status.conditions?.find((item) => item.type === 'PodScheduled');
  if (scheduled?.status === 'False') return { state: 'pending', reason: scheduled.reason, message: scheduled.message };
  // The init step runs or ended: the workspace is downloading, or the agent container is being created.
  if (containers.some((item) => item.init && item.state !== 'waiting')) return { state: 'starting' };
  const waiting = containers.find((item) => item.state === 'waiting' && item.reason && item.reason !== 'PodInitializing');
  return { state: 'pending', reason: waiting?.reason, message: waiting?.message };
}
/** One worker from its Job (absent once deleted) and its newest pod (absent until created). */
function workload(namespace: string, name: string, job: V1Job | undefined, pod: V1Pod | undefined, followed: boolean): WorkerWorkload {
  const labels = { ...job?.metadata?.labels, ...pod?.metadata?.labels }, status = pod?.status;
  const containers = pod ? [...containersOf(pod.spec?.initContainers, status?.initContainerStatuses, true), ...containersOf(pod.spec?.containers, status?.containerStatuses, false)] : [];
  return known<WorkerWorkload>({ runId: labels[KUBERNETES_LABELS.run], taskId: labels[KUBERNETES_LABELS.task], projectId: labels[KUBERNETES_LABELS.project],
    namespace, job: name, pod: pod?.metadata?.name, ...known(workerState(job, pod, containers)), phase: status?.phase, node: pod?.spec?.nodeName,
    createdAt: iso(job?.metadata?.creationTimestamp ?? pod?.metadata?.creationTimestamp), startedAt: iso(status?.startTime),
    restarts: containers.reduce((sum, item) => sum + item.restarts, 0), containers, events: [], followed });
}
function workerEvent(item: CoreV1Event): WorkerEvent {
  return known<WorkerEvent>({ type: item.type ?? 'Normal', reason: item.reason ?? '', message: item.message ?? '', object: `${item.involvedObject.kind ?? ''}/${item.involvedObject.name ?? ''}`,
    count: item.series?.count ?? item.count ?? 1, lastSeen: iso(item.series?.lastObservedTime ?? item.lastTimestamp ?? item.eventTime ?? item.firstTimestamp ?? item.metadata?.creationTimestamp) });
}
/**
 * Fills in the latest events of the workers that are not running or finished cleanly: their pod's (FailedScheduling,
 * Pulling, BackOff), or their Job's while it has no pod (FailedCreate, a full ResourceQuota) or once it failed
 * (DeadlineExceeded). `read` says whether any events were asked for; `refused` is the Kubernetes error instead of
 * failing when they cannot be read, such as without the rights for them.
 */
async function readEvents(client: KubernetesClient, workers: WorkerWorkload[]): Promise<{ read: boolean; refused: string | undefined }> {
  const job = (worker: WorkerWorkload) => ({ worker, kind: 'Job', name: worker.job });
  const lookups = workers.filter((worker) => !QUIET_STATES.has(worker.state))
    .flatMap((worker) => worker.pod ? [{ worker, kind: 'Pod', name: worker.pod }, ...worker.state === 'failed' ? [job(worker)] : []] : [job(worker)])
    .slice(0, EVENT_LOOKUPS);
  let refused: string | undefined;
  await Promise.all(lookups.map(async ({ worker, kind, name }) => {
    try { worker.events.push(...(await client.listEvents(`involvedObject.kind=${kind},involvedObject.name=${name}`, EVENTS_PER_LOOKUP)).map(workerEvent)); }
    catch (error) { refused ??= (error as Error).message; }
  }));
  for (const worker of workers) worker.events = worker.events.sort((a, b) => Date.parse(b.lastSeen ?? '') - Date.parse(a.lastSeen ?? '') || 0).slice(0, WORKER_EVENTS);
  return { read: lookups.length > 0, refused };
}

/** Nanoseconds since the epoch of an RFC 3339 time with up to nine fractional digits, for ordering log lines. */
function logTime(value: string): bigint | undefined {
  const match = /^(.+?)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)$/.exec(value);
  const seconds = match ? Date.parse(`${match[1]}${match[3]}`) : NaN;
  if (!match || Number.isNaN(seconds)) return undefined;
  return BigInt(seconds) * 1_000_000n + BigInt((match[2] ?? '').padEnd(9, '0'));
}

/**
 * One followed Job: monitors its pod, streams the agent container's log and reports the end once the pod is done and the
 * log read to its end. Log lines carry timestamps, so following again (a broken connection, a restart) skips what
 * was already reported.
 */
class KubernetesWorker implements RuntimeHandle {
  readonly pid = undefined;
  private timer: NodeJS.Timeout | undefined;
  private watch: AbortController | undefined;
  private watchRefused = false;
  private closed = false;
  private pod: string | undefined;
  private log: { stop(): void; startedAfterExit: boolean } | undefined;
  private exit: { code: number; error?: string } | undefined;
  private partial = '';
  private last: { time: string; key: bigint } | undefined;
  private failingSince: number | undefined;
  private drainAttempts = 0;
  /** Creating the Job; stopping waits for it, so a Job created meanwhile is deleted too. */
  private created: Promise<void> = Promise.resolve();

  constructor(private readonly client$: Promise<KubernetesClient>, readonly run: Run, readonly job: string, private readonly callbacks: RuntimeCallbacks,
    private readonly pollMs: number, private readonly released: (worker: KubernetesWorker) => void, since?: string) {
    const key = since ? logTime(since) : undefined;
    if (since && key !== undefined) this.last = { time: since, key };
  }
  /** Creates the Job with `create`, if given, then follows it. */
  start(create?: (client: KubernetesClient) => Promise<void>): void {
    this.created = this.client$.then(async (client) => { if (create && !this.closed) await create(client); });
    this.created.then(() => this.schedule(0), (error: Error) => this.finish(127, `The Kubernetes Job could not be created: ${error.message}`));
  }
  pause(): Promise<'suspended' | 'checkpoint'> { return Promise.reject(new ControlError('Kubernetes runs cannot pause.', 409)); }
  resume(): Promise<void> { return Promise.reject(new ControlError('Kubernetes runs cannot pause.', 409)); }
  async stop(): Promise<void> {
    if (this.closed) return;
    this.end();
    await this.created.catch(() => {});
    const client = await this.client$.catch(() => undefined);
    if (client) await Promise.allSettled([client.deleteJob(this.job), client.deleteSecret(tokenSecret(this.job))]);
    this.callbacks.close(137, `Deleted Kubernetes Job ${this.job}.`);
  }
  detach(): void {
    this.end();
    const file = logPositionFile(this.run);
    if (file && this.last) try { writeFileSync(file, JSON.stringify({ job: this.job, time: this.last.time })); } catch { /* The run's last activity is the fallback. */ }
  }

  private schedule(delay = this.pollMs): void {
    if (this.closed) return;
    this.timer = setTimeout(() => { void this.poll(); }, delay); this.timer.unref();
  }
  private async poll(): Promise<void> {
    if (this.closed) return;
    try {
      const client = await this.client$;
      const version = await this.check(client);
      this.failingSince = undefined;
      // A running worker already has a log stream. Hold off polling while both
      // that stream and a bounded watch from the list snapshot stay open.
      if (version && !this.closed && this.log && !this.exit && !this.watchRefused && client.waitForPodChange) {
        this.watch = new AbortController();
        try { await client.waitForPodChange(jobSelector(this.job), version, this.watch.signal); }
        catch (error) {
          // A Role can grant list without watch. Keep polling then. Transient
          // errors (including an expired version) retry from the next list.
          if ([400, 403, 404, 405].includes((error as { code: number }).code)) this.watchRefused = true;
        } finally { this.watch = undefined; }
      }
    } catch (error) {
      this.failingSince ??= Date.now();
      if (Date.now() - this.failingSince >= API_OUTAGE_MS) { this.finish(1, `Lost contact with the Kubernetes API: ${(error as Error).message}`); return; }
    }
    this.schedule();
  }
  private async check(client: KubernetesClient): Promise<string | undefined> {
    let version: string | undefined;
    const pod = newest(await client.listPods(jobSelector(this.job), value => { version = value; }));
    if (this.closed) return;
    if (!pod) {
      // Removed by someone else after the agent ended: what it reported stands.
      if (this.exit) { this.finish(this.exit.code, this.exit.error); return; }
      const job = (await client.listJobs(jobSelector(this.job)))[0];
      if (!job) { this.finish(1, `Kubernetes Job ${this.job} is gone.`); return; }
      const failed = job.status?.conditions?.find((condition) => condition.type === 'Failed' && condition.status === 'True');
      if (failed) this.finish(1, `Kubernetes Job ${this.job} failed: ${[failed.reason, failed.message].filter(Boolean).join(': ')}`);
      return;
    }
    this.pod = pod.metadata?.name;
    const status = pod.status, download = status?.initContainerStatuses?.find((item) => item.name === CONTAINERS.download)?.state?.terminated;
    if (download && download.exitCode !== 0) {
      const output = await client.readLog(this.pod!, CONTAINERS.download, 50).catch(() => '');
      if (this.closed) return;
      if (output) this.callbacks.output('stderr', output);
      this.finish(download.exitCode || 1, `The worker could not download the run's workspace (exit code ${download.exitCode}).`); return;
    }
    const stuck = [...status?.initContainerStatuses ?? [], ...status?.containerStatuses ?? []].map((item) => item.state?.waiting).find((waiting) => waiting?.reason && STUCK_REASONS.has(waiting.reason));
    if (stuck) { this.finish(1, `The worker pod cannot start: ${stuck.reason}${stuck.message ? `: ${stuck.message}` : ''}`); return; }
    const agent = status?.containerStatuses?.find((item) => item.name === CONTAINERS.agent)?.state;
    const terminated = agent?.terminated;
    if (terminated && !this.exit) {
      this.exit = { code: terminated.exitCode, ...(terminated.exitCode !== 0 && terminated.reason && terminated.reason !== 'Error' ? { error: `${terminated.reason}${terminated.message ? `: ${terminated.message}` : ''}` } : {}) };
    }
    if (!agent?.running && !terminated) {
      // Deadline exceeded or evicted before the agent ran.
      if (status?.phase === 'Failed') this.finish(1, `The worker pod failed: ${[status.reason, status.message].filter(Boolean).join(': ') || 'no reason given'}`);
      return;
    }
    // The pod ended, but its log could not be read to the end in a few polls: what arrived is the output.
    if (this.exit && ++this.drainAttempts > 5) { this.finish(this.exit.code, this.exit.error); return; }
    if (!this.log) this.follow(client, pod);
    return version;
  }
  private follow(client: KubernetesClient, pod: V1Pod): void {
    const startedAfterExit = Boolean(this.exit);
    const log = { startedAfterExit, stop: client.followLog(pod.metadata!.name!, CONTAINERS.agent, this.last?.time, {
      data: (text) => { if (this.log === log) this.write(text); },
      end: () => {
        if (this.log !== log) return;
        this.log = undefined;
        this.watch?.abort();
        // A log that ended after the container did holds everything; otherwise the next poll follows again from the last line.
        if (this.exit && log.startedAfterExit) this.finish(this.exit.code, this.exit.error);
      },
    }) };
    this.log = log;
  }
  private write(text: string): void {
    const lines = `${this.partial}${text}`.split('\n');
    this.partial = lines.pop() ?? '';
    const output = lines.map((line) => this.line(line)).filter((line) => line !== undefined).join('');
    if (output) this.callbacks.output('stdout', output);
  }
  /** A log line without its timestamp, or undefined when it was reported before. */
  private line(line: string, newline = '\n'): string | undefined {
    const space = line.indexOf(' '), time = space < 0 ? line : line.slice(0, space), key = logTime(time);
    if (key === undefined) return `${line}${newline}`;
    if (this.last && key <= this.last.key) return undefined;
    this.last = { time, key };
    return `${space < 0 ? '' : line.slice(space + 1)}${newline}`;
  }
  private end(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.watch?.abort();
    this.log?.stop(); this.log = undefined;
    this.released(this);
  }
  private finish(code: number, error?: string): void {
    if (this.closed) return;
    if (this.partial) { const rest = this.line(this.partial, ''); this.partial = ''; if (rest) this.callbacks.output('stdout', rest); }
    this.end();
    // The pod has ended: its Job and token go now; Kubernetes removes what this misses after ttlSecondsAfterFinished.
    void this.client$.then((client) => Promise.allSettled([client.deleteJob(this.job), client.deleteSecret(tokenSecret(this.job))])).catch(() => {});
    this.callbacks.close(code, error);
  }
}

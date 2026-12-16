import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { V1Container, V1EnvVar, V1Job, V1Pod, V1Secret } from '@kubernetes/client-node';
import { CONTROL_TOKEN_FILE_ENV } from '../../shared/core/control-endpoint.js';
import { ControlError, type Run } from '../types.js';
import { connectKubernetes, type KubernetesClient, type KubernetesConnection } from './kubernetes-client.js';
import type { AgentPaths, ExecutionBackend, ExecutionCapabilities, LaunchSpec, PreparedLaunch, ReattachSpec, RuntimeCallbacks, RuntimeHandle } from './types.js';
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
const CONTAINERS = { download: 'download', agent: 'agent' } as const;
/** The run token's mount: one file the service rewrites when it issues a new token, which the CLI reads on every call (AIWS_CONTROL_TOKEN_FILE). */
const TOKEN_FOLDER = '/run/aiws/token', TOKEN_KEY = 'token';
/** The provider's standard input travels in the run input as this file. */
export const PROVIDER_INPUT_FILE = 'provider-input.txt';
/** Waiting reasons after which a pod never starts by itself. */
const STUCK_REASONS = new Set(['ImagePullBackOff', 'ErrImageNeverPull', 'InvalidImageName', 'CreateContainerConfigError', 'CreateContainerError']);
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
const newest = <T extends { metadata?: { creationTimestamp?: Date | string } }>(items: T[]): T | undefined =>
  [...items].sort((a, b) => Date.parse(String(b.metadata?.creationTimestamp ?? 0)) - Date.parse(String(a.metadata?.creationTimestamp ?? 0)))[0];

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
  readonly capabilities: ExecutionCapabilities = { host: false, pause: false, pty: false, maxConcurrent: KUBERNETES_MAX_CONCURRENT };
  /** Workers this service follows, by run: their own Job is removed once their pod ended, not by cleanup. */
  private readonly workers = new Map<string, KubernetesWorker>();
  private client: { key: string; value: Promise<KubernetesClient> } | undefined;
  private readonly connect: (connection: KubernetesConnection) => Promise<KubernetesClient>;
  private readonly pollMs: number;
  private readonly env: NodeJS.ProcessEnv;

  /** `connect` and `pollMs` are for tests: a fake cluster and fast polling. */
  constructor(options: { connect?: (connection: KubernetesConnection) => Promise<KubernetesClient>; pollMs?: number; env?: NodeJS.ProcessEnv } = {}) {
    this.connect = options.connect ?? connectKubernetes;
    this.pollMs = options.pollMs ?? 2_000;
    this.env = options.env ?? process.env;
  }
  agentPaths(): AgentPaths { return workerAgentPaths(); }
  prepare({ run, options, invocation, env, providerEnv }: LaunchSpec): PreparedLaunch {
    // Planning, drafting and organizing turns are not runs of the state: the transfer API cannot serve them.
    if (!run.inputDirectory || !options.token || options.readOnly) throw new ControlError('Kubernetes workers run task runs only, which move their workspace through the run transfer API. Planning, drafting and organizing need the native or Docker execution mode.', 409);
    const names = ['AIWS_RUN_ID', 'AIWS_TASK_ID', 'AIWS_AGENT_ID', 'AIWS_SKILLS_DIR', 'AIWS_AGENT_DIRECTORY_FILE', 'AIWS_CONTROL_URL', ...Object.keys(providerEnv)];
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
  return { [KUBERNETES_LABELS.managedBy]: 'ai-agent-workspace', [KUBERNETES_LABELS.component]: 'worker', [KUBERNETES_LABELS.run]: labelValue(run.id),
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
    env: env({ AIWS_RUN_ID: run.id, AIWS_CONTROL_URL: options.controlUrl, ...workerEnv() }), volumeMounts: mounts(false) };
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

/** Nanoseconds since the epoch of an RFC 3339 time with up to nine fractional digits, for ordering log lines. */
function logTime(value: string): bigint | undefined {
  const match = /^(.+?)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)$/.exec(value);
  const seconds = match ? Date.parse(`${match[1]}${match[3]}`) : NaN;
  if (!match || Number.isNaN(seconds)) return undefined;
  return BigInt(seconds) * 1_000_000n + BigInt((match[2] ?? '').padEnd(9, '0'));
}

/**
 * One followed Job: polls its pod, streams the agent container's log and reports the end once the pod is done and the
 * log read to its end. Log lines carry timestamps, so following again (a broken connection, a restart) skips what
 * was already reported.
 */
class KubernetesWorker implements RuntimeHandle {
  readonly pid = undefined;
  private timer: NodeJS.Timeout | undefined;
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
      await this.check(client);
      this.failingSince = undefined;
    } catch (error) {
      this.failingSince ??= Date.now();
      if (Date.now() - this.failingSince >= API_OUTAGE_MS) { this.finish(1, `Lost contact with the Kubernetes API: ${(error as Error).message}`); return; }
    }
    this.schedule();
  }
  private async check(client: KubernetesClient): Promise<void> {
    const pod = newest(await client.listPods(jobSelector(this.job)));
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
  }
  private follow(client: KubernetesClient, pod: V1Pod): void {
    const startedAfterExit = Boolean(this.exit);
    const log = { startedAfterExit, stop: client.followLog(pod.metadata!.name!, CONTAINERS.agent, this.last?.time, {
      data: (text) => { if (this.log === log) this.write(text); },
      end: () => {
        if (this.log !== log) return;
        this.log = undefined;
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

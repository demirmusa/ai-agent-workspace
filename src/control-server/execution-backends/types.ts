import type { ProviderInvocation } from '../ai-providers/types.js';
import type { CredentialSource, Project, ProviderArgs, Run, Task } from '../types.js';
import type { WorkerSpec } from './worker.js';

export interface RuntimeCallbacks {
  output(stream: 'stdout' | 'stderr' | 'terminal', text: string): void;
  close(code: number, error?: string): void;
  /**
   * PTY only, called instead of close: the shared PTY host stopped unexpectedly and the process ended with it, as with a
   * service restart, so its owner opens it again the way a restarted service does. Without it, close reports a failure.
   */
  lost?(message: string): void;
}
/** A running agent process, whatever runs it. */
export interface RuntimeHandle {
  /** The local process that runs it, if any: the provider process of a stream run, the shared PTY host of a PTY, the CLI that drives a container. */
  pid: number | undefined;
  pause(): Promise<'suspended' | 'checkpoint'>;
  resume(): Promise<void>;
  stop(): Promise<void>;
  input?(data: string): void; resize?(cols: number, rows: number): void; clear?(): void;
  /**
   * The service is closing: lets go of an agent that keeps working without it, to be attached again after the restart
   * (ExecutionBackend.reattach). No callback follows. Without it, the service stops the agent when it closes.
   */
  detach?(): void;
}
export interface RuntimeOptions {
  /** The image and resources of a worker backend (resolveWorker); a backend that runs on this machine ignores it. */
  worker: WorkerSpec;
  controlUrl: string; token?: string;
  readOnly?: boolean;
  providerHome?: string;
  providerArgs?: ProviderArgs;
  /** Environment that runs the provider as the task's account (ProviderAccounts.launchEnv). */
  accountEnv?: Record<string, string>;
  /** The provider credentials of the project's team (auth/provider-credentials.ts); without them, the installation's. */
  credentials?: RunCredentials;
}

/**
 * The provider credentials one provider turn may use, resolved from the team that owns the run's project. A run never
 * gets a variable that is in neither list, and never another team's value.
 */
export interface RunCredentials {
  /** The team the project belongs to; absent without teams (single-user mode). */
  teamId?: string;
  /** Variables with the team's own values. */
  team: Record<string, string>;
  /** Variables the turn takes from the installation's defaults: the service's environment, or a Kubernetes worker's provider Secret. */
  installation: string[];
  /** Where each provider's credentials come from, by provider ID. */
  sources: Record<string, CredentialSource>;
}

/** Where the agent finds its workspace and the run's files, as paths in the environment the backend runs it in. */
export interface AgentPaths {
  /** The project folder or task worktree the agent works in. */
  workspace: string;
  /** The run's input folder: prompt.md, agents.json and images/. Empty when the run has none. */
  input: string;
  /** The run's skills folder. Empty when the run has none. */
  skills: string;
  /** Joins path segments the way the agent's system does. */
  join(...parts: string[]): string;
}

/** What a backend can do; the service asks these instead of comparing execution mode IDs. */
export interface ExecutionCapabilities {
  /**
   * The agent runs directly on this machine as the service's own user. It acts as the operator (it keeps the control
   * token instead of a run token), it sees this machine's provider homes and session history (resuming host sessions,
   * provider accounts, live sessions, session IDs AIWS assigns up front, the last answer of a terminal run), and a task
   * worktree may share the main checkout's installed dependencies.
   */
  host: boolean;
  /** A running agent can be paused and resumed. */
  pause: boolean;
  /** Runs can use an interactive terminal (PTY); without it every run streams its output. */
  pty: boolean;
  /**
   * The highest limit on concurrent runs (global, team or project) this backend accepts; absent: MACHINE_MAX_CONCURRENT.
   * A backend that runs agents on this machine stays at that bound; one that spreads them over a cluster may allow more.
   */
  maxConcurrent?: number;
  /**
   * The backend runs each agent as a worker the service can list (ExecutionBackend.workloads): its Job, pod, containers
   * and recent events. The workers screen and `GET system/workers` exist only for such a backend.
   */
  workloads?: boolean;
}
/** The highest limit on concurrent runs for agents that all run on one machine. */
export const MACHINE_MAX_CONCURRENT = 50;

/** The backend list as settings, the interface and the CLI show it. */
export interface ExecutionBackendInfo { id: string; name: string; label: string; capabilities: ExecutionCapabilities }

/** One provider turn of a run, as the service prepared it, before a backend wraps it. */
export interface LaunchSpec {
  /** The project with `repositoryPath` set to the run's workspace on this machine. */
  project: Project;
  task: Task;
  run: Run;
  options: RuntimeOptions;
  /** The provider's command line. */
  invocation: ProviderInvocation;
  /**
   * The provider's environment when it runs on this machine: the service's own environment without its secrets, the
   * AIWS variables and the provider credentials of `credentials`.
   */
  env: NodeJS.ProcessEnv;
  /** The provider credentials of this turn; `env` already holds their values. */
  credentials: RunCredentials;
  /** Variables the provider sets for every run (IAIProvider.runEnv). */
  providerEnv: Record<string, string>;
  /** The run's paths as the agent sees them (this backend's agentPaths). */
  paths: AgentPaths;
}
/** A command that starts on this machine: the provider itself, or what runs it elsewhere. */
export interface PreparedLaunch { executable: string; args: string[]; input: string; env: NodeJS.ProcessEnv }
/** What a backend needs to find a run again after the service restarted. */
export interface ReattachSpec { project: Project; task: Task; run: Run; options: RuntimeOptions }

/**
 * Where a worker is, summed up for the workers screen: `creating` (the Job has no pod yet), `pending` (the pod waits
 * for a node or its image), `starting` (the init step downloads the workspace), `running`, `succeeded`, `failed`,
 * `stuck` (a container cannot start: ImagePullBackOff, CrashLoopBackOff, ...), `terminating` (being deleted) or
 * `unknown` (the node stopped reporting).
 */
export type WorkerState = 'creating' | 'pending' | 'starting' | 'running' | 'succeeded' | 'failed' | 'stuck' | 'terminating' | 'unknown';
/** One container of a worker pod. Times are ISO 8601. */
export interface WorkerContainer {
  name: string;
  /** An init container, which ends before the others start (Kubernetes: `download`). */
  init: boolean;
  state: 'waiting' | 'running' | 'terminated' | 'unknown';
  /** Why it waits or ended: ContainerCreating, PodInitializing, ImagePullBackOff, Completed, Error, OOMKilled, ... */
  reason?: string;
  message?: string;
  exitCode?: number;
  restarts: number;
  ready: boolean;
  startedAt?: string;
  finishedAt?: string;
}
/** A cluster event about a worker's Job or pod (Scheduled, FailedScheduling, Pulling, Failed, BackOff, ...). */
export interface WorkerEvent {
  /** `Normal` or `Warning`. */
  type: string;
  reason: string;
  message: string;
  /** The object it is about, as `Kind/name`: `Pod/aiws-run-1-ab12cd-x7k2p`, `Job/aiws-run-1-ab12cd`. */
  object: string;
  /** How often it happened. */
  count: number;
  /** When it last happened (ISO 8601). */
  lastSeen?: string;
}
/** One worker: the Job of one provider turn and its pod. Times are ISO 8601. */
export interface WorkerWorkload {
  /** From the worker's labels; absent when a label is missing. */
  runId?: string;
  taskId?: string;
  projectId?: string;
  namespace: string;
  job: string;
  /** Absent while the Job has no pod. */
  pod?: string;
  state: WorkerState;
  /** The pod's phase: Pending, Running, Succeeded, Failed or Unknown. */
  phase?: string;
  /** What explains the state, when something does: a stuck container's reason, Unschedulable, DeadlineExceeded, ... */
  reason?: string;
  message?: string;
  /** The node the pod was scheduled on. */
  node?: string;
  /** When the Job was created. */
  createdAt?: string;
  /** When the pod started on its node. */
  startedAt?: string;
  /** Container restarts, all containers together. */
  restarts: number;
  /** Init containers first, in pod order. */
  containers: WorkerContainer[];
  /** The latest events, newest first; read only for workers that are not running or finished cleanly. */
  events: WorkerEvent[];
  /**
   * A run of this service follows the worker. False for a leftover Job: its run ended and its removal failed, or another
   * service started it. Leftovers are shown, not removed: Kubernetes deletes a finished Job after its TTL.
   */
  followed: boolean;
}
/** What ExecutionBackend.workloads returns. */
export interface WorkloadsSnapshot {
  /** Where the workers run (Kubernetes: the runs namespace). */
  namespace: string;
  /** Newest first. */
  workers: WorkerWorkload[];
  /** What could not be read and why, such as events without the rights for them; the rest is still reported. */
  warnings: string[];
}
/** `GET /api/system/workers`: the workers of the active execution backend. */
export interface WorkersReport extends WorkloadsSnapshot {
  /** The execution mode whose workers these are. */
  backend: string;
  /** When the report was made (ISO 8601). */
  generatedAt: string;
}
/** `GET /api/runs/:run/worker`: the newest worker of one run, null when it has none (not started yet, or ended and removed). */
export interface RunWorkerReport {
  runId: string;
  backend: string;
  namespace: string;
  generatedAt: string;
  worker: WorkerWorkload | null;
  /** One generic sentence when part of the worker could not be read; why is only in the workers report and the service log. */
  warnings: string[];
}

/**
 * Where and how agent processes run. Each backend is one class registered in ExecutionBackendsService
 * (execution-backends/service.ts), the single owner of the valid execution modes; a run keeps the ID of the backend
 * that started it in `Run.executionMode`. A backend is free to run the agent elsewhere: it gets the run's input
 * (`Run.inputDirectory`, `Run.skillsDirectory`) on this machine, reports output and the end through the callbacks
 * and is stopped, paused and resumed through the handle it returns.
 *
 * A backend whose workers share no disk with the service (Kubernetes) moves the workspace through the transfer API
 * (service/run-transfer.ts) with the run token: the worker's init step runs `aiws control transfer download`, its
 * finish step `aiws control transfer upload`, and `aiws control complete` uploads before it completes. The finish step
 * may still upload after the run completed, as long as the backend has not reported the end yet: report `close` only
 * once the finish step is over, and let `stop` end the worker without it.
 */
export interface ExecutionBackend {
  /** The execution mode stored in settings and runs. */
  readonly id: string;
  /** English name for the API, the CLI and logs. */
  readonly name: string;
  /** The settings label: Turkish source text the interface translates (`AIWSI18n.text`), with its English entry in control-ui/translations-en.js. */
  readonly label: string;
  readonly capabilities: ExecutionCapabilities;
  /** The run's paths as the agent sees them; prompts, provider arguments and attachments use these. */
  agentPaths(run: Run, project: Project): AgentPaths;
  /** Throws when run files (skills, input) kept in a temporary folder outside the service's data directory (`dataDirectory` false) cannot reach the agent. */
  assertRunFiles?(dataDirectory: boolean): void;
  /** The command that starts the provider turn on this machine. Throws when the backend cannot run it. */
  prepare(spec: LaunchSpec): PreparedLaunch;
  /** Starts the prepared turn: output and the end are reported through `callbacks`, in stream or terminal (PTY) mode as `spec.run.terminalMode` says. */
  launch(spec: LaunchSpec, prepared: PreparedLaunch, callbacks: RuntimeCallbacks): RuntimeHandle;
  /**
   * After a service restart: the run's agent still working elsewhere, attached again, or undefined when it is gone. A
   * backend without this method loses its agents with the service, and their runs are interrupted. The run's earlier
   * run token did not survive the restart; `spec.options.token` is a new one.
   */
  reattach?(spec: ReattachSpec, callbacks: RuntimeCallbacks): Promise<RuntimeHandle | undefined>;
  /** Removes what the backend kept for a run once it ended for good (completed, failed, cancelled or interrupted). */
  cleanup?(run: Run): Promise<void>;
  /**
   * The backend's workers as they are now, also leftovers no run follows; with `runId`, only that run's. Present
   * exactly when `capabilities.workloads` is true. Logs are not part of it: a worker's output is its run's output.
   */
  workloads?(filter?: { runId?: string }): Promise<WorkloadsSnapshot>;
}

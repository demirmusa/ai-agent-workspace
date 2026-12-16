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
}

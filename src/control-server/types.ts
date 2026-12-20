import type { HistoryTaskSource } from './history-import.js';
import type { AIProviderInfo } from './ai-providers/types.js';
import type { UsageKey } from './ai-providers/usage.js';
import type { CodeHostInfo } from './code-hosts.js';
import type { RepositoryDiscoverySettings } from './repository-onboarding.js';
import type { ProjectClaimStatus } from './service/code-host-claims.js';
import type { ExecutionBackendInfo } from './execution-backends/types.js';
export type TaskStatus = 'backlog' | 'ready' | 'running' | 'waiting' | 'paused' | 'review' | 'completing' | 'done' | 'failed' | 'cancelled';
export type Provider = 'codex' | 'claude' | 'opencode' | 'agy' | 'copilot' | 'command';
export type DefaultProvider = Exclude<Provider, 'command'>;
export type ProviderArgs = Record<Exclude<Provider, 'command'>, string[]>;
export type RunStatus = 'running' | 'waiting' | 'paused' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
export type TerminalMode = 'stream' | 'pty';
/** The ID of a registered execution backend (`execution-backends/`): where and how agent processes run. */
export type ExecutionMode = string;
export const TASK_PRIORITY = { high: 3, medium: 2, low: 1 } as const;
export interface TaskSearchItem { id: string | null; reference: string; code: string; title: string; status: TaskStatus; projectId: string; workItemNumber?: number; workItemUrl?: string; remote: boolean }
export interface TaskSearchResult { items: TaskSearchItem[]; nextCursor: string | null }
export type HistoryProvider = 'codex' | 'claude';
export type AgentExecutionStatus = 'running' | 'waiting' | 'completed' | 'failed' | 'interrupted' | 'stopped' | 'pending' | 'unknown';
export interface AgentExecutionNode { id: string; parentId: string | null; provider: DefaultProvider; sessionId?: string; toolUseId?: string; name: string; role?: string; status: AgentExecutionStatus; startedAt?: string; updatedAt?: string; finishedAt?: string; sourceId?: string; transcriptAvailable: boolean; readOnly: true; aliases?: string[]; parentKnown?: boolean; model?: string; activity?: AgentActivity; kind?: 'workflow'; phase?: string; description?: string; phases?: Array<{ title: string; detail?: string }> }
/** The latest tool call an agent made, with its arguments trimmed to the strings a one-line summary needs. */
export interface AgentActivity { tool: string; input: Record<string, unknown>; at?: string }
export interface AgentExecutionTree { rootId: string; agents: AgentExecutionNode[] }
export interface AgentGraphResult { agentTree: AgentExecutionTree; warnings: string[]; sourceAvailable: boolean }
/** What a piece of an agent's context window holds; the interface names and colours each kind. */
export type ContextKind = 'system' | 'tools' | 'memory' | 'chat' | 'reasoning' | 'file' | 'search' | 'shell' | 'tool' | 'agent' | 'summary';
/** Content of one kind and source in a context window; `label` is a file or tool name, absent for the kind's own name. `merged` gathers the kind's smaller sources. */
export interface ContextBlock { id: string; kind: ContextKind; label?: string; path?: string; tokens: number; count: number; merged?: boolean }
/**
 * An agent's context window read from its session transcript. `used` is what the provider last reported (when `measured`)
 * plus content added since; block sizes are estimated from text length and scaled to that report.
 */
export interface ContextWindowSnapshot { provider: HistoryProvider; model?: string; window: number | null; used: number; measured: boolean; blocks: ContextBlock[]; compactions: number; updatedAt?: string }
export interface ContextWindowResult { agents: AgentExecutionNode[]; agentId: string; snapshot: ContextWindowSnapshot | null; warnings: string[] }
export interface AgentTranscript { runs: Run[]; events: ControlEvent[]; messages: TaskMessage[]; questions: Question[]; nextCursor: string | null; truncated: boolean; warnings: string[] }
export interface HistoricalSession { id: string; provider: HistoryProvider; sessionId: string; title: string; firstUserMessage?: string; status?: AgentExecutionStatus; cwd: string; createdAt: string; updatedAt: string; canResume: boolean; /** Provider subagent sessions this root session spawned, listed on demand from its agent tree. */ subagentCount?: number }
/** idle: the turn ended and the prompt is open; waiting: the session is blocked on the user (a permission dialog). */
export type SessionActivity = 'working' | 'idle' | 'waiting' | 'unknown';
export interface LiveSession extends HistoricalSession { projectId: string | null; projectName: string; processId: number; active: true; activity: SessionActivity; external: true; readOnly: true }
export interface LiveSessionPage { items: LiveSession[]; managedTitles: Record<string, string>; warnings: string[] }
export type SessionHistorySort = 'recent' | 'oldest' | 'created';
export interface SessionHistoryPage { items: HistoricalSession[]; nextCursor: string | null; total: number; counts: Record<HistoryProvider, number>; warnings: string[] }
export interface SessionHistoryDetail { session: HistoricalSession; events: ControlEvent[]; messages: TaskMessage[]; nextCursor: string | null; truncated: boolean; warnings: string[] }
export interface HistoryResume { sourceId: string; sessionId: string; provider: DefaultProvider; initialMessage: string;
  /** The session ID was recorded from the agent or its provider; no readable history file backs it. */
  recorded?: boolean }
/** A provider session that worked on a task; the latest one is resumed for follow-up work. */
export interface TaskSession { runId: string; provider: DefaultProvider; sessionId: string; agentId: string | null; agentName: string; model?: string; source: 'agent' | 'provider' | 'assigned'; recordedAt: string }
export interface WorkflowStep { id: string; name: string; agentId: string; instructions: string; condition: 'always' | 'deploy_requested' }
export interface WorkflowDefinition { id: string; name: string; description: string; projectId: string | null; enabled: boolean; trigger: 'always' | 'requested'; steps: WorkflowStep[]; revision: number; createdAt: string; updatedAt: string }
/**
 * A task's journal at a glance, which the state view adds to each task (`task.journal`) so a board card needs no page
 * of the journal: how many messages the task has and its newest events (`TASK_JOURNAL_EVENTS`), oldest first.
 */
export interface TaskJournalSummary { messages: number; events: ControlEvent[] }
export interface TaskMessage { id: string; taskId: string; runId: string | null; agentId: string | null; authorType: 'user' | 'agent' | 'system'; authorName: string; text: string; createdAt: string }
export interface PlannerMessage { id: string; projectId: string; role: 'user' | 'assistant' | 'system'; text: string; createdAt: string; taskIds?: string[] }
export interface SkillFile { path: string; content: string; encoding?: 'utf8' | 'base64'; executable?: boolean }
export interface SkillDefinition {
  id: string; name: string; description: string; content: string; files: SkillFile[];
  revision: number; createdAt: string; updatedAt: string;
}
export interface AgentTemplateSource { templateId: string; url: string; repository: string; revision: string; license: string }
export interface AgentTemplate {
  id: string; name: string; description: string; provider: Provider; category: string;
  source: { title: string; url: string; repository: string; revision: string }; license: string;
  instructions: string; context: string; capabilities: string[]; skillIds: string[]; sourceSha256: string;
}
export interface AgentTemplateCatalog { schemaVersion: 1; notice: string; officialReference: string; items: AgentTemplate[] }
export interface AgentDefinition {
  id: string; name: string; description: string; provider: Provider; model?: string; reasoningEffort?: string;
  command?: { executable: string; args: string[] };
  instructions: string; context: string; skillIds: string[]; enabled: boolean;
  capabilities?: string[]; terminalMode?: TerminalMode;
  templateSource?: AgentTemplateSource;
  revision: number; createdAt: string; updatedAt: string;
}
export interface ExecutionSnapshot {
  agent: AgentDefinition | null; skills: SkillDefinition[]; provider: Provider; model?: string; reasoningEffort?: string;
  /** Provider account the run uses; absent for the default login. */
  account?: string;
  command?: { executable: string; args: string[] }; instructions: string; context: string;
  task: { title: string; description: string }; createdAt: string;
  terminalMode?: TerminalMode; directory?: Array<Pick<AgentDefinition, 'id' | 'name' | 'provider' | 'description' | 'capabilities'>>;
}
/**
 * A project's link to its code host (see control-server/code-hosts.ts): `host` is the provider id, `repository` the repository
 * there. The other fields belong to the host, such as the GitHub Projects board and its status mapping.
 */
export interface ProjectConnection { host: string; repository: string; [field: string]: unknown }
/** A task's work item on the project's code host, such as a GitHub issue. `baseline` holds the values both sides agreed on at the last sync. */
export interface WorkItemLink {
  number: number; url?: string;
  /** The host's own ids of the work item and of its card on the board. */
  remoteId?: string; boardItemId?: string;
  updatedAt?: string; lastSyncedAt?: string;
  baseline?: { title: string; description: string; status: TaskStatus; labels?: string[]; milestone?: number | null };
}
/** A project label; the fields and limits match code host (GitHub) issue labels so they round-trip unchanged. */
export interface ProjectLabel { name: string; color: string; description: string }
export type MilestoneState = 'open' | 'closed';
/** The fields a project milestone shares with a code host milestone. `dueOn` is a calendar date (YYYY-MM-DD) or null. */
export interface MilestoneFields { title: string; description: string; dueOn: string | null; state: MilestoneState }
/**
 * A project milestone: a titled, optionally dated goal that groups tasks and can be closed.
 * `remote` links it to the repository milestone on the code host; `baseline` holds the values both sides agreed on at the last sync.
 */
export interface ProjectMilestone extends MilestoneFields {
  id: string; createdAt: string; updatedAt: string; closedAt?: string;
  remote?: { number: number; url?: string; baseline: MilestoneFields };
}
/** A script of the project that can be started from the header's Run button. `path` is relative to the repository, with forward slashes. With `npmScript`, `path` is a package.json and the script is `npm run <npmScript>`. */
/** A project run script: a script file or npm script inside the repository (`path`), or a custom shell `command` run in the project folder. */
export interface RunScript { id: string; name: string; path?: string; npmScript?: string; command?: string; args?: string; askArgs?: boolean }
/** The provider-owned subset of global settings that projects may override. */
export type ProviderSettings = Partial<Omit<Pick<ControlSettings, 'defaultProvider' | 'providerArgs' | 'addedProviders' | 'defaultModels' | 'disabledModels' | 'autoModeProviders' | 'customProviders' | 'modelAutoMerge'>, 'providerArgs'>> & { providerArgs?: Partial<ProviderArgs> };
export type TaskMergeMode = 'branch' | 'pull-request';
export const DEFAULT_TASK_MERGE_MODE: TaskMergeMode = 'pull-request';
/** Whether a task waiting in review keeps its execution slot ('keep') or frees it for the next task ('release'). */
export type ReviewSlotMode = 'keep' | 'release';
export const DEFAULT_REVIEW_SLOT: ReviewSlotMode = 'keep';
/**
 * How automatic sync learns about changes on code hosts that can send webhooks: `polling` asks every interval;
 * `webhook` reacts to deliveries and polls only as a slow fallback; `both` does both at full speed.
 */
export const CHANGE_DETECTION_MODES = ['polling', 'webhook', 'both'] as const;
export type ChangeDetectionMode = typeof CHANGE_DETECTION_MODES[number];
export const DEFAULT_CHANGE_DETECTION: ChangeDetectionMode = 'polling';
/** What an audit record (audit-log.ts) is about; the admin view filters by it. */
export const AUDIT_CATEGORIES = ['auth', 'token', 'role', 'project', 'settings', 'credential', 'task', 'answer', 'merge', 'plugin', 'catalog', 'system'] as const;
export type AuditCategory = typeof AUDIT_CATEGORIES[number];
/** Where a change came from: the app, the CLI, another API client, an agent (with its run token), a code host trigger, a schedule, or the service itself. */
export const AUDIT_SOURCES = ['ui', 'cli', 'api', 'agent', 'code-host', 'schedule', 'service'] as const;
export type AuditSource = typeof AUDIT_SOURCES[number];
/**
 * A workspace groups projects the way virtual desktops group windows (work, personal): the sidebar lists the projects
 * of the open workspace only. The default workspace holds every project that names no other and cannot be deleted.
 */
export interface ProjectWorkspace { id: string; name: string; createdAt: string; updatedAt: string; default?: true }
export interface Project {
  taskMergeMode?: TaskMergeMode | null;
  providerSettings?: ProviderSettings | undefined;
  id: string; name: string; description: string; repositoryPath: string;
  connection: ProjectConnection | null; createdAt: string; updatedAt: string;
  autoMerge?: boolean; defaultBranch?: string;
  /** Instructions prepended to the prompt of every task run in this project. */
  systemPrompt?: string;
  useWorktree?: boolean; mainBranch?: string;
  /** Most agents this project may run at once; absent means only the global limit applies. */
  maxConcurrent?: number;
  /** Overrides the global reviewSlot for this project's tasks; absent inherits it. */
  reviewSlot?: ReviewSlotMode;
  /** Labels tasks of this project can carry; task `tags` hold their names. */
  labels?: ProjectLabel[];
  /** Milestones tasks of this project can belong to; task `milestoneId` holds the id. */
  milestones?: ProjectMilestone[];
  /** The open milestone new tasks join unless they name another; null means the user chose none. */
  currentMilestoneId?: string | null;
  /** Numbers of linked code host milestones deleted here; the next sync deletes them on the host. */
  milestoneDeletions?: number[];
  runScripts?: RunScript[];
  /** How a task continues with another agent when its agent runs out of tokens; absent means 'fresh'. */
  agentHandoffMode?: AgentHandoffMode;
  /** New work items people with write access open on the connected code host become Ready without the trigger word. */
  autoStartWorkItems?: boolean;
  /** With autoStartWorkItems, only new work items with this label (any case) start; absent means every new one. */
  autoStartLabel?: string;
  /**
   * Only people whose code host account is linked to an AIWS user, and whose role in the project's team allows it, may
   * start work, send requests or answer agents from work items and comments (auth/permissions.ts `codeHostTrigger`).
   * Absent: anyone with write access to the repository may, as before.
   */
  linkedUsersOnly?: boolean;
  /** The built-in general workspace: a plain folder of the control service, not tied to a repository or Git. */
  general?: true;
  /** The team that owns the project on a multi-user service (auth/directory.ts); absent means the default team. */
  teamId?: string;
  /** The workspace the sidebar lists the project in (service/workspaces.ts); absent means the default workspace. */
  workspaceId?: string;
  /** The project's worker image and resources (execution-backends/worker.ts); a field it leaves out comes from the global settings. */
  worker?: ProjectWorkerSettings;
}
/**
 * How much of the machine a worker (a Docker container or a Kubernetes pod) may use. CPU and memory are Kubernetes
 * quantities; requests are what Kubernetes reserves, limits the most the worker may use. `timeoutMinutes` is the
 * longest one worker may run before it is stopped.
 */
export interface WorkerResources { cpuRequest: string; cpuLimit: string; memoryRequest: string; memoryLimit: string; pidsLimit: number; timeoutMinutes: number }
/** A project's worker overrides. */
export type ProjectWorkerSettings = Partial<WorkerResources> & { image?: string };
/** Starts automatically from a schedule; ready tasks with a future `scheduledAt` wait until then. */
export type ScheduleRecurrence =
  | { kind: 'once'; at: string }
  | { kind: 'interval'; every: number; unit: 'minutes' | 'hours' | 'days' | 'weeks' }
  /** Every day, or only the listed weekdays (0 = Sunday … 6 = Saturday), at each HH:MM time. */
  | { kind: 'daily'; times: string[]; weekdays: number[] }
  /** The listed days of the month (1 … 31, -1 = last day) at each HH:MM time. */
  | { kind: 'monthly'; times: string[]; days: number[] }
  /** Five-field cron expression: minute hour day-of-month month day-of-week. */
  | { kind: 'cron'; expression: string };
/** The task a schedule creates at each occurrence. */
export interface ScheduleTaskTemplate {
  title: string; description: string; agentId: string | null; provider?: Provider; model?: string; reasoningEffort?: string;
  command?: { executable: string; args: string[] };
  skillIds: string[]; tags: string[]; priority: number; terminalMode?: TerminalMode; preferNativeTerminal?: boolean;
  workflowId: string | null; autoMerge: boolean | null; baseBranch?: string;
}
export interface ScheduleOutcome { at: string; status: 'created' | 'skipped' | 'failed'; message: string; taskId?: string; occurrence?: string }
export interface TaskSchedule {
  id: string; projectId: string; name: string; description: string; enabled: boolean;
  recurrence: ScheduleRecurrence;
  /** IANA time zone the wall-clock times are read in. */
  timezone: string;
  /** No occurrence before this time; interval schedules count from it. */
  startAt: string; endAt: string | null; maxRuns: number | null;
  /** What happens when an occurrence arrives while the previous task of this schedule is still open. */
  overlap: 'skip' | 'allow';
  /** Occurrences missed while the service was closed or stopped: run once as soon as possible, or skip them. */
  catchUp: 'once' | 'skip';
  task: ScheduleTaskTemplate;
  nextRunAt: string | null; lastRunAt: string | null; lastTaskId: string | null; runCount: number;
  lastOutcome?: ScheduleOutcome;
  revision: number; createdAt: string; updatedAt: string;
}
/** 'transcript' copies the whole previous conversation into the new agent; 'fresh' starts a clean agent that inspects the Git changes. */
export type AgentHandoffMode = 'fresh' | 'transcript' | 'summary';
/** An agent of the task hit its provider's usage limit; AIWS waits until `resumeAt` (`resetsAt` + 1 minute) to continue or lets the user hand off earlier. */
export interface HandoffRequest { runId: string; provider: Provider; agentName: string; reason: string; detectedAt: string; resetsAt?: string; resumeAt?: string }
export interface Task {
  id: string; projectId: string; title: string; description: string; status: TaskStatus;
  archivedAt?: string;
  /** Set only after main verification and all task branch/worktree cleanup succeeds. */
  deliveryVerifiedAt?: string;
  /** Manual position in the project's ready queue; lower runs first. Cleared once the task leaves ready. */
  queueOrder?: number;
  priority: number; provider: Provider; model?: string;
  baseBranch?: string; taskBranch?: string;
  command?: { executable: string; args: string[] };
  agentId?: string | null; skillIds?: string[]; providerOverride?: Provider; modelOverride?: string;
  /** Reasoning level chosen for the task; one of the effective provider's reasoning levels. */
  reasoningEffort?: string;
  /** Provider account the task runs as (see ProviderAccounts); absent runs with the default login. */
  account?: string;
  /** Project-relative paths dropped onto the task card; the agent receives them as context. */
  attachedFiles?: string[];
  terminalMode?: TerminalMode; tags?: string[];
  /** The project milestone the task belongs to. */
  milestoneId?: string;
  autoMerge?: boolean | null; workflowId?: string | null; workflowRequested?: boolean; requestedActions?: string[];
  workflowProgress?: { definition: WorkflowDefinition; stepIndex: number; status: 'running' | 'completed' | 'failed' };
  pullRequest?: { number: number; url?: string; headSha?: string; merged?: boolean; mergeRequested?: boolean; mergeStatus?: string };
  worktree?: { path: string; branch: string; mainBranch: string; repositoryPath: string; gitDirectory?: string; gitCommonDirectory?: string; mergedSha?: string; mergeError?: string; mergeRequested?: boolean; cleanedAt?: string; cleanupError?: string; cleanupWarning?: string;
    /** A plain branch this task integrates into main; it is deleted once the task's merge lands. */
    sourceBranch?: string };
  queueReason?: string;
  /** A cancelled task returned to ready: its next run starts over from the latest base branch, not from earlier sessions. */
  freshStart?: boolean;
  queuedContinuation?: { instruction: string; confirmationRequired: boolean; mergeRecovery?: boolean;
    /** When the continuation was queued; continuations take free slots first-in, first-out. */
    queuedAt?: string;
    /** It waits only for a free execution slot, so it holds the next one ahead of other ready tasks. */
    awaitingSlot?: boolean;
    allowHistoryFallback?: boolean;
    /** Reopens the session without a new turn. */
    openSession?: boolean };
  externalDependency?: boolean;
  preferNativeTerminal?: boolean;
  historyResume?: HistoryResume;
  handoffRequest?: HandoffRequest;
  /** Provider sessions that worked on this task, oldest first. */
  sessions?: TaskSession[];
  /** Created by continuing a provider session from its history; kept off the board. */
  sessionContinuation?: boolean;
  historyTransfer?: { sourceTaskId: string; transcript: string; warnings: string[] };
  conversationContext?: string;
  forkedFromTaskId?: string;
  externalHistory?: HistoryTaskSource;
  dependsOn: string[]; autoStart: boolean; currentRunId: string | null;
  /** A ready task does not start before this time; past times start at once (also after a restart). */
  scheduledAt?: string;
  /** A ready task waits until shortly before reset, or for the saved renewal when mode is reset. */
  usageTrigger?: { provider: DefaultProvider; window: string; windowMinutes: number; withinMinutes: number; mode?: 'reset'; resetsAt?: string };
  /** Data plugins keep on the task, one JSON object per plugin id (see control-server/plugins.ts). */
  pluginData?: Record<string, Record<string, unknown>>;
  /** The schedule that created this task, and the occurrence it was created for. */
  scheduleId?: string; scheduledFor?: string;
  /** Requests from code host comments waiting for the task's first run. */
  remoteInstructions?: string[];
  /** Who asked on the code host for the run the task waits for; the run takes it over when it starts (`Run.triggeredBy`). */
  triggeredBy?: RunTrigger;
  workItem?: WorkItemLink;
  createdAt: string; updatedAt: string;
}
export interface RunExecutionInfo { model?: string; reasoningEffort?: string; modelSource?: 'configured' | 'reported'; branch?: string; detached?: boolean; worktreePath?: string; cwd?: string }
/** Token counts of one provider run; cache tokens are counted separately where the provider reports them. */
export interface TokenCounts { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; totalTokens: number }
/** Tokens and cost recorded when a run ends. The cost is only what the provider's client reported (null when it reports none); it is never estimated. */
export interface RunUsage extends TokenCounts { costUsd: number | null; recordedAt: string }
/** Where a provider's credentials for a run come from: its team's own, the installation's defaults, or nowhere. */
export type CredentialSource = 'team' | 'installation' | 'none';
/** A code host account (`host` is the host's id, `account` the login) that asked for work, and the AIWS user it is linked to (absent when nobody linked it). */
export interface RunTrigger { host: string; hostName: string; account: string; userId?: string; name?: string }
export interface Run {
  executionInfo?: RunExecutionInfo;
  id: string; taskId: string; status: RunStatus; provider: Provider;
  startedAt: string; finishedAt: string | null; exitCode: number | null;
  workspacePath?: string;
  executionMode: ExecutionMode; sessionId?: string; pid?: number;
  pendingCommands: string[]; continuation: number;
  historyResume?: HistoryResume;
  executionSnapshot?: ExecutionSnapshot; skillsDirectory?: string;
  terminalMode?: TerminalMode; inputDirectory?: string; cols?: number; rows?: number;
  /** In-memory replay (persisted as terminal chunks in control.db, never in state broadcasts). */
  terminalOutput?: string;
  /** Characters ever written to this terminal; live chunks carry their offset in this stream. */
  terminalLength?: number;
  /** PTY size changes by stream offset, so a finished run's replay redraws each frame at the size it was drawn for. */
  terminalResizes?: { offset: number; cols: number; rows: number }[];
  activeMs?: number; lastResumedAt?: string; lastActivityAt?: string; stageIndex?: number; workflowId?: string;
  /** Final answer an agent left with `aiws control reply`; posted to the linked work item when the run ends. */
  reply?: string;
  /** Tokens and reported cost of this run, recorded when it finished. */
  usage?: RunUsage;
  /** Whose provider credentials the run's provider used at its latest turn: the project's team, and their source (auth/provider-credentials.ts). Never a value. */
  credentialSource?: { teamId: string; source: CredentialSource };
  /** The pull request this run's work was delivered through; `Task.pullRequest` only holds the latest one. */
  pullRequest?: { number: number; url?: string };
  /** The code host account (and the AIWS user it is linked to) whose work item or comment started this run. */
  triggeredBy?: RunTrigger;
  /** This run continues the task after another agent's run was handed off. */
  handoff?: { fromRunId: string; fromProvider: Provider; fromAgentName: string; mode: AgentHandoffMode; reason?: string; summaryModel?: string };
}
/** A run's PTY size: the size it was last resized to, or the size every terminal starts with. */
export const terminalSize = (run: Pick<Run, 'cols' | 'rows'>): { cols: number; rows: number } => ({ cols: run.cols ?? 100, rows: run.rows ?? 30 });
/** A native CLI dialog read from the terminal screen: what it asks, about which command, and its choices. */
export interface TerminalPrompt {
  title?: string; question: string; context: string[]; command?: string;
  options: Array<{ label: string; selected: boolean }>;
}
export interface Question {
  kind?: 'question' | 'approval'; source?: 'agent' | 'terminal';
  id: string; runId: string; taskId: string; text: string; answer: string | null;
  status: 'pending' | 'answered' | 'cancelled'; createdAt: string; answeredAt: string | null;
  prompt?: TerminalPrompt;
}
export interface ControlEvent {
  id: string; runId: string | null; taskId: string | null; type: string;
  message: string; data?: unknown; createdAt: string;
}
export interface ControlSettings {
  taskMergeMode?: TaskMergeMode;
  modelAutoMerge?: Partial<Record<DefaultProvider, Record<string, boolean>>> | undefined;
  systemEnabled: boolean;
  defaultProvider: DefaultProvider;
  maxConcurrent: number; executionMode: ExecutionMode; autoSyncSeconds: number;
  /** How automatic sync learns about changes on hosts with webhooks; absent means DEFAULT_CHANGE_DETECTION. */
  changeDetection?: ChangeDetectionMode;
  /** The worker image of every project that names none. */
  dockerImage: string;
  /** The worker resources of every project that does not set its own. */
  worker: WorkerResources;
  /** Images team administrators may choose for their projects besides dockerImage: exact references or prefixes ending in `*`. */
  workerImages: string[];
  /** Whether tasks waiting in review keep their execution slot; absent means DEFAULT_REVIEW_SLOT. Projects may override it. */
  reviewSlot?: ReviewSlotMode;
  providerArgs: ProviderArgs;
  /**
   * Providers added in work settings: built-in provider ids in registry order, then custom provider ids; always holds the
   * default provider. A built-in provider that is not added is not offered in task, agent, workflow and voice pickers, not
   * shown in token and quota usage and refused for new work; a custom provider that is not added is not offered.
   */
  addedProviders: string[];
  /** Model each built-in provider uses when a task names none. */
  defaultModels: Partial<Record<DefaultProvider, string>>;
  /** Models hidden from task and agent pickers, per built-in provider. */
  disabledModels: Partial<Record<DefaultProvider, string[]>>;
  /** Built-in providers launched in their no-approval auto mode (codex --yolo, claude --permission-mode auto, …). */
  autoModeProviders: DefaultProvider[];
  /** User-defined command presets, launched like the `command` provider (prompt on stdin). */
  customProviders: CustomProvider[];
  /** Word that addresses the agent in code host comments and new work items. */
  agentTrigger: string;
  /** Prompt added to every task run, ahead of the project system prompt. */
  systemPrompt: string;
  /** Provider whose speech-to-text dictation uses in every text field. */
  voiceProvider: DefaultProvider;
  /** Footer usage pills: quota rows pinned per provider (row keys) and providers hidden from the footer. */
  usageFooter?: UsageFooterSettings;
  /** Terminals draw with xterm's WebGL renderer (GPU) while shown; false keeps every terminal on the DOM renderer. */
  terminalGpu: boolean;
  /** Days after which a finished task run keeps only the end of its terminal replay (RETAINED_REPLAY_LIMIT in store.ts); 0 keeps replays whole. */
  replayRetentionDays: number;
  /** Days the audit log keeps a record (audit-log.ts); 0 keeps every record. */
  auditRetentionDays: number;
  /**
   * Opt-in repository claims between controllers (service/code-host-claims.ts): a controller works only on repositories
   * it claims on the code host. Absent or false: no claim is read or written. AIWS_CONTROLLER_CLAIMS sets it at every start.
   */
  controllerClaims?: boolean;
  /** Opt-in discovery (service/onboarding.ts): repositories of this code host with a `.aiws.yml` or the topic become projects; absent turns it off. */
  repositoryDiscovery?: RepositoryDiscoverySettings;
}
/** Footer usage choices per usage card: a provider, or one of its accounts as `<provider>@<account id>`. */
export interface UsageFooterSettings { pins: Partial<Record<UsageKey, string[]>>; hidden: UsageKey[] }
export interface CustomProvider { id: string; name: string; executable: string; args: string[] }
/** How far a connected project's intake and comment polling got. */
export interface CodeHostWatch { connectedAt: string; issuesSince: string; commentsSince: string; seenComments: number[] }
/**
 * A user terminal of a project: a login shell, an agent CLI's own interactive TUI (optionally as one of the provider's accounts),
 * one of the project's run scripts, or the provider CLI signing a new account in. An agent terminal may reopen an existing session (resumeSessionId) in that session's workspace.
 * Terminals are stored with the state, so a restarted service opens them again where the user left them.
 */
export interface ProjectTerminal extends Run { projectId: string; terminalKind: 'shell' | 'agent' | 'script' | 'login'; title: string; scriptId?: string; scriptArgs?: string; account?: string; resumeSessionId?: string }
/** The team that owns a project and the team's limit on concurrent runs (auth/directory.ts); only with sign-in. */
export interface ProjectTeam { id: string; name: string; maxConcurrent?: number }
export interface ControlState {
  resolvedProviderSettings?: Record<string, ControlSettings>;
  /** The owning team of each project, by project id; only with sign-in, where every project belongs to a team. */
  projectTeams?: Record<string, ProjectTeam>;
  /** This service's controller id, and the repository claim of each connected project as last read (service/code-host-claims.ts); computed, never persisted. */
  controllerId?: string;
  projectClaims?: Record<string, ProjectClaimStatus>;
  systemStatus?: 'running' | 'draining' | 'stopped';
  schemaVersion: 1; projects: Project[]; tasks: Task[]; runs: Run[];
  questions: Question[]; settings: ControlSettings;
  /**
   * The journals live in the database (store.ts `events`, `messages`), never in the service's state. A state view
   * (`GET /api/state`, the event stream's full state) carries their newest page, oldest first (`JOURNAL_PAGE`).
   */
  events?: ControlEvent[]; messages?: TaskMessage[];
  /** Open and exited project terminals; their replays are terminal chunks like a run's. */
  terminals: ProjectTerminal[];
  /** Work item numbers per project whose tasks were deleted here; sync never imports them again. */
  ignoredWorkItems?: Record<string, number[]>;
  codeHostWatch?: Record<string, CodeHostWatch>;
  agents: AgentDefinition[]; skills: SkillDefinition[];
  workflows: WorkflowDefinition[]; plannerMessages: PlannerMessage[];
  /** Scheduled and recurring task definitions of projects and the general workspace. */
  schedules: TaskSchedule[];
  /** The general workspace; kept apart from `projects` because it is no user project. */
  generalWorkspace?: Project;
  /** The workspaces projects are grouped in, the default one first (service/workspaces.ts). */
  workspaces?: ProjectWorkspace[];
  agentAvailability?: Record<string, { available: boolean; runId: string | null; status: string }>;
  /** Task counts per project (db/project-stats.ts), so that clients need not hold every task to count them. */
  projectStats?: Record<string, ProjectStats>;
  /** Projects with terminals, true while at least one is running. Restricted to terminal users. */
  projectTerminalStatus?: Record<string, boolean>;
  /** Models last read from each provider, refreshed on request from the settings page. */
  providerModels?: Partial<Record<DefaultProvider, ProviderModelCatalog>>;
  /** Registered AI providers as the interface lists them; computed, never persisted. */
  aiProviders?: AIProviderInfo[];
  /** Latest AI task-queue organization per project; in memory only, never persisted. */
  organizations?: Record<string, TaskOrganization>;
  /** Registered code hosts and whether their plugin is on; computed, never persisted. */
  codeHosts?: CodeHostInfo[];
  /** Registered execution backends, the valid execution modes; computed, never persisted. */
  executionBackends?: ExecutionBackendInfo[];
  /**
   * Only in the state of a signed-in person who may not do everything (auth/permissions.ts): their team role in each
   * project they see, and the lowest role each project action needs. The interface hides what they cannot do.
   */
  access?: { roles: Record<string, string>; actions: Record<string, string> };
}
/** Relative 1–5 tiers of a model family: higher speed answers sooner, higher quality takes on harder work, higher cost spends more. */
export interface ModelProfile { speed: number; quality: number; cost: number }
/** A model a provider offers; `profile` is present when the provider knows the model's family. */
/** One selectable model; `efforts` lists the reasoning levels it accepts when the provider reports them (absent: the provider's levels, empty: none). */
export interface ProviderModel { id: string; name?: string; profile?: ModelProfile; efforts?: string[] }
export interface ProviderModelCatalog { models: ProviderModel[]; refreshedAt: string; source: string }
export interface TaskOrganization {
  requestId: string; status: 'running' | 'completed' | 'failed' | 'cancelled'; provider: Provider;
  startedAt: string; finishedAt?: string; report?: string; error?: string;
}
export type ControlProject = Project;
export type ControlTask = Task;
/** An error the API answers with `statusCode`; `headers` go with the reply (such as `Retry-After` on a 429). */
export class ControlError extends Error {
  constructor(message: string, public statusCode = 400, public readonly headers: Readonly<Record<string, string>> = {}) { super(message); this.name = 'ControlError'; }
}

/**
 * One project's tasks counted: `open` as the sidebar counts them (not archived, not done or cancelled, not a session
 * continuation), `statuses` the board's tasks by status (not archived, not a session continuation), `archived` the archived
 * ones, the runs whose agent is running now, the open (not done or cancelled) and closed tasks of each milestone (archived
 * ones too, not session continuations), and the tasks that are not archived of each label (lower case).
 */
export interface ProjectStats { open: number; statuses: Record<string, number>; archived: number; latestUpdatedAt: string | null; runningAgents: number; milestones: Record<string, { open: number; closed: number }>; labels: Record<string, number> }

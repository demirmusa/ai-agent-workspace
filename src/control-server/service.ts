import { EventEmitter } from 'node:events';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { isPathInside } from '../shared/core/paths.js';
import { AgentGraph } from './agent-graph.js';
import { aiProviders } from './ai-providers/index.js';
import { executionBackends, type AgentPaths, type RunCredentials, type RunWorkerReport, type WorkersReport } from './execution-backends/index.js';
import type { ProviderUsage } from './ai-providers/usage.js';
import { Attachments } from './attachments.js';
import { AuditLog } from './audit-log.js';
import { ControlCatalog, SKILL_LIMITS } from './catalog.js';
import { ContextWindows } from './context-window.js';
import { CodeHosts, type CodeHostAuthorization, type CodeHostAuthStatus, type CodeHostProvider, type CodeHostRepository, type CodeHostWebhookRequest } from './code-hosts.js';
import { ErrorLog } from './error-log.js';
import { HistoryTaskImporter } from './history-import.js';
import { SessionHistory, type HistoryOptions } from './history.js';
import { LiveSessions, type LiveContext, type LiveSessionOptions } from './live-sessions.js';
import { ServiceMetrics, type MetricsReport } from './metrics.js';
import { openAbsolutePath, openProjectPath } from './project-files.js';
import { ProjectFileWatches } from './project-file-watch.js';
import { ProjectTerminals, type ProjectTerminal } from './project-terminals.js';
import { ProviderModels, type ProviderModelOptions } from './provider-models.js';
import { ptyHosts } from './pty-hosts.js';
import type { GitChanges, GitMergeResult, GitOverview } from './repository-git.js';
import { RunScriptMemory } from './run-script-memory.js';
import { RunTokens } from './run-tokens.js';
import { TaskDraftMemory } from './task-draft.js';
import { ScheduleCatalog } from './schedules.js';
import { readTextHead } from './source-files.js';
import { SkillDiscovery, parseSkillFrontmatter, type SkillDiscoveryOptions } from './skill-discovery.js';
import { ControlStore } from './store.js';
import { configuredAgentUrl, DEFAULT_CONTROL_URL } from '../shared/core/control-endpoint.js';
import { ControlError, type ContextWindowResult, type ControlSettings, type ControlState, type DefaultProvider, type Project, type ProjectTeam, type ProviderModelCatalog, type Question, type Run, type SkillDefinition, type Task, type TaskMessage, type TaskOrganization, type TaskSearchResult, type TaskSession, type TerminalPrompt } from './types.js';
import type { StateChange } from './state-changes.js';
import { jsonObject } from './validation.js';
import { warmPowerShellHost } from './windows-launch.js';
import { WorkflowCatalog } from './workflows.js';
import { AssistantRequests } from './service/assistant-requests.js';
import { StateBroadcaster } from './service/broadcaster.js';
import { accumulateTime, ExecutionCapacityError, GENERAL_WORKSPACE_ID, now, runEnded } from './service/common.js';
import { ConnectionWatch } from './service/connection-watch.js';
import { ControlContext } from './service/context.js';
import { Conversations } from './service/conversations.js';
import { TaskDelivery } from './service/delivery.js';
import { ExecutionResolver } from './service/execution.js';
import { CodeHostSync } from './service/code-host-sync.js';
import type { CodeHostPollingStatus } from './service/code-host-changes.js';
import type { CodeHostWebhookStatus, WebhookReceipt } from './service/code-host-webhooks.js';
import type { ProjectClaimStatus } from './service/code-host-claims.js';
import { Journal } from './service/journal.js';
import { SERVICE_SECRET_ENV } from './auth/provider-credentials.js';
import { Permissions } from './auth/permissions.js';
import { MilestoneManager } from './service/milestones.js';
import { ProjectManager } from './service/projects.js';
import { WorkspaceCatalog } from './service/workspaces.js';
import { RepositoryOnboarding } from './service/onboarding.js';
import { ProviderSessions } from './service/provider-sessions.js';
import { Questions } from './service/questions.js';
import { ReadyQueueDispatcher } from './service/ready-queue.js';
import { RepositoryOperations } from './service/repository.js';
import { RunCompletion } from './service/run-completion.js';
import { RunControls, RunSignals } from './service/run-controls.js';
import { RunLauncher } from './service/run-launcher.js';
import { RunOutput } from './service/run-output.js';
import { RESTART_CONTINUE_MESSAGE, RunPromptBuilder, type PluginPrompt } from './service/run-prompt.js';
import { RunReports } from './service/run-reports.js';
import { SettingsManager } from './service/settings.js';
import { liveRecords, projectTerminalStatuses, runView, stateView, taskViews, type RecordViews } from './service/state-view.js';
import type { Page, QuestionPageQuery, RunPageQuery, TaskPageQuery } from './db/record-pages.js';
import type { Dashboard, DashboardQuery } from './db/dashboard.js';
import { TaskFieldValidator } from './service/task-fields.js';
import { TaskManager } from './service/tasks.js';
import { DEFAULT_TRANSFER_LIMITS, RunTransfer, type TransferLimits } from './service/run-transfer.js';
import { serviceTiming } from './service/timing.js';
import { UsageTriggers } from './service/usage-triggers.js';
import { BUILT_IN_PLUGINS } from '../plugins/index.js';
import { worktreeFolders } from './worktrees.js';

export { GENERAL_WORKSPACE_ID, readyQueue } from './service/common.js';

/**
 * `projectsRoot` is the managed folder repositories cloned by URL go to; by default `projects` in the data directory.
 * `worktreesRoot` holds new task worktrees; by default `wt` in the data directory (see WorktreeFolders).
 * `transfer` limits the workspace transfers of remote workers (service/run-transfer.ts).
 */
/** `teams`: the server will set `teamCredentials` (sign-in is on); until it does, provider turns are refused instead of getting the installation's credentials. */
export interface ControlServiceOptions { dataDir?: string; projectsRoot?: string; worktreesRoot?: string; transfer?: Partial<TransferLimits>; maxConcurrent?: number; token?: string; controlUrl?: string; history?: HistoryOptions; liveSessions?: LiveSessionOptions; skills?: SkillDiscoveryOptions; providerModels?: ProviderModelOptions; teams?: boolean }

/**
 * The control service: the public API of AI Agent Workspace over its state. Each domain
 * lives in a collaborator under `service/`; this class wires them together and keeps
 * the API that the server, CLI and plugins use.
 */
export class ControlService extends EventEmitter {
  readonly projectTerminals: ProjectTerminals;
  /** Project folders shown in an open files panel; their changes are emitted as `files` events. */
  readonly fileWatches = new ProjectFileWatches((change) => this.emit('files', change));
  readonly store: ControlStore;
  readonly runScriptMemory: RunScriptMemory;
  readonly taskDraft: TaskDraftMemory;
  readonly attachments: Attachments;
  readonly catalog: ControlCatalog;
  readonly workflows: WorkflowCatalog;
  readonly schedules: ScheduleCatalog;
  readonly history: SessionHistory;
  readonly agentGraph: AgentGraph;
  readonly contextWindows = new ContextWindows();
  readonly liveSessions: LiveSessions;
  readonly historyImporter: HistoryTaskImporter;
  readonly skillDiscovery: SkillDiscovery;
  /** Bulk repository onboarding and opt-in discovery (service/onboarding.ts). */
  readonly onboarding: RepositoryOnboarding;
  readonly providerModels: ProviderModels;
  /** Rolling measurements of this service (`GET /api/system/metrics`). */
  readonly metrics = new ServiceMetrics();
  /** Tokens of workers outside the service's account; each reaches only its own run. */
  readonly runTokens = new RunTokens();
  /** Who did what, when and from where (audit-log.ts); kept apart from the state and the journal. */
  readonly auditLog: AuditLog;
  /** The team that owns a project, for the audit log's team filter; the server sets the directory's rule when sign-in is on. */
  teamOf: (project: Project) => string | undefined = (project) => project.teamId;
  /**
   * The team that owns a project and its limit on concurrent runs, for the run launcher and the state; the server sets
   * the directory's rule when sign-in is on. Without sign-in there are no teams and no team limit.
   */
  projectTeam: (project: Project) => ProjectTeam | undefined = () => undefined;
  /** Moves run workspaces to workers that share no disk with the service, and their results back. */
  readonly runTransfer: RunTransfer;
  /** Server plugins add task context to agent prompts through this hook (PluginManager.promptContributions). */
  pluginPrompt: PluginPrompt | undefined;
  /** Whether a plugin is turned on (PluginManager.isEnabled). Until the server sets it every plugin counts as off, so nothing a plugin gates runs before its state is known. */
  pluginEnabled: ((id: string) => boolean) | undefined;
  /**
   * Provider credentials of the team that owns a project, and every team's values for redaction
   * (auth/provider-credentials.ts); set by the server with sign-in. Without it every run gets the installation's.
   */
  teamCredentials: { forProject(project: Project): RunCredentials; secrets(): string[] } | undefined;
  /**
   * Who a code host trigger acts as and whether it may (auth/permissions.ts `codeHostTrigger`). The server sets the
   * service's Permissions; until then no account is linked, so a project that lets only linked users trigger refuses all.
   */
  codeHostTrigger: Permissions['codeHostTrigger'];
  private readonly teams: boolean;
  /** Code hosts plugins registered (code-hosts.ts); built-in plugins register theirs when the service starts. */
  readonly codeHosts = new CodeHosts((id) => this.pluginEnabled?.(id) ?? false);

  private readonly ctx: ControlContext;
  private readonly broadcaster: StateBroadcaster;
  private readonly settings: SettingsManager;
  private readonly projects: ProjectManager;
  /** The workspaces projects are grouped in (service/workspaces.ts). */
  readonly workspaces: WorkspaceCatalog;
  private readonly milestones: MilestoneManager;
  private readonly tasks: TaskManager;
  private readonly execution: ExecutionResolver;
  private readonly signals = new RunSignals();
  private readonly output: RunOutput;
  private readonly promptBuilder: RunPromptBuilder;
  private readonly launcher: RunLauncher;
  private readonly completion: RunCompletion;
  private readonly controls: RunControls;
  private readonly reports: RunReports;
  private readonly questions: Questions;
  private readonly conversations: Conversations;
  private readonly sessions: ProviderSessions;
  private readonly delivery: TaskDelivery;
  private readonly repository: RepositoryOperations;
  private readonly codeHostSync: CodeHostSync;
  private readonly assistant: AssistantRequests;
  private readonly usageTriggers: UsageTriggers;
  private readonly connectionWatch: ConnectionWatch;
  private readonly readyQueue: ReadyQueueDispatcher;
  private readonly timer: NodeJS.Timeout;
  /** Problems of the shared PTY host (it stopped unexpectedly, or runs without its job object) go to the error log. */
  private readonly ptyProblem = (message: string): void => new ErrorLog(this.store.directory).write({ source: 'server', message });
  private url: string;
  private token: string | undefined;

  static async open(options: ControlServiceOptions = {}): Promise<ControlService> { return new ControlService(options); }
  /** Whether `url` is the real listening address; terminals restored before that find the service through its lock. */
  private connected = false;
  constructor(options: ControlServiceOptions = {}) {
    super();
    this.store = new ControlStore(options.dataDir, this.metrics.recorder, { upgrade: (state) => { for (const plugin of BUILT_IN_PLUGINS) plugin.migrate?.(state); } });
    this.teams = options.teams === true;
    for (const plugin of BUILT_IN_PLUGINS) { const host = plugin.codeHost?.(); if (host) this.codeHosts.register(plugin.id, host); }
    this.runScriptMemory = new RunScriptMemory(this.store); this.taskDraft = new TaskDraftMemory(this.store);
    const store = this.store;
    // Agents reach the service at AIWS_CONTROL_AGENT_URL when it is set (a Docker worker cannot use the service's loopback address).
    const connection = (): { url: string; token: string | undefined } => ({ url: configuredAgentUrl() ?? this.url, token: this.token });
    this.projectTerminals = new ProjectTerminals((runId, offset, data) => this.broadcaster.terminal(runId, offset, data),
      (projectId) => this.emit('shells', { projectId, running: projectTerminalStatuses(store.state.terminals, projectId)[projectId] ?? null }), () => store.state.settings,
      { get terminals() { return store.state.terminals; }, appendTerminal: (run, data) => store.appendTerminal(run, data), terminalOutput: (run) => store.terminalOutput(run), scheduleSave: (change) => store.scheduleSave(change) }, () => this.connected ? connection() : undefined);
    this.url = options.controlUrl ?? DEFAULT_CONTROL_URL; this.token = options.token;
    const ctx = this.ctx = new ControlContext(this.store, new Journal(this.store, () => this.token, () => [...this.codeHosts.credentialEnv(), ...SERVICE_SECRET_ENV], () => [...this.codeHosts.secrets(), ...this.teamCredentials?.secrets() ?? []]), (change) => this.broadcaster.changed(change), worktreeFolders(this.store.directory, options.worktreesRoot));
    // A run with a process stays in memory until the process is gone (state-view.ts liveRecords).
    this.store.records.liveHandles = () => ctx.handles;
    const changed = (change: StateChange): void => ctx.changed(change);
    this.auditLog = new AuditLog(this.store, { redact: (value) => ctx.journal.redact(value), retentionDays: () => this.store.state.settings.auditRetentionDays, teamOf: (projectId) => { try { return this.teamOf(ctx.project(projectId)); } catch { return undefined; } } });
    this.broadcaster = new StateBroadcaster(this.store, (event, ...args) => this.emit(event, ...args), (includeJournal) => this.view(includeJournal), this.metrics.recorder, (ids) => this.changedRecords(ids));
    this.attachments = new Attachments(this.store.directory, (url) => this.codeHosts.imageHost(url)?.images, fetch, () => this.store.state.projects.map((project) => project.repositoryPath));
    this.history = new SessionHistory(options.history);
    this.agentGraph = new AgentGraph(this.history, (id, limit) => this.store.journal.runOutput(id, limit));
    this.liveSessions = new LiveSessions(this.history, options.liveSessions, () => this.liveContext(), this.metrics.recorder);
    this.historyImporter = new HistoryTaskImporter(this.history, this.store, changed, (project, provider, sessionId) => this.liveSessions.activity(project, provider, sessionId));
    this.catalog = new ControlCatalog(this.store, changed);
    this.skillDiscovery = new SkillDiscovery({ ...(options.history?.claudeHome ? { claudeHome: options.history.claudeHome } : {}), ...(options.history?.codexHome ? { codexHome: options.history.codexHome } : {}), ...options.skills });
    this.workflows = new WorkflowCatalog(this.store, changed);
    this.providerModels = new ProviderModels(options.providerModels);

    this.assistant = new AssistantRequests(ctx, { catalog: this.catalog, emit: (event, payload) => this.emit(event, payload), createTask: (input) => this.createTask(input), launchProviderArgs: (projectId) => this.execution.launchProviderArgs(projectId), credentials: (project) => this.credentials(project), connection, runTokens: this.runTokens });
    this.execution = new ExecutionResolver(ctx, this.catalog, this.assistant.planningAgents);
    this.settings = new SettingsManager(ctx, () => this.tasks.refreshInheritedProviders());
    this.delivery = new TaskDelivery(ctx, { codeHosts: this.codeHosts, audit: this.auditLog, autoMerge: (task) => this.execution.autoMerge(task), continuing: (taskId) => this.conversations.continuing(taskId), createTask: (input) => this.createTask(input) });
    this.reports = new RunReports(ctx, { usageSource: () => this.usageTriggers.source, clearPrompt: (runId) => this.output.clearPrompt(runId), typeIntoTerminal: (runId, message) => this.controls.typeIntoTerminal(runId, message),
      launch: (run) => this.launcher.launch(run), sendTaskMessage: (taskId, input, author) => this.sendTaskMessage(taskId, input, author), restartTask: (taskId) => this.restartTask(taskId) });
    this.questions = new Questions(ctx, { launch: (run) => this.launcher.launch(run), postComment: (project, task, body, runId) => this.codeHostSync.postComment(project, task, body, runId), usageLimitWaiting: (runId) => this.reports.waitingForReset(runId) });
    this.output = new RunOutput(ctx, { broadcaster: this.broadcaster, ask: (runId, input, prompt) => this.ask(runId, input, prompt), detectUsageLimit: (run, text) => this.reports.detectUsageLimit(run, text),
      recordSession: (run, sessionId, source) => this.reports.recordSession(run, sessionId, source), dialogClosed: (question) => this.questions.dialogClosed(question), resumeIfAnswered: (run) => this.questions.resumeIfAnswered(run) });
    this.completion = new RunCompletion(ctx, { history: this.history, signals: this.signals, autoMerge: (task) => this.execution.autoMerge(task), hasMergeTarget: (task) => this.delivery.hasMergeTarget(task), mergeIfDue: (task) => this.delivery.mergeIfDue(task), recheckRemote: (task) => this.delivery.recheckRemote(task),
      cancelQuestions: (runId) => this.questions.cancel(runId), runTokens: this.runTokens, takeUsage: (runId) => this.output.takeUsage(runId), reply: (runId, input) => this.reply(runId, input), postRunReply: (task, run, status, summary) => this.codeHostSync.postRunReply(task, run, status, summary) });
    this.promptBuilder = new RunPromptBuilder(ctx, () => this.pluginPrompt, (project) => this.codeHosts.ofProject(project));
    this.launcher = new RunLauncher(ctx, { history: this.history, attachments: this.attachments, execution: this.execution, prompt: this.promptBuilder, output: this.output, signals: this.signals,
      planningAgents: this.assistant.planningAgents, connection, runTokens: this.runTokens, credentials: (project) => this.credentials(project), draining: (taskId) => this.settings.draining(taskId), continuing: (taskId) => this.conversations.continuing(taskId),
      assertDeliveryIdle: (task) => this.delivery.assertDeliveryIdle(task), dependencySatisfied: (task) => this.delivery.dependencySatisfied(task), hasMergeTarget: (task) => this.delivery.hasMergeTarget(task), mergeIfDue: (task) => this.delivery.mergeIfDue(task), recheckRemote: (task) => this.delivery.recheckRemote(task), gitAuth: this.codeHosts.cachedGitAuth, remoteInstructionsEnabled: (task) => !!this.codeHostSync.workHost(this.store.state.projects.find((project) => project.id === task.projectId)),
      finish: (run, status, code, message) => this.completion.finish(run, status, code, message), recordSession: (run, sessionId, source) => this.reports.recordSession(run, sessionId, source),
      interrupted: (run, cause) => { accumulateTime(run); if (this.completion.interrupt(run, cause)) this.continueInterrupted(run.taskId); ctx.changed({ tasks: [run.taskId] }); },
      pendingQuestion: (runId) => this.questions.pending(runId), usageLimitWaiting: (runId) => this.reports.waitingForReset(runId), cancelQuestions: (runId, source) => this.questions.cancel(runId, source),
      team: (project) => this.projectTeam(project), claimRefusal: (project) => this.codeHostSync.claims.refusal(project) });
    this.controls = new RunControls(ctx, { signals: this.signals, broadcaster: this.broadcaster, questions: this.questions, launch: (run) => this.launcher.launch(run),
      finish: (run, status, code, message) => this.completion.finish(run, status, code, message), clearPrompt: (runId) => this.output.clearPrompt(runId),
      clearUsageWait: (runId) => this.reports.clearWait(runId) });
    this.conversations = new Conversations(ctx, { typeIntoSessionTerminal: (projectId, sessionIds, message) => this.projectTerminals.typeIntoSession(projectId, sessionIds, message), history: this.history, liveSessions: this.liveSessions, catalog: this.catalog, signals: this.signals, startTask: (taskId) => this.startTask(taskId), sendTaskMessage: (taskId, input, author) => this.sendTaskMessage(taskId, input, author), postMessage: (taskId, input) => this.postMessage(taskId, input),
      startRun: (taskId, restarting, mergeRecovery) => this.launcher.start(taskId, restarting, mergeRecovery), createTask: (input) => this.createTask(input), answer: (questionId, input) => this.answer(questionId, input), command: (runId, input) => this.command(runId, input),
      finish: (run, status, code, message) => this.completion.finish(run, status, code, message), isSettling: (runId) => this.completion.isSettling(runId), release: (run) => this.completion.release(run), assertDeliveryIdle: (task) => this.delivery.assertDeliveryIdle(task),
      capacityError: (task) => this.launcher.capacityError(task), gitAuth: this.codeHosts.cachedGitAuth });
    this.sessions = new ProviderSessions(ctx, { history: this.history, liveSessions: this.liveSessions, historyImporter: this.historyImporter, projectTerminals: this.projectTerminals, conversations: this.conversations, createTask: (input) => this.createTask(input),
      sendTaskMessage: (taskId, input) => this.sendTaskMessage(taskId, input), resumeTaskSession: (taskId, input) => this.resumeTaskSession(taskId, input) });
    this.milestones = new MilestoneManager(ctx);
    this.workspaces = new WorkspaceCatalog(ctx);
    const unlinked = new Permissions({ state: () => this.store.state, records: () => this.store.records, directory: undefined });
    this.codeHostTrigger = (project, host, account, action) => unlinked.codeHostTrigger(project, host, account, action);
    this.codeHostSync = new CodeHostSync(ctx, this.codeHosts, { attachments: this.attachments, audit: this.auditLog, trigger: (project, host, account, action) => this.codeHostTrigger(project, host, account, action), learnLabels: (projectId, tags) => this.projects.learnLabels(projectId, tags), applyMilestones: (project, before, result, host) => this.milestones.applySync(project, before, result, host), dependencySatisfied: (task) => this.delivery.dependencySatisfied(task), hasMergeTarget: (task) => this.delivery.hasMergeTarget(task),
      answer: (questionId, input) => this.answer(questionId, input), answerNativePrompt: (question, reply) => this.controls.answerNativePrompt(question, reply), postMessage: (taskId, input) => this.postMessage(taskId, input), sendTaskMessage: (taskId, input) => this.sendTaskMessage(taskId, input),
      updateProject: (projectId, input) => this.updateProject(projectId, input), importLabels: (projectId, input) => this.importLabels(projectId, input), exportLabels: (projectId) => this.exportLabels(projectId) });
    this.repository = new RepositoryOperations(ctx, this.codeHosts, this.delivery);
    this.runTransfer = new RunTransfer(ctx, { ...DEFAULT_TRANSFER_LIMITS, ...options.transfer });
    const fields = new TaskFieldValidator(ctx, this.catalog, this.workflows);
    const publish = (): void => this.broadcaster.flush();
    this.tasks = new TaskManager(ctx, { publish, fields, codeHosts: this.codeHosts, activeHost: (project) => this.codeHostSync.activeHost(project), learnLabels: (projectId, tags) => this.projects.learnLabels(projectId, tags), syncing: (projectId) => this.codeHostSync.syncing(projectId), releaseForDone: (task) => this.completion.releaseForDone(task), releaseForCancel: (task) => this.completion.releaseForCancel(task),
      assertDeliveryIdle: (task) => this.delivery.assertDeliveryIdle(task), hasMergeTarget: (task) => this.delivery.hasMergeTarget(task), usesPullRequests: (task) => this.delivery.usesPullRequests(task), recheckRemote: (task) => this.delivery.recheckRemote(task),
      requestMerge: (task) => this.ctx.background(this.delivery.autoMerge(task, true)), mergeLocalTask: (task) => this.delivery.mergeLocalTask(task),
      createTask: (input, extra) => this.createTask(input, extra), updateTask: (taskId, input) => this.updateTask(taskId, input), forget: (taskIds) => { this.delivery.forget(taskIds); this.launcher.forget(taskIds); } });
    this.schedules = new ScheduleCatalog(this.store, {
      template: (projectId, input, previous) => fields.scheduleTemplate(projectId, input, previous),
      createTask: (schedule, occurrence) => this.tasks.createScheduled(schedule, occurrence),
      projectExists: (projectId) => this.store.state.projects.some((project) => project.id === projectId) || projectId === GENERAL_WORKSPACE_ID,
      systemEnabled: () => this.store.state.settings.systemEnabled,
      event: (taskId, type, message, data) => ctx.event(null, taskId, type, message, data),
      occurred: (schedule, task) => this.auditLog.record({ category: 'task', type: 'task.scheduled', source: 'schedule', actor: { kind: 'service', name: `Schedule ${schedule.name}` }, message: `Schedule ${schedule.name} queued task ${task.title}.`, projectId: task.projectId, taskId: task.id, data: { scheduleId: schedule.id } }),
      changed,
    });
    const projectsRoot = resolve(options.projectsRoot ?? join(this.store.directory, 'projects'));
    this.projects = new ProjectManager(ctx, { codeHosts: this.codeHosts, openTerminals: (projectId) => this.projectTerminals.list(projectId).length, syncing: (projectId) => this.codeHostSync.syncing(projectId),
      deleteTasks: (projectId) => this.tasks.deleteProjectTasks(projectId), refreshInheritedProviders: (projectId) => this.tasks.refreshInheritedProviders(projectId),
      forget: (projectId) => { this.schedules.deleteProject(projectId); this.codeHostSync.forget(projectId); this.assistant.forget(projectId); }, connectionChanged: (before, after) => this.codeHostSync.claims.changed(before, after), projectsRoot: () => projectsRoot,
      workspace: (value) => this.workspaces.projectWorkspace(value) });
    this.onboarding = new RepositoryOnboarding(ctx, this.codeHosts, { audit: this.auditLog, clone: (input, fieldsOf) => this.projects.clone(input, fieldsOf), checkFields: (fields) => this.projects.checkFields(fields),
      repositories: (hostId) => this.codeHostSync.repositories(hostId), connect: (projectId, input) => this.codeHostSync.connectProject(projectId, input),
      // The team a project with this teamId belongs to (the default team without one): only the teamId is read.
      teamLimit: (teamId) => this.projectTeam({ teamId } as Project)?.maxConcurrent });
    this.usageTriggers = new UsageTriggers(ctx);
    this.connectionWatch = new ConnectionWatch(ctx, { screen: (runId) => this.output.screen(runId), isSettling: (runId) => this.completion.isSettling(runId), pendingQuestion: (runId) => this.questions.pending(runId),
      usageLimitWaiting: (runId) => this.reports.waitingForReset(runId), finish: (run, status, code, message) => this.completion.finish(run, status, code, message), typeIntoTerminal: (runId, message) => this.controls.typeIntoTerminal(runId, message) });
    this.readyQueue = new ReadyQueueDispatcher(ctx, { startTask: (taskId) => this.startTask(taskId), startQueuedTask: (taskId) => this.startQueuedTask(taskId), publish, continuing: (taskId) => this.conversations.continuing(taskId),
      usageWaiting: (task, current) => this.usageTriggers.waiting(task, current), retryAt: (taskId) => this.launcher.retryAt(taskId), runtimeError: (error) => this.emit('runtimeError', error) });

    const state = this.store.state;
    if (options.maxConcurrent !== undefined) state.settings.maxConcurrent = options.maxConcurrent;
    const mode = process.env.AIWS_CONTROL_EXECUTION_MODE;
    if (executionBackends.has(mode)) state.settings.executionMode = mode;
    if (process.env.AIWS_CONTROL_DOCKER_IMAGE) state.settings.dockerImage = process.env.AIWS_CONTROL_DOCKER_IMAGE;
    // An execution backend that keeps its agents working elsewhere attaches them again below; every other run lost its process with the service.
    const unfinished = this.store.records.runs({ unfinished: true }), reattaching = unfinished.filter((run) => executionBackends.get(run.executionMode)?.reattach);
    for (const run of reattaching) delete run.pid;
    // A run with a known provider session continues by itself below; one without is left for the user to restart.
    const interruptedTasks = unfinished.filter((run) => !reattaching.includes(run)).filter((run) => this.completion.interrupt(run, 'Service restarted.')).map((run) => run.taskId);
    // Only unfinished deliveries can need recovery. An archived task may still need its worktree cleaned up.
    for (const task of this.store.records.tasks({ statuses: ['done'], awaitingDelivery: true })) {
      if (!this.delivery.dependencySatisfied(task)) { task.status = 'completing'; if (task.worktree) task.worktree.mergeRequested = true; if (task.pullRequest) task.pullRequest.mergeRequested = true; }
    }
    this.projects.ensureGeneralWorkspace();
    this.workspaces.ensureDefault();
    this.store.save();
    const resuming = new Set(this.store.records.tasks({ statuses: ['ready'], withField: 'historyResume' }).map((task) => task.projectId));
    for (const project of state.projects) if (resuming.has(project.id)) void this.history.list(project).catch(() => {});
    ctx.background(this.delivery.warmRemotes());
    // The base branch fetch when a task starts is synchronous: it uses the code host credentials resolved here.
    ctx.background(this.codeHosts.warmGitAuth(state.projects.map((project) => project.repositoryPath)));
    for (const taskId of interruptedTasks) this.continueInterrupted(taskId);
    for (const run of reattaching) this.reattach(run);
    // Terminals of the previous service run come back where the user left them.
    void this.projectTerminals.restore((projectId) => { try { return ctx.project(projectId); } catch { return undefined; } }).catch((error: unknown) => this.emit('runtimeError', error));
    ptyHosts.on('problem', this.ptyProblem);
    warmPowerShellHost(); this.broadcaster.markPublished();
    this.timer = setInterval(() => { this.tick(); }, 1_000); this.timer.unref();
    // Compacts finished replays, applies their retention and returns free space while the service is idle.
    this.store.startMaintenance();
  }

  /** Attaches a run that was working when the service stopped to its agent again, or interrupts it like any other run when the agent is gone. */
  private reattach(run: Run): void {
    this.ctx.background(this.launcher.reattach(run).then((attached) => {
      if (attached || runEnded(run) || this.ctx.closing) return;
      if (this.completion.interrupt(run, 'Service restarted.')) this.continueInterrupted(run.taskId);
      this.ctx.changed({ runs: [run], tasks: [run.taskId] });
    }));
  }
  /** A task whose run was interrupted (by a restart or by the PTY host) carries on: the agent resumes its session and is told what happened. A session that cannot be resumed continues in a new conversation with the saved history. */
  private continueInterrupted(taskId: string): void {
    this.ctx.background(this.conversations.sendTaskMessage(taskId, { text: RESTART_CONTINUE_MESSAGE, continueSession: true, allowHistoryFallback: true }, 'system')
      .catch((error: unknown) => this.ctx.event(null, taskId, 'interrupted', `The interrupted session could not be resumed: ${error instanceof Error ? error.message : String(error)}`)));
  }

  static get terminalSubmitDelayMs(): number { return serviceTiming.terminalSubmitDelayMs; }
  static set terminalSubmitDelayMs(value: number) { serviceTiming.terminalSubmitDelayMs = value; }
  /** Quiet period after which a completed native TUI has finished its last turn. */
  static get completionQuietMs(): number { return serviceTiming.completionQuietMs; }
  static set completionQuietMs(value: number) { serviceTiming.completionQuietMs = value; }
  /** Quiet period after which a TUI showing a connection error has stopped its turn. */
  static get connectionQuietMs(): number { return serviceTiming.connectionQuietMs; }
  static set connectionQuietMs(value: number) { serviceTiming.connectionQuietMs = value; }
  static get connectionRecoveryAttempts(): number { return serviceTiming.connectionRecoveryAttempts; }
  static set connectionRecoveryAttempts(value: number) { serviceTiming.connectionRecoveryAttempts = value; }
  /** Failures further apart than this count as separate incidents. */
  static get connectionRecoveryWindowMs(): number { return serviceTiming.connectionRecoveryWindowMs; }
  static set connectionRecoveryWindowMs(value: number) { serviceTiming.connectionRecoveryWindowMs = value; }
  static get connectivityRetryMs(): number { return serviceTiming.connectivityRetryMs; }
  static set connectivityRetryMs(value: number) { serviceTiming.connectivityRetryMs = value; }
  static get connectivityProbe(): (provider: string) => Promise<boolean> { return serviceTiming.connectivityProbe; }
  static set connectivityProbe(value: (provider: string) => Promise<boolean>) { serviceTiming.connectivityProbe = value; }
  /** Extra wait after a quota reset timestamp before continuing the CLI (+1 minute by default). */
  static get usageLimitGraceMs(): number { return serviceTiming.usageLimitGraceMs; }
  static set usageLimitGraceMs(value: number) { serviceTiming.usageLimitGraceMs = value; }

  /** Supplies provider quota windows for usage-triggered tasks; set by the server. */
  get usageSource(): (() => Promise<ProviderUsage[]>) | undefined { return this.usageTriggers.source; }
  set usageSource(source: (() => Promise<ProviderUsage[]>) | undefined) { if (source) this.usageTriggers.source = source; else delete this.usageTriggers.source; }
  setConnection(url: string, token?: string): void { this.url = url; this.token = token; this.connected = true; }
  /** The provider credentials of a provider turn in the project: its team's, or undefined (the installation's) without teams. */
  private credentials(project: Project): RunCredentials | undefined {
    if (this.teamCredentials) return this.teamCredentials.forProject(project);
    // With teams, a turn never falls back to the installation's credentials only because they are not loaded yet.
    if (this.teams) throw new ControlError('The teams\' provider credentials are not loaded yet. Try again in a moment.', 503);
    return undefined;
  }
  /** Writes a record of the audit log (such as `auth.sign-in`); its category follows from the type (audit-log.ts). */
  audit(type: string, message: string, data?: Record<string, unknown>, person?: { userId: string; name: string }): void {
    const projectId = typeof data?.projectId === 'string' ? data.projectId : undefined, teamId = typeof data?.teamId === 'string' ? data.teamId : undefined;
    this.auditLog.record({ type, message, ...(person ? { actor: { kind: 'user', ...person } } : {}), ...(projectId ? { projectId } : {}), ...(teamId ? { teamId } : {}), ...(data ? { data } : {}) });
  }

  // State
  snapshot(): ControlState { return structuredClone(this.view(true, true)); }
  /** The state served to a newly connected client; read-only and shared with the live state. */
  /** A plugin was turned on or off: clients receive the new state (the code host switches are part of it). */
  /**
   * The plugins started: the code hosts are known to be on or off only now, so with repository claims on, projects of a
   * host that is on and that this controller has not seen itself own check their claim, also those connected before
   * repository claims existed (an upgrade). No client is connected yet, so nothing is broadcast.
   */
  pluginsStarted(): void { this.codeHostSync.claims.checkUnclaimed(); }
  /** A plugin changed (a code host registered, left, or was turned on or off): claims are checked as at start, and clients receive the new state. */
  pluginsChanged(): void { this.pluginsStarted(); this.broadcaster.changed({}); }
  /** The state clients receive: the live state (state-view.ts liveRecords), or with `all` every task, run and question. */
  publicState(includeJournal = true, all = false): ControlState { return this.view(includeJournal, all); }
  /** A page of tasks, runs or questions read from the database (db/record-pages.ts), as clients receive them. */
  taskPage(query: TaskPageQuery): Page<Task> { const page = this.store.pages().tasks(query), ids = page.items.map((task) => task.id), usage = this.store.records.runUsage(ids); return { ...page, items: taskViews(page.items, this.store.journal, usage) }; }
  runPage(query: RunPageQuery): Page<Run> { const page = this.store.pages().runs(query), current = Date.now(); return { ...page, items: page.items.map((run) => runView(run, current)) }; }
  questionPage(query: QuestionPageQuery): Page<Question> { return this.store.pages().questions(query); }
  dashboard(query: DashboardQuery): Dashboard {
    return this.store.pages().dashboard(query, [...aiProviders.list(), ...this.store.state.settings.customProviders]);
  }
  /** The provider sessions of a project's tasks with their task (db/record-pages.ts sessionTasks). */
  projectSessionTasks(projectId: string): Array<{ provider: string; sessionId: string; taskId: string }> { return this.store.pages().sessionTasks(this.project(projectId).id); }
  /** Every task and every run read from the database, as clients receive them (the plugin API's tasks() and runs()). */
  allTasks(): Task[] { return taskViews(this.store.pages().allTasks(), this.store.journal, this.store.records.runUsage()); }
  allRuns(): Run[] { const current = Date.now(); return this.store.pages().allRuns().map((run) => runView(run, current)); }
  /**
   * The views of changed records that are not part of the live state (a task that was just done, a run that ended), so
   * a broadcast can send them to clients that hold them; `ids` are the changed ids of each kind.
   */
  changedRecords(ids: { tasks: Iterable<string>; runs: Iterable<string>; questions: Iterable<string> }): RecordViews {
    const wanted = { tasks: new Set(ids.tasks), runs: new Set(ids.runs), questions: new Set(ids.questions) };
    if (!wanted.tasks.size && !wanted.runs.size && !wanted.questions.size) return {};
    const records = this.store.records, live = liveRecords(this.store.state, this.ctx.handles), current = Date.now();
    const outside = <T extends { id: string }>(read: (ids: string[]) => T[], liveItems: readonly T[], want: Set<string>): T[] => {
      if (!want.size) return [];
      for (const item of liveItems) want.delete(item.id);
      return want.size ? read([...want]) : [];
    };
    const tasks = outside((ids) => records.tasks({ ids }), live.tasks, wanted.tasks), usage = tasks.length ? records.runUsage(tasks.map((task) => task.id)) : undefined;
    return { tasks: taskViews(tasks, this.store.journal, usage), runs: outside((ids) => records.runs({ ids }), live.runs, wanted.runs).map((run) => runView(run, current)), questions: outside((ids) => records.questions({ ids }), live.questions, wanted.questions) };
  }
  /** Orders the copies of the state a client receives over separate connections (state reads and the event stream). */
  stateRevision(): number { return this.broadcaster.revision; }
  /** The service's rolling measurements with the PTYs running now: project terminals and task runs in a native terminal. */
  metricsReport(): MetricsReport {
    const runs = this.store.records.runs({ ids: [...this.ctx.handles.keys()] }).filter((run) => run.terminalMode === 'pty').length;
    return this.metrics.report({ terminals: this.projectTerminals.running(), runs });
  }
  project(projectId: string): Project { return this.ctx.project(projectId); }
  task(taskId: string): Task { return this.ctx.task(taskId); }
  run(runId: string): Run { return this.ctx.run(runId); }
  /** The workers (Jobs and pods) of the active execution mode, leftovers included; 409 when it has none to show. */
  workers(): Promise<WorkersReport> { return executionBackends.workloads(this.store.state.settings.executionMode); }
  /** The newest worker of a run, from the execution mode that runs it; 409 when that mode has no workers to show. */
  runWorker(runId: string): Promise<RunWorkerReport> { return executionBackends.runWorker(this.run(runId)); }
  /** A finished run may point at a task worktree that was cleaned up after merging; reads then fall back to the project folder. */
  runProject(run: Run): Project { return this.ctx.runProject(run); }
  /** The run's workspace and files as its agent sees them. */
  agentPaths(run: Run): AgentPaths { return this.ctx.agentPaths(run); }
  /** Changes the service settings; turning repository claims on checks the connected projects' claims in the background. */
  updateSettings(input: unknown): ControlSettings {
    const claimsBefore = this.codeHostSync.claims.on, settings = this.settings.update(input);
    if (!claimsBefore && this.codeHostSync.claims.on) this.codeHostSync.claims.checkUnclaimed();
    return settings;
  }

  // Projects
  createProject(input: unknown): Project { return this.projects.create(input); }
  /** Clones `clone.url` into the projects root and creates the project on it (ProjectManager.clone). */
  cloneProject(input: unknown): Promise<Project> { return this.projects.clone(input); }
  updateProject(projectId: string, input: unknown): Project { return this.projects.update(projectId, input); }
  setProjectTeam(projectId: string, teamId: string | undefined): Project { return this.projects.setTeam(projectId, teamId); }
  /** A team's name or limit changed (auth/directory.ts): clients receive the projects' teams again; the ready queue counts the new limit at its next tick. */
  teamsChanged(): void { this.ctx.changed({}); }
  deleteProject(projectId: string): void { this.projects.delete(projectId); }
  /** Stores the projects in the given order; projects missing from the list keep their relative order after it. */
  reorderProjects(input: unknown): Project[] { return this.projects.reorder(input); }
  repositoryBranches(input: unknown): ReturnType<ProjectManager['repositoryBranches']> { return this.projects.repositoryBranches(input); }
  setProjectLabels(projectId: string, input: unknown): Project { return this.projects.setLabels(projectId, input); }
  /** Adds the code host repository's labels to the project. */
  importLabels(projectId: string, input: unknown = {}): Promise<{ project: Project; added: string[]; updated: string[] }> { return this.projects.importLabels(projectId, input); }
  /** Creates and updates the project's labels in the code host repository. */
  exportLabels(projectId: string): Promise<{ created: string[]; updated: string[] }> { return this.projects.exportLabels(projectId); }
  createMilestone(projectId: string, input: unknown): Project { return this.milestones.create(projectId, input); }
  updateMilestone(projectId: string, milestoneId: string, input: unknown): Project { return this.milestones.update(projectId, milestoneId, input); }
  deleteMilestone(projectId: string, milestoneId: string): Project { return this.milestones.delete(projectId, milestoneId); }
  setCurrentMilestone(projectId: string, input: unknown): Project { return this.milestones.setCurrent(projectId, input); }
  assignMilestone(projectId: string, input: unknown): { moved: number } { return this.milestones.assign(projectId, input); }
  /** Task images go to the project's `.aiws` folder; uploads without a project use the control data directory. */
  async uploadAttachment(input: unknown): Promise<{ id: string; url: string; path: string }> {
    const projectId = (input as { projectId?: unknown } | null)?.projectId;
    if (projectId !== undefined && projectId !== null && typeof projectId !== 'string') throw new ControlError('projectId must be text.');
    return this.attachments.upload(input, projectId ? this.project(projectId).repositoryPath : undefined);
  }
  /** Reads the models a provider offers now and keeps them for model pickers until the next refresh. */
  async refreshProviderModels(provider: string): Promise<ProviderModelCatalog> {
    if (!aiProviders.has(provider)) throw new ControlError('Unknown provider.', 404);
    const catalog = await this.providerModels.list(provider as DefaultProvider);
    this.store.state.providerModels = { ...this.store.state.providerModels, [provider]: catalog };
    this.ctx.changed({}); return structuredClone(catalog);
  }
  /** Copies a discovered provider skill into the AIWS catalog with the regular import limits. */
  async importDiscoveredSkill(input: unknown): Promise<SkillDefinition> {
    const skill = await this.skillDiscovery.resolve(this.store.state.projects, jsonObject(input).id);
    const head = parseSkillFrontmatter(await readTextHead(join(skill.real, 'SKILL.md'), SKILL_LIMITS.fileBytes));
    return this.catalog.importSkill({ directory: skill.real, name: (head.name || skill.key).slice(0, 200), description: (head.description ?? '').slice(0, 20_000) });
  }

  // Tasks
  createTask(input: unknown, extra: Pick<Task, 'scheduleId' | 'scheduledFor'> = {}): Task { return this.tasks.create(input, extra); }
  updateTask(taskId: string, input: unknown): Task { return this.tasks.update(taskId, input); }
  saveTask(input: unknown, taskId?: string): Promise<Task> { return this.tasks.save(input, taskId); }
  deleteTask(taskId: string): void { this.tasks.delete(taskId); }
  /** Deletes the task together with its work item on the code host. */
  deleteTaskWithIssue(taskId: string): Promise<void> { return this.tasks.deleteWithIssue(taskId); }
  searchTasks(input: { projectId: string; q: string; excludeTaskId?: string; limit?: number; cursor?: string }): Promise<TaskSearchResult> { return this.tasks.search(input); }
  setTasksArchived(input: unknown): Task[] { return this.tasks.setArchived(input); }
  /** Reorders a project's ready queue; the given tasks take the queue slots they already occupy, in the given order. */
  reorderReadyTasks(input: unknown): Task[] { return this.tasks.reorderReady(input); }

  // Runs
  startTask(taskId: string): Run { return this.launcher.start(taskId); }
  /** Board start requests wait in Ready when global or project capacity is full. */
  async startTaskOrQueue(taskId: string, input: unknown = {}): Promise<Run | { queued: true; task: Task }> {
    try { return await this.startQueuedTask(taskId, input); }
    catch (error) {
      if (!(error instanceof ExecutionCapacityError)) throw error;
      this.updateTask(taskId, { status: 'ready' });
      const task = this.task(taskId); task.queueReason = error.message; this.ctx.changed({ tasks: [task] });
      return { queued: true, task: structuredClone(task) };
    }
  }
  startQueuedTask(taskId: string, input: unknown = {}): Promise<Run> { return this.conversations.startQueuedTask(taskId, input); }
  restartTask(taskId: string): Run { return this.launcher.restart(taskId); }
  pause(runId: string): Promise<Run> { return this.controls.pause(runId); }
  resume(runId: string): Promise<Run> { return this.controls.resume(runId); }
  stop(runId: string): Promise<Run> { return this.controls.stop(runId); }
  command(runId: string, input: unknown): Run { return this.controls.command(runId, input); }
  /** Cuts the running provider turn so queued instructions continue the session right away. */
  deliverNow(runId: string): Run { return this.controls.deliverNow(runId); }
  /** Esc in the console: stops what the AI is doing without closing the run, which then waits for a message. */
  interrupt(runId: string): Run { return this.controls.interrupt(runId); }
  terminal(runId: string): ReturnType<RunControls['terminal']> { return this.controls.terminal(runId); }
  input(runId: string, input: unknown): void { this.controls.input(runId, input); }
  resize(runId: string, input: unknown): void { this.controls.resize(runId, input); }
  clearTerminal(runId: string): void { this.run(runId); this.controls.clear(runId); }
  complete(runId: string, input: unknown): Run { return this.completion.complete(runId, input); }
  reply(runId: string, input: unknown): Run { return this.reports.reply(runId, input); }
  /** An agent records the provider session it works in, so follow-ups and merge recovery resume it. */
  reportSession(runId: string, input: unknown): TaskSession { return this.reports.reportSession(runId, input); }
  dismissHandoff(taskId: string): Task { return this.reports.dismissHandoff(taskId); }
  /** `prompt` is only set internally from a parsed native dialog, never from request bodies. */
  ask(runId: string, input: unknown, prompt?: TerminalPrompt): Question { return this.questions.ask(runId, input, prompt); }
  answer(questionId: string, input: unknown): Question { return this.questions.answer(questionId, input); }
  /** A run's context window, or one of its subagents', read from the provider's session transcript. */
  async runContext(runId: string, agentId?: string): Promise<ContextWindowResult> {
    const run = this.run(runId);
    if (!aiProviders.isHistoryProvider(run.provider)) return { agents: [], agentId: '', snapshot: null, warnings: [] };
    const source = await this.agentGraph.source(this.runProject(run), { run }, agentId);
    const snapshot = source.pointer ? await this.contextWindows.read(source.pointer.path, aiProviders.require(source.node.provider)).catch(() => null) : null;
    return { agents: source.result.agentTree.agents, agentId: source.node.id, snapshot, warnings: source.result.warnings };
  }
  /**
   * Opens a file referenced in a run's context window with the operating system's default program. A finished task's worktree may be
   * gone, so its paths also resolve against the repository. A path outside the project (user memory, an earlier run's input image)
   * opens only when the transcript itself records it in this context window.
   */
  async openRunContextFile(runId: string, input: unknown): Promise<{ ok: true }> {
    const run = this.run(runId), value = jsonObject(input), path = value.path ?? value.file, action = value.action ?? 'open';
    const roots = [...new Set([this.runProject(run).repositoryPath, this.project(this.task(run.taskId).projectId).repositoryPath, ...(run.inputDirectory ? [run.inputDirectory] : [])])];
    const absolute = typeof path === 'string' && isAbsolute(path);
    const inRoots = absolute && run.workspacePath && isPathInside(run.workspacePath, path) ? relative(run.workspacePath, path) : path;
    let lastError: unknown;
    for (const root of roots) {
      try { return await openProjectPath(root, { path: inRoots, action }); } catch (error) { lastError = error; }
    }
    if (absolute) {
      const { snapshot } = await this.runContext(runId, typeof value.agent === 'string' && value.agent ? value.agent : undefined);
      // A transcript can name any path. A network or device path (\\host\share, \\?\…) is never contacted or opened on its word.
      if (!/^[\\/]{2}/.test(path) && snapshot?.blocks.some((block) => block.path === path)) return openAbsolutePath(path, action);
    }
    throw lastError instanceof Error ? lastError : new ControlError('Selected project path is unavailable.', 404);
  }

  // Conversations and provider sessions
  postMessage(taskId: string, input: unknown): TaskMessage { return this.conversations.postMessage(taskId, input); }
  sendTaskMessage(taskId: string, input: unknown, author: 'user' | 'system' = 'user'): Promise<TaskMessage | null> { return this.conversations.sendTaskMessage(taskId, input, author); }
  resumeTaskSession(taskId: string, input: unknown = {}): Promise<{ task: Task; run?: Run }> { return this.conversations.resumeTaskSession(taskId, input); }
  forkTask(taskId: string, input: unknown): Promise<Task> { return this.conversations.forkTask(taskId, input); }
  transferTaskSession(taskId: string, input: unknown): Promise<{ task: Task; run?: Run; warnings: string[] }> { return this.conversations.transferTaskSession(taskId, input); }
  handoffTask(taskId: string, input: unknown): Promise<{ task: Task; run: Run }> { return this.conversations.handoffTask(taskId, input); }
  importSessions(projectId: string): ReturnType<HistoryTaskImporter['import']> { return this.historyImporter.import(this.project(projectId)); }
  importSession(projectId: string, sourceId: string): ReturnType<HistoryTaskImporter['importSession']> { return this.historyImporter.importSession(this.project(projectId), sourceId); }
  taskHistoryContext(taskId: string): { project: Project; sourceId: string } { return this.sessions.taskHistoryContext(taskId); }
  liveSessionsPage(external = true): ReturnType<ProviderSessions['liveSessionsPage']> { return this.sessions.liveSessionsPage(external); }
  resumeSession(projectId: string, sourceId: string, input: unknown): Promise<{ task: Task; run?: Run }> { return this.sessions.resumeSession(projectId, sourceId, input); }
  compactSession(projectId: string, sourceId: string, input: unknown): Promise<{ task: Task; run?: Run }> { return this.sessions.compactSession(projectId, sourceId, input); }
  /** Continues an agent terminal's conversation as a running task: the terminal closes and AIWS resumes the same provider session. */
  convertTerminalToTask(projectId: string, terminalId: string): Promise<{ task: Task; run?: Run }> { return this.sessions.convertTerminalToTask(projectId, terminalId); }
  terminalHistory(projectId: string, provider: string, cursor: string | null = null) { return this.sessions.terminalHistory(projectId, provider, { cursor }); }
  createTerminal(projectId: string, input: unknown) { return this.sessions.createTerminal(projectId, input); }
  openRunSessionTerminal(runId: string): Promise<ProjectTerminal> { return this.sessions.openRunSessionTerminal(runId); }

  // Planning assistant
  plan(projectId: string, input: unknown): Promise<{ reply: string; tasks: Task[] }> { return this.assistant.plan(projectId, input); }
  draft(projectId: string, input: unknown): ReturnType<AssistantRequests['draft']> { return this.assistant.draft(projectId, input); }
  /** Stops only the named draft request, so a late cancel never interrupts a newer planning turn. */
  cancelDraft(projectId: string, input: unknown): { cancelled: boolean } { return this.assistant.cancelDraft(projectId, input); }
  organize(projectId: string, input: unknown = {}): TaskOrganization { return this.assistant.organize(projectId, input); }
  cancelOrganize(projectId: string, input: unknown = {}): { cancelled: boolean } { return this.assistant.cancelOrganize(projectId, input); }

  // Code hosts
  detectRepository(input: unknown): Promise<unknown> { return this.codeHostSync.detectRepository(input); }
  connectProject(projectId: string, input: unknown): Promise<Project> { return this.codeHostSync.connectProject(projectId, input); }
  codeHostAuth(hostId: string): Promise<CodeHostAuthStatus> { return this.codeHostSync.authStatus(hostId); }
  /** Repositories a code host lists, for "clone from URL". */
  codeHostRepositories(hostId: string): Promise<CodeHostRepository[]> { return this.codeHostSync.repositories(hostId); }
  /** Starts the code host's sign-in on this computer. */
  authorizeCodeHost(hostId: string): Promise<CodeHostAuthorization> { return this.codeHostSync.authorize(hostId); }
  sync(projectId: string): Promise<Project> { return this.codeHostSync.sync(projectId); }
  /** How automatic sync watches the code hosts: the scopes polled, their last poll, waits and remaining request budget, the webhook endpoints, and this controller's id. */
  codeHostPolling(): CodeHostPollingStatus & { webhooks: CodeHostWebhookStatus[]; controller: string } { return { ...this.codeHostSync.changes.status(), webhooks: this.codeHostSync.webhooks.status(), controller: this.codeHostSync.claims.controller }; }
  /** Reads the claim of the project's repository again and claims it when no controller does; `takeOver` replaces another controller's claim. */
  claimRepository(projectId: string, input: unknown): Promise<ProjectClaimStatus> { return this.codeHostSync.claims.check(projectId, input); }
  /** The code host taking webhook deliveries at this id, or 404; checked before the delivery's body is read. */
  codeHostWebhookHost(hostId: string): CodeHostProvider { return this.codeHostSync.webhooks.host(hostId); }
  /** One webhook delivery: verified over its raw body, deduplicated, then handed to change detection. */
  receiveCodeHostWebhook(host: CodeHostProvider, request: CodeHostWebhookRequest): Promise<WebhookReceipt> { return this.codeHostSync.webhooks.receive(host, request); }
  /** Imports the repository's work items the project has no task for; works without a connection. */
  downloadWorkItems(projectId: string): Promise<{ imported: number; repository: string }> { return this.codeHostSync.downloadWorkItems(projectId); }

  // Git
  branches(projectId: string): ReturnType<RepositoryOperations['branches']> { return this.repository.branches(projectId); }
  gitOverview(projectId: string): Promise<GitOverview> { return this.repository.overview(projectId); }
  gitChanges(projectId: string, worktree?: string): Promise<GitChanges> { return this.repository.changes(projectId, worktree); }
  /** A task's changes against main; `changes` is null once its branch is gone. */
  taskChanges(taskId: string): Promise<{ changes: GitChanges | null }> { return this.repository.taskChanges(taskId); }
  /** One file of a changes list: its patch, or (with `open`) opened in the default program / revealed in the file manager. */
  changeFile(scope: { projectId: string; worktree?: string | undefined } | { taskId: string }, file: unknown, open?: unknown): Promise<{ path: string; diff: string; truncated: boolean } | { ok: true }> { return this.repository.changeFile(scope, file, open); }
  gitCommand(projectId: string, command: string, input: unknown): Promise<{ message: string }> { return this.repository.command(projectId, command, input); }
  /** Opens a managed task folder in the file manager. */
  openGitFolder(projectId: string, input: unknown): Promise<{ ok: true }> { return this.repository.openFolder(projectId, input); }
  /** Deletes managed task folders (one `path`, or every idle folder with `all`); branches are never touched and working tasks are skipped. */
  deleteGitFolders(projectId: string, input: unknown): Promise<{ removed: string[]; errors: Array<{ path: string; error: string }> }> { return this.repository.deleteFolders(projectId, input); }
  /** Deletes a worktree, a branch (with its worktree) or both, without merging. */
  deleteGitTarget(projectId: string, input: unknown): Promise<{ message: string; warnings: string[] }> { return this.repository.deleteWorktreeOrBranch(projectId, input); }
  /** "Merge into main and delete": task branches use the task merge with agent conflict recovery; other branches get a resolver task on conflict. */
  mergeRepositoryBranch(projectId: string, input: unknown): Promise<GitMergeResult> { return this.repository.mergeBranch(projectId, input); }

  async close(): Promise<void> {
    const ctx = this.ctx;
    ctx.closing = true; clearInterval(this.timer); this.broadcaster.close();
    this.fileWatches.close();
    await this.projectTerminals.close();
    ptyHosts.off('problem', this.ptyProblem);
    this.assistant.close(); this.completion.close(); this.liveSessions.close();
    for (const run of this.store.records.runs({ unfinished: true })) {
      // An agent that works on without the service is attached again when it starts.
      const handle = ctx.handles.get(run.id);
      if (handle?.detach && executionBackends.get(run.executionMode)?.reattach) { handle.detach(); ctx.handles.delete(run.id); continue; }
      this.completion.finish(run, 'interrupted', 130, 'Control service stopped. Start a new run to continue.');
    }
    await Promise.allSettled([...ctx.handles.values()].map((handle) => handle.stop()));
    // Let background Git work finish so no child process keeps the repositories busy.
    await ctx.settle(15_000);
    this.store.close(); this.metrics.close(); this.removeAllListeners();
  }
  private view(includeJournal = true, all = false): ControlState {
    return stateView(this.store.state, { handles: this.ctx.handles, planningAgents: this.assistant.planningAgents, organizations: this.assistant.organizations, draining: () => this.hasDrainingWork(), codeHosts: () => this.codeHosts.info(), projectTeam: (project) => this.projectTeam(project), claims: () => this.codeHostSync.claims.view(), journal: this.store.journal, projectStats: () => this.store.projectStats(),
      runUsage: (taskIds) => this.store.records.runUsage(taskIds), allRecords: () => { const pages = this.store.pages(); return { tasks: pages.allTasks(), runs: pages.allRuns() as Run[], questions: pages.allQuestions() }; } }, includeJournal, all);
  }
  /** What live session discovery knows of the service's own work: its unfinished runs with their tasks (live-sessions.ts). */
  private liveContext(): LiveContext {
    const { state, records } = this.store, runs = records.runs({ unfinished: true });
    return { projects: state.projects, terminals: state.terminals, runs, tasks: records.tasks({ ids: runs.map((run) => run.taskId) }) };
  }
  private hasDrainingWork(): boolean {
    // Delivery never advances an archived task, so one left 'completing' must not hold the drain open forever.
    return this.store.records.anyTask({ statuses: ['completing'], archived: false }) || this.assistant.busy() || this.ctx.handles.size > 0 || this.store.records.runs({ unfinished: true }).length > 0 || this.settings.workflowDraining();
  }
  private tick(): void {
    if (this.ctx.closing) return;
    const current = Date.now();
    this.schedules.tick(current);
    this.usageTriggers.tick(current);
    this.reports.tick(current);
    this.readyQueue.tick(current);
    this.connectionWatch.tick(current);
    this.delivery.tick();
    this.codeHostSync.tick(current);
    this.onboarding.tick(current);
  }
}

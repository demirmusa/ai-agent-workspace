import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { aiProviders } from '../ai-providers/index.js';
import type { Attachments } from '../attachments.js';
import { materializeRunSkills } from '../catalog.js';
import { gitQuery, type GitAuthLookup } from '../git.js';
import type { SessionHistory } from '../history.js';
import { providerExecutionInfo } from '../provider-args.js';
import { executionBackends, type RunCredentials, type RuntimeCallbacks, type RuntimeOptions } from '../execution-backends/index.js';
import { resolveWorker } from '../execution-backends/worker.js';
import { DIRECT_PROMPT_LIMIT, launchRuntime } from '../runner.js';
import type { RunTokens } from '../run-tokens.js';
import { ControlError, DEFAULT_REVIEW_SLOT, type Project, type ProjectTeam, type Run, type Task, type TaskSession } from '../types.js';
import { nextWorkflowStep, selectWorkflow, snapshotWorkflow } from '../workflows.js';
import { isRepository, prepareTaskBranch } from '../workspace.js';
import { hasStaleMainInstall, linkWorktreeDependencies, refreshStaleMainInstalls, skippedDependencyReasons } from '../worktree-dependencies.js';
import { prepareTaskWorktree, worktreeNeedsRestore } from '../worktrees.js';
import { continuationOrder, ExecutionCapacityError, newId, now, restoreTask, runEnded } from './common.js';
import type { ControlContext } from './context.js';
import type { ExecutionResolver } from './execution.js';
import type { RunPromptBuilder } from './run-prompt.js';
import type { RunSignals } from './run-controls.js';
import type { RunOutput } from './run-output.js';

export interface RunLauncherDependencies {
  history: SessionHistory;
  attachments: Attachments;
  execution: ExecutionResolver;
  prompt: RunPromptBuilder;
  output: RunOutput;
  signals: RunSignals;
  /** Agent profiles held by a planning request. */
  planningAgents: ReadonlySet<string>;
  /** Where agents reach the control API. */
  connection(): { url: string; token: string | undefined };
  /** Issues the token of a worker outside the service's account; each process of a run gets its own. */
  runTokens: RunTokens;
  /** The provider credentials of a run of the project (auth/provider-credentials.ts); undefined without teams: the installation's. */
  credentials(project: Project): RunCredentials | undefined;
  /** The task was working when the system stopped, so its workflow may still advance. */
  draining(taskId: string): boolean;
  /** A session operation (continuation, handoff, transfer) of the task is in progress. */
  continuing(taskId: string): boolean;
  assertDeliveryIdle(task: Task): void;
  dependencySatisfied(task: Task): boolean;
  hasMergeTarget(task: Task): boolean;
  mergeIfDue(task: Task): void;
  recheckRemote(task: Task): void;
  /** The code host's credentials for fetching a task's base branch (CodeHosts.cachedGitAuth). */
  gitAuth: GitAuthLookup;
  /** False while the plugin of the task's code host is off: requests that arrived from there stay on the task and are not given to a run. */
  remoteInstructionsEnabled(task: Task): boolean;
  /** Why no run of the project starts here: another controller claims its repository (service/code-host-claims.ts). */
  claimRefusal(project: Project): string | undefined;
  finish(run: Run, status: Run['status'], code: number, message?: string): void;
  /** The run's process ended with the PTY host, not by itself: the run is interrupted and continues the way it does after a service restart. */
  interrupted(run: Run, cause: string): void;
  recordSession(run: Run, sessionId: string, source: TaskSession['source']): void;
  pendingQuestion(runId: string): boolean;
  usageLimitWaiting(runId: string): boolean;
  cancelQuestions(runId: string, source: 'terminal'): void;
  /** The team that owns the project, with its limit on concurrent runs; undefined without sign-in. */
  team(project: Project): ProjectTeam | undefined;
}

/** Starts task runs: capacity and workspace checks, the execution snapshot, the workspace, and the provider process. */
export class RunLauncher {
  /** Ready tasks whose workspace could not be prepared; the queue retries them with backoff. */
  private workspaceRetry = new Map<string, { at: number; count: number }>();
  constructor(private readonly ctx: ControlContext, private readonly deps: RunLauncherDependencies) {}

  /** When a ready task whose workspace failed may be tried again. */
  retryAt(taskId: string): number { return this.workspaceRetry.get(taskId)?.at ?? 0; }
  forget(taskIds: ReadonlySet<string>): void { for (const taskId of taskIds) this.workspaceRetry.delete(taskId); }
  restart(taskId: string): Run {
    const task = this.ctx.task(taskId);
    const previous = task.currentRunId ? this.ctx.run(task.currentRunId) : undefined;
    if (!previous || !['failed', 'interrupted', 'cancelled'].includes(previous.status)) throw new ControlError('Only failed, interrupted or cancelled executions can restart.', 409);
    if (this.ctx.handles.has(previous.id)) throw new ControlError('The previous process is still stopping. Retry shortly.', 409);
    const before = structuredClone(task);
    // Retry the failed workflow stage, keeping completed stages and their snapshot.
    if (task.workflowProgress?.status === 'failed') task.workflowProgress.status = 'running';
    try { return this.start(taskId, true); }
    catch (error) { restoreTask(task, before); throw error; }
  }
  start(taskId: string, restarting = false, mergeRecovery?: string): Run {
    const { ctx, deps } = this, state = ctx.state, task = ctx.task(taskId);
    if (task.archivedAt) throw new ControlError('Restore the archived task before starting it.', 409);
    if (task.queuedContinuation && !mergeRecovery && !deps.continuing(taskId)) throw new ControlError('Start the queued continuation to resume or confirm history fallback.', 409);
    const previous = task.freshStart ? undefined : ctx.records.latestRun(taskId);
    const workflowNext = task.workflowProgress?.status === 'running' && previous?.workflowId === task.workflowProgress.definition.id && previous.stageIndex !== task.workflowProgress.stepIndex;
    if (!state.settings.systemEnabled && !(workflowNext && deps.draining(taskId))) throw new ControlError('System is stopped. Enable the system to start new tasks.', 409);
    if (previous && aiProviders.isHistoryProvider(previous.provider) && runEnded(previous) && !workflowNext && !restarting && !deps.continuing(taskId)) throw new ControlError('Send a new instruction from Agent Console to continue the original provider session.', 409);
    if (task.externalHistory && !mergeRecovery && !deps.continuing(taskId)) throw new ControlError('This task follows an original provider session. Open Agent Console and send a new instruction to continue it.', 409);
    if (task.externalDependency) throw new ControlError('This record only tracks an external dependency on the code host and cannot run an agent.', 409);
    if (ctx.running(task)) throw new ControlError('Task already has an active run.', 409);
    if (task.dependsOn.some((dependency) => !deps.dependencySatisfied(ctx.task(dependency)))) throw new ControlError('Task dependencies are not done.', 409);
    const claimed = deps.claimRefusal(ctx.project(task.projectId));
    if (claimed) throw new ControlError(claimed, 409);
    const capacity = this.capacity(task);
    if (capacity.global) throw capacity.global;
    deps.assertDeliveryIdle(task);
    deps.recheckRemote(task);
    const project = ctx.project(task.projectId);
    const limited = capacity.team ?? capacity.project;
    if (limited) throw limited;
    const backend = executionBackends.require(state.settings.executionMode);
    if (worktreeNeedsRestore(task)) task.worktree = prepareTaskWorktree(project, task, ctx.worktrees, task.worktree.mainBranch, deps.gitAuth);
    if (task.historyResume && !mergeRecovery) {
      if (!backend.capabilities.host) throw new ControlError('Historical host sessions require native execution mode on the machine owning their provider history.', 409);
      if (!task.historyResume.recorded) deps.history.assertResume(ctx.taskWorkspace(task), task.historyResume.sourceId, task.historyResume.sessionId);
      if (task.terminalMode === 'stream' && !task.historyResume.initialMessage.trim()) throw new ControlError('Add a new message before resuming this session in stream mode, or use a native terminal.', 409);
    }
    // Scheduled tasks run unattended: a shared checkout left dirty by one occurrence would block every later one.
    const isolated = Boolean(task.worktree || (!project.general && !task.historyResume && !task.externalHistory && (project.useWorktree || (task.scheduleId && isRepository(project.repositoryPath)))));
    const workspacePath = task.worktree?.path ?? project.repositoryPath;
    // An earlier run of this same task that no longer has a process is a leftover record, not another agent.
    if (ctx.busyRuns().some((run) => (ctx.handles.has(run.id) || !runEnded(run) && (run.taskId !== task.id || run.id === task.currentRunId)) && (isolated && !task.worktree ? run.taskId === task.id : ctx.runWorkspace(run) === workspacePath))) throw new ControlError('Another agent is using this workspace. Use a separate Git worktree for parallel work.', 409);
    const fresh = !mergeRecovery && !task.historyResume && !task.historyTransfer && !task.conversationContext;
    if (fresh && (!task.workflowProgress || task.workflowProgress.status !== 'running')) {
      const definition = selectWorkflow(task, project, state.workflows);
      if (definition) task.workflowProgress = { definition: snapshotWorkflow(definition, task), stepIndex: -1, status: 'running' };
    }
    if (task.workflowProgress?.status === 'running') {
      const progress = task.workflowProgress;
      if (progress.stepIndex < 0) progress.stepIndex = nextWorkflowStep(progress.definition, -1, task) ?? 0;
      const step = progress.definition.steps[progress.stepIndex]!;
      task.agentId = step.agentId; delete task.providerOverride; delete task.modelOverride; delete task.reasoningEffort; delete task.command;
    }
    if (fresh && !task.agentId && !task.command && state.agents.some((agent) => agent.provider === (task.providerOverride ?? task.provider))) {
      const candidate = deps.execution.chooseAgent(task); if (!candidate) throw new ControlError('No suitable agent is currently available.', 409); task.agentId = candidate.id;
    }
    if (task.agentId && (deps.planningAgents.has(task.agentId) || ctx.busyRuns().some((run) => run.executionSnapshot?.agent?.id === task.agentId))) throw new ControlError('Assigned agent is currently busy.', 409);
    const executionSnapshot = mergeRecovery && previous?.executionSnapshot ? structuredClone(previous.executionSnapshot) : deps.execution.resolve(task);
    if (mergeRecovery) executionSnapshot.task = { title: task.title, description: `${mergeRecovery}\n\nOriginal task context:\n${task.description}` };
    task.provider = executionSnapshot.provider;
    if (executionSnapshot.model === undefined) delete task.model; else task.model = executionSnapshot.model;
    delete task.queueReason; delete task.handoffRequest; delete task.freshStart;
    const run: Run = { id: newId('run'), taskId, status: 'running', provider: executionSnapshot.provider, startedAt: now(), finishedAt: null,
      exitCode: null, executionMode: backend.id, pendingCommands: deps.remoteInstructionsEnabled(task) ? [...(task.remoteInstructions ?? [])] : [], continuation: 0, executionSnapshot, terminalMode: backend.capabilities.pty ? executionSnapshot.terminalMode ?? 'pty' : 'stream', terminalOutput: '', cols: 100, rows: 30, activeMs: 0, lastResumedAt: now(), lastActivityAt: now(),
      ...(task.workflowProgress?.status === 'running' ? { workflowId: task.workflowProgress.definition.id, stageIndex: task.workflowProgress.stepIndex } : {}) };
    if (task.historyResume && !mergeRecovery) {
      run.historyResume = structuredClone(task.historyResume); run.sessionId = task.historyResume.sessionId;
      // The resumed session belongs to the agent that opened it.
      if (!executionSnapshot.agent && previous?.executionSnapshot?.agent) executionSnapshot.agent = structuredClone(previous.executionSnapshot.agent);
    } else if (run.provider !== 'command' && aiProviders.get(run.provider)?.assignsSessionId && backend.capabilities.host) run.sessionId = randomUUID();
    if (isolated) task.worktree = this.prepareWorkspace(taskId, () => prepareTaskWorktree(project, task, ctx.worktrees, project.mainBranch ?? 'main', deps.gitAuth));
    run.workspacePath = task.worktree?.path ?? project.repositoryPath;
    if (!isolated && !task.worktree && !project.general && (!task.historyResume || task.taskBranch)) this.prepareWorkspace(taskId, () => prepareTaskBranch(project, task, deps.gitAuth));
    this.workspaceRetry.delete(taskId);
    run.executionInfo = { ...providerExecutionInfo(run.provider, ctx.providerSettings(task.projectId).providerArgs, executionSnapshot.model, executionSnapshot.reasoningEffort), cwd: ctx.agentPaths(run).workspace };
    // Non-Git projects can still run agents.
    const worktreePath = project.general ? '' : gitQuery(run.workspacePath, ['rev-parse', '--show-toplevel'], 3000);
    if (worktreePath) { const branch = gitQuery(run.workspacePath, ['rev-parse', '--abbrev-ref', 'HEAD'], 3000); Object.assign(run.executionInfo, { worktreePath, branch, detached: branch === 'HEAD' }); }
    const skillsDirectory = materializeRunSkills(ctx.store.directory, run.id, executionSnapshot);
    if (skillsDirectory) run.skillsDirectory = skillsDirectory;
    run.inputDirectory = join(ctx.store.directory, 'runs', run.id, 'input'); mkdirSync(run.inputDirectory, { recursive: true, mode: 0o755 });
    // The run a code host request waited for is that request's: the event names who asked.
    if (task.triggeredBy) { run.triggeredBy = task.triggeredBy; delete task.triggeredBy; }
    task.currentRunId = run.id; task.status = 'running'; delete task.deliveryVerifiedAt; delete task.queuedContinuation; if (deps.remoteInstructionsEnabled(task)) delete task.remoteInstructions; task.updatedAt = now(); ctx.records.addRun(run);
    if (run.sessionId) deps.recordSession(run, run.sessionId, run.historyResume ? 'provider' : 'assigned');
    const asked = run.triggeredBy && `${run.triggeredBy.name ? `${run.triggeredBy.name} (@${run.triggeredBy.account})` : `@${run.triggeredBy.account}`} on ${run.triggeredBy.hostName}`;
    ctx.event(run.id, taskId, 'started', `Starting ${run.provider} in ${run.executionMode} mode.${executionSnapshot.agent ? ` Agent: ${executionSnapshot.agent.name} revision ${executionSnapshot.agent.revision}.` : ''}${asked ? ` Requested by ${asked}.` : ''}`, run.triggeredBy ? { triggeredBy: run.triggeredBy } : undefined); ctx.changed({ tasks: [task] }); this.launch(run); return structuredClone(run);
  }
  /** Starts a provider turn of the run: links dependencies, prepares attached images and the account, writes the prompt and spawns the process. */
  launch(run: Run): void {
    const task = this.ctx.task(run.taskId);
    // Agents outside this machine (Docker) would receive host-built native modules, so only host runs reuse the main checkout's install.
    const worktree = task.worktree && run.workspacePath === task.worktree.path && executionBackends.capabilities(run.executionMode).host ? task.worktree : undefined;
    const linkDependencies = (): void => {
      if (!worktree) return;
      const linked = linkWorktreeDependencies(worktree.repositoryPath, worktree.path);
      if (linked.length) this.ctx.event(run.id, run.taskId, 'workspace', `Linked installed dependencies from the main checkout: ${linked.join(', ')}.`);
      const skipped = skippedDependencyReasons(worktree.repositoryPath, worktree.path);
      if (skipped.length) this.ctx.event(run.id, run.taskId, 'workspace', `Dependencies were not linked, the agent has to install them: ${skipped.join('; ')}.`);
    };
    const description = run.executionSnapshot?.task.description ?? task.description;
    const images = Boolean(run.inputDirectory && this.deps.attachments.imageSources(description).length), account = run.executionSnapshot?.account;
    const accounts = account && run.provider !== 'command' ? aiProviders.get(run.provider)?.accounts : undefined;
    const stale = worktree && hasStaleMainInstall(worktree.repositoryPath, worktree.path);
    if (!images && !accounts && !stale) { linkDependencies(); this.spawn(run); return; }
    const failed = (stage: string) => (error: unknown): never => { throw new Error(`${stage} failed: ${(error as Error).message}`); };
    const refreshed = stale ? (this.ctx.event(run.id, run.taskId, 'workspace', "The main checkout's install lags behind its lockfile; running npm install there so the task can share it."),
      refreshStaleMainInstalls(worktree.repositoryPath, worktree.path).then((lines) => { this.ctx.event(run.id, run.taskId, 'workspace', `${lines.join('; ')}.`); })) : Promise.resolve();
    void Promise.all([
      images ? this.deps.attachments.materialize(description, run.inputDirectory!, this.ctx.agentPaths(run)).catch(failed('Image preparation')) : undefined,
      accounts ? accounts.launchEnv(account!).catch(failed('Account preparation')) : undefined,
      refreshed,
    ]).then(([rewritten, accountEnv]) => {
      if (this.ctx.closing || !['running', 'waiting'].includes(run.status)) return;
      linkDependencies(); this.spawn(run, rewritten, accountEnv);
    }).catch((error) => { if (!this.ctx.closing && !runEnded(run)) this.deps.finish(run, 'failed', 1, (error as Error).message); });
  }
  /** Why the task cannot take an execution slot now: the global limit first, then its team's, then its project's. */
  capacityError(task: Task): ExecutionCapacityError | undefined { const { global, team, project } = this.capacity(task); return global ?? team ?? project; }
  /**
   * The one place that decides whether a task may take an execution slot: the global limit, the limit of the team that
   * owns its project and the project's own limit, counted over the same occupied tasks. A full team or project stops
   * only its own tasks; tasks of other teams and projects still start. Continuations waiting for a slot hold the next
   * free ones ahead of other ready tasks, in the order they were queued.
   */
  private capacity(task: Task): { global?: ExecutionCapacityError; team?: ExecutionCapacityError; project?: ExecutionCapacityError } {
    const { ctx } = this, occupied = this.occupiedTasks(task.id), projectCounts = new Map<string, number>(), teamCounts = new Map<string, number>();
    // Each project's team is looked up once per decision.
    const teams = new Map<string, ProjectTeam | undefined>();
    const teamOf = (projectId: string): ProjectTeam | undefined => {
      if (!teams.has(projectId)) teams.set(projectId, this.deps.team(ctx.project(projectId)));
      return teams.get(projectId);
    };
    const count = (projectId: string): void => {
      projectCounts.set(projectId, (projectCounts.get(projectId) ?? 0) + 1);
      const team = teamOf(projectId); if (team) teamCounts.set(team.id, (teamCounts.get(team.id) ?? 0) + 1);
    };
    const projectRoom = (projectId: string): boolean => { const limit = ctx.project(projectId).maxConcurrent; return limit === undefined || (projectCounts.get(projectId) ?? 0) < limit; };
    const teamRoom = (projectId: string): boolean => { const team = teamOf(projectId); return !team?.maxConcurrent || (teamCounts.get(team.id) ?? 0) < team.maxConcurrent; };
    for (const item of occupied) count(item.projectId);
    let total = occupied.length;
    const waiting = (item: Task): boolean => item.status === 'ready' && !item.archivedAt && Boolean(item.queuedContinuation?.awaitingSlot) && !item.queuedContinuation!.confirmationRequired;
    // A continuation whose project or team is full cannot use a free global slot, so it does not hold one.
    for (const item of ctx.records.tasks({ statuses: ['ready'], archived: false, withField: 'queuedContinuation' }).filter((item) => item.id !== task.id && waiting(item) && (!waiting(task) || continuationOrder(item, task) < 0)).sort(continuationOrder)) {
      if (!projectRoom(item.projectId) || !teamRoom(item.projectId)) continue;
      count(item.projectId); total++;
    }
    const team = teamOf(task.projectId);
    return { ...(total >= ctx.state.settings.maxConcurrent ? { global: new ExecutionCapacityError('All execution slots are occupied.', 409) } : {}),
      ...(team && !teamRoom(task.projectId) ? { team: new ExecutionCapacityError(`All execution slots of team ${team.name} are occupied (team limit ${team.maxConcurrent}).`, 409) } : {}),
      ...(!projectRoom(task.projectId) ? { project: new ExecutionCapacityError(`All execution slots of this project are occupied (project limit ${ctx.project(task.projectId).maxConcurrent}).`, 409) } : {}) };
  }
  /**
   * Active processes always count; archived delivery records no longer reserve capacity. A task waiting in review counts
   * only while it keeps its slot; once released, answering the review (a follow-up, a conflict recovery) waits for a free one.
   */
  private occupiedTasks(excludeTaskId: string): Task[] {
    const records = this.ctx.records, working = new Set(this.ctx.busyRuns().map((run) => run.taskId));
    const candidates = new Set([...records.tasks({ ids: [...working] }), ...records.tasks({ archived: false, statuses: ['completing', 'review'] }), ...records.tasks({ archived: false, withField: 'queuedContinuation' })]);
    return [...candidates].filter((task) => task.id !== excludeTaskId && (working.has(task.id)
      || (!task.archivedAt && (task.status === 'completing' || task.queuedContinuation?.mergeRecovery || (task.status === 'review' && this.deps.hasMergeTarget(task) && this.reviewKeepsSlot(task))))));
  }
  /** The project's reviewSlot, else the global one. */
  private reviewKeepsSlot(task: Task): boolean {
    return (this.ctx.project(task.projectId).reviewSlot ?? this.ctx.state.settings.reviewSlot ?? DEFAULT_REVIEW_SLOT) === 'keep';
  }
  private prepareWorkspace<T>(taskId: string, prepare: () => T): T {
    try { return prepare(); } catch (error) {
      const count = (this.workspaceRetry.get(taskId)?.count ?? 0) + 1;
      this.workspaceRetry.set(taskId, { at: Date.now() + Math.min(60_000, 5_000 * 2 ** (count - 1)), count });
      throw error;
    }
  }
  /**
   * After a service restart: attaches a run whose backend keeps agents working elsewhere again. False when the backend
   * cannot or the agent is gone; the caller then interrupts the run like the runs of every other backend.
   */
  async reattach(run: Run): Promise<boolean> {
    const { ctx, deps } = this, backend = executionBackends.get(run.executionMode);
    if (!backend?.reattach || ctx.closing) return false;
    const task = ctx.task(run.taskId), project = this.workspaceProject(run);
    const { options, token, controlToken } = this.options(run, project.id);
    const handle = await backend.reattach({ project, task, run, options }, this.callbacks(run, token, controlToken)).catch((error: unknown) => {
      ctx.event(run.id, run.taskId, 'reattach.failed', `The ${backend.id} agent could not be attached again: ${(error as Error).message}`); return undefined;
    });
    if (!handle || ctx.closing) { if (token && token !== controlToken) deps.runTokens.revoke(run.id, token); if (handle) void handle.stop().catch(() => {}); return false; }
    // Stopped while it was being found.
    if (runEnded(run)) { void handle.stop().catch(() => {}); return true; }
    ctx.handles.set(run.id, handle); if (handle.pid) run.pid = handle.pid;
    ctx.event(run.id, run.taskId, 'reattached', `Service restarted; the ${backend.id} agent is still working and was attached again.`); ctx.changed({ runs: [run] });
    return true;
  }
  /** The run's project, located at its workspace. */
  private workspaceProject(run: Run): Project {
    const base = this.ctx.project(this.ctx.task(run.taskId).projectId);
    return { ...base, repositoryPath: run.workspacePath ?? base.repositoryPath };
  }
  /** What a provider turn of the run gets: the project's worker, provider arguments, the control address, its own token and its team's provider credentials. */
  private options(run: Run, projectId: string, accountEnv?: Record<string, string>, credentials?: RunCredentials): { options: RuntimeOptions; token: string | undefined; controlToken: string | undefined } {
    const { ctx, deps } = this, { url, token: controlToken } = deps.connection();
    // The worker's finish step may still upload its result after the run ended, until its process exits.
    const token = deps.runTokens.forRun(run, controlToken, () => !runEnded(run), () => ctx.handles.has(run.id));
    const options: RuntimeOptions = { worker: resolveWorker(ctx.state.settings, ctx.project(projectId), run.provider), providerArgs: deps.execution.launchProviderArgs(projectId),
      controlUrl: url, ...(token ? { token } : {}), ...(accountEnv ? { accountEnv } : {}), ...(credentials ? { credentials } : {}), ...(aiProviders.isHistoryProvider(run.historyResume?.provider) ? { providerHome: deps.history.home(run.historyResume.provider) } : {}) };
    return { options, token, controlToken };
  }
  /** Output of a provider turn goes to the run's reader; its end decides what happens to the run. */
  private callbacks(run: Run, token: string | undefined, controlToken: string | undefined): RuntimeCallbacks {
    const { ctx, deps } = this, task = ctx.task(run.taskId);
    const reader = deps.output.reader(run, task);
    /** The provider process ended; `lost`: with the PTY host, not by itself. */
    const ended = (code: number, error: string | undefined, lost = false): void => {
      ctx.handles.delete(run.id); delete run.pid;
      if (token && token !== controlToken) deps.runTokens.revoke(run.id, token);
      deps.output.closed(run.id);
      if (ctx.closing) return;
      reader.end();
      deps.cancelQuestions(run.id, 'terminal');
      const { signals } = deps;
      if (signals.pausing.has(run.id) || signals.checkpoint.has(run.id)) { signals.checkpoint.add(run.id); ctx.changed({ tasks: [task] }); return; }
      const interrupted = signals.interrupting.delete(run.id);
      if (runEnded(run)) { ctx.changed({ tasks: [task] }); deps.mergeIfDue(task); return; }
      if (deps.usageLimitWaiting(run.id)) {
        run.status = 'waiting'; task.status = 'waiting'; task.updatedAt = now();
        ctx.event(run.id, task.id, 'waiting', `Waiting for ${run.provider} quota reset to continue automatically.`);
        ctx.changed({ tasks: [task] }); return;
      }
      if (reader.failure) { deps.finish(run, 'failed', code, reader.failure); return; }
      if (deps.pendingQuestion(run.id)) {
        run.status = 'waiting'; task.status = 'waiting'; ctx.event(run.id, task.id, 'waiting', 'Execution ended while awaiting an answer. Answer to continue.'); ctx.changed({ tasks: [task] }); return;
      }
      if (interrupted && !run.pendingCommands.length) { signals.idle.add(run.id); ctx.event(run.id, task.id, 'interrupted.turn', 'Stopped by user. Waiting for the next instruction.'); ctx.changed({ tasks: [task] }); return; }
      if (lost) { deps.interrupted(run, error!); return; }
      if (run.pendingCommands.length) { run.continuation++; ctx.event(run.id, task.id, 'continuation', 'Applying queued user instructions in a new provider turn.'); ctx.changed({ tasks: [task] }); this.launch(run); return; }
      deps.finish(run, code === 0 && !reader.failure ? 'completed' : 'failed', code, reader.failure ?? error);
    };
    return {
      output: (stream, value) => { if (!ctx.closing) reader.write(stream, value); },
      close: (code, error) => ended(code, error),
      lost: (message) => ended(1, message, true),
    };
  }
  private spawn(run: Run, description?: string, accountEnv?: Record<string, string>): void {
    const { ctx, deps } = this;
    if (ctx.closing) return;
    const task = ctx.task(run.taskId), project = this.workspaceProject(run);
    const prompt = deps.prompt.build(run, description); run.pendingCommands = []; run.status = 'running'; task.status = 'running'; delete task.deliveryVerifiedAt;
    if (run.inputDirectory) {
      if (!run.historyResume || prompt.length > DIRECT_PROMPT_LIMIT || !executionBackends.capabilities(run.executionMode).host) writeFileSync(join(run.inputDirectory, 'prompt.md'), prompt, { mode: 0o644 });
      writeFileSync(join(run.inputDirectory, 'agents.json'), JSON.stringify(run.executionSnapshot?.directory ?? [], null, 2), { mode: 0o644 });
    }
    try {
      const credentials = deps.credentials(project);
      // Usage reports count the run for the team whose credentials it used (never a value).
      const source = credentials?.teamId && credentials.sources[run.provider];
      if (source) run.credentialSource = { teamId: credentials.teamId!, source }; else delete run.credentialSource;
      const { options, token, controlToken } = this.options(run, project.id, accountEnv, credentials);
      const handle = launchRuntime(project, task, run, prompt, options, this.callbacks(run, token, controlToken));
      ctx.handles.set(run.id, handle); if (handle.pid) run.pid = handle.pid; ctx.changed({ tasks: [task] });
    } catch (error) { deps.finish(run, 'failed', 127, (error as Error).message); }
  }
}

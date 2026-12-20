import type { CodeHostInfo } from '../code-hosts.js';
import type { CodeHostClaimsView } from './code-host-claims.js';
import { aiProviders } from '../ai-providers/index.js';
import { effectiveProviderSettings } from '../provider-settings.js';
import { executionBackends, type RuntimeHandle } from '../execution-backends/index.js';
import type { StoreJournal } from '../store-journal.js';
import type { ControlState, Project, ProjectTeam, Question, Run, Task, TaskOrganization, TokenCounts } from '../types.js';
import { LIVE_TASK_STATUSES } from '../db/codecs/tasks.js';
import { activeMs, runEnded } from './common.js';

const aiProviderInfo = aiProviders.info();

export interface StateViewSources {
  handles: ReadonlyMap<string, RuntimeHandle>;
  planningAgents: ReadonlySet<string>;
  organizations: ReadonlyMap<string, TaskOrganization>;
  draining: () => boolean;
  /** Registered code hosts and whether their plugin is on; the interface hides a host's sync controls while it is off. */
  codeHosts: () => CodeHostInfo[];
  /** The team that owns a project and its limit; undefined without sign-in. */
  projectTeam: (project: Project) => ProjectTeam | undefined;
  /** This controller's id and the repository claims of the connected projects. */
  claims: () => CodeHostClaimsView;
  /** The journal's newest page and each task's summary (store-journal.ts). */
  journal: Pick<StoreJournal, 'newest' | 'summariesFor'>;
  /** Task counts per project (db/project-stats.ts). */
  projectStats: () => NonNullable<ControlState['projectStats']>;
  /** Totals including historical runs that are outside the working set. */
  runUsage: (taskIds?: readonly string[]) => ReadonlyMap<string, TaskRunUsage>;
  /** Every task, run and question, read from the database without bringing them into memory (`all`). */
  allRecords: () => Pick<ControlState, 'tasks' | 'runs' | 'questions'>;
}

/** Whether each agent profile can take work now, and the run or planning request that holds it. */
export function agentAvailability(state: ControlState, sources: Pick<StateViewSources, 'handles' | 'planningAgents'>): NonNullable<ControlState['agentAvailability']> {
  const busyAgents = new Map<string, Run>();
  for (const run of state.runs) { const agentId = run.executionSnapshot?.agent?.id; if (agentId && !busyAgents.has(agentId) && (!runEnded(run) || sources.handles.has(run.id))) busyAgents.set(agentId, run); }
  return Object.fromEntries(state.agents.map((agent) => {
    const run = busyAgents.get(agent.id), planning = sources.planningAgents.has(agent.id);
    return [agent.id, { available: agent.enabled && !run && !planning, runId: run?.id ?? null, status: !agent.enabled ? 'disabled' : run?.status ?? (planning ? 'planning' : 'available') }];
  }));
}

/** `projectTeams` of the view: each project's team, or nothing without sign-in. */
function projectTeams(projects: readonly Project[], team: StateViewSources['projectTeam']): Pick<ControlState, 'projectTeams'> {
  const entries = projects.flatMap((project) => { const value = team(project); return value ? [[project.id, value] as const] : []; });
  return entries.length ? { projectTeams: Object.fromEntries(entries) } : {};
}

/** Task statuses of active work: such a task, unless archived, is part of the live state. */
export const liveTask = (task: Pick<Task, 'status' | 'archivedAt'>): boolean => !task.archivedAt && LIVE_TASK_STATUSES.has(task.status);

/** A backlog task waiting for its start time (the schedules tab lists them): part of the live state like active work. */
const scheduledTask = (task: Pick<Task, 'status' | 'archivedAt' | 'scheduledAt'>): boolean => !task.archivedAt && task.status === 'backlog' && Boolean(task.scheduledAt);

/** What the latest run of a task is chosen by: a run's start, its task and whether an agent ran it. */
export type RunStart = Pick<Run, 'id' | 'taskId' | 'provider' | 'startedAt'>;
/** The latest run and the latest agent run of each of these tasks (the first of runs that started at the same time). */
export function latestRunIds(runs: Iterable<RunStart>, taskIds: ReadonlySet<string>): Set<string> {
  const latest = new Map<string, RunStart>(), latestAgent = new Map<string, RunStart>();
  for (const run of runs) {
    if (!run.taskId || !taskIds.has(run.taskId)) continue;
    const newer = (current: RunStart | undefined): boolean => !current || Date.parse(run.startedAt) > Date.parse(current.startedAt);
    if (newer(latest.get(run.taskId))) latest.set(run.taskId, run);
    if (run.provider !== 'command' && newer(latestAgent.get(run.taskId))) latestAgent.set(run.taskId, run);
  }
  return new Set([...latest.values(), ...latestAgent.values()].map((run) => run.id));
}

/**
 * The records of the live state: active tasks (LIVE_TASK_STATUSES, not archived), backlog tasks waiting for their start
 * time, the latest task of each schedule, runs that have not ended or still have a process, the latest run (and latest
 * agent run) of each of those tasks, pending questions, and the tasks and runs those questions and runs belong to.
 * Every other task, run and question is read a page at a time (GET /api/tasks, /api/runs, /api/questions). It is also
 * the working set: the store keeps these records in memory and reads every other one from the database when asked
 * (work-records.ts).
 */
export function liveRecords(state: Pick<ControlState, 'tasks' | 'runs' | 'questions'> & Partial<Pick<ControlState, 'schedules'>>, handles: ReadonlyMap<string, unknown>): Pick<ControlState, 'tasks' | 'runs' | 'questions'> {
  const questions = state.questions.filter((question) => question.status === 'pending');
  const taskIds = new Set(state.tasks.filter((task) => liveTask(task) || scheduledTask(task)).map((task) => task.id)), runIds = new Set<string>();
  for (const schedule of state.schedules ?? []) if (schedule.lastTaskId) taskIds.add(schedule.lastTaskId);
  for (const question of questions) { taskIds.add(question.taskId); runIds.add(question.runId); }
  for (const run of state.runs) if (!runEnded(run) || handles.has(run.id)) { runIds.add(run.id); if (run.taskId) taskIds.add(run.taskId); }
  for (const id of latestRunIds(state.runs, taskIds)) runIds.add(id);
  return { tasks: state.tasks.filter((task) => taskIds.has(task.id)), runs: state.runs.filter((run) => runIds.has(run.id)), questions };
}

/** A run as clients receive it: its active time counted to now, without the terminal replay (which streams separately). */
export function runView(run: Run, current = Date.now()): Run {
  const { terminalOutput: _output, ...rest } = run;
  return { ...rest, activeMs: activeMs(run, current) };
}
/**
 * The token use of a task's runs summed (`runUsage` of the task view): the state holds only some of a task's runs, so
 * clients read the total here. `runs` counts the runs that reported usage; the cost is null when none reported one.
 */
export interface TaskRunUsage extends TokenCounts { costUsd: number | null; costComplete: boolean; runs: number }
/** What a task's run usage is summed from. */
export type UsageRun = Pick<Run, 'taskId' | 'usage'>;
/** The summed run usage of every task that has a run with usage, from one pass over the runs. */
export function taskRunUsage(runs: Iterable<UsageRun>, totals: Map<string, TaskRunUsage>): ReadonlyMap<string, TaskRunUsage> {
  for (const run of runs) {
    if (!run.usage || !run.taskId) continue;
    let total = totals.get(run.taskId);
    if (!total) totals.set(run.taskId, total = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costUsd: null, costComplete: true, runs: 0 });
    for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens'] as const) total[key] += run.usage[key];
    if (run.usage.costUsd === null) total.costComplete = false; else total.costUsd = (total.costUsd ?? 0) + run.usage.costUsd;
    total.runs++;
  }
  for (const total of totals.values()) if (total.costUsd === null) total.costComplete = false;
  return totals;
}
/** A task as clients receive it: with its journal summary (`journal`: message count and newest events) and its summed run usage. */
export function taskViews(tasks: Task[], journal: StateViewSources['journal'], usage?: ReadonlyMap<string, TaskRunUsage>): Task[] {
  const summaries = journal.summariesFor(tasks.map((task) => task.id));
  return tasks.map((task) => {
    const summary = summaries.get(task.id), runUsage = usage?.get(task.id);
    return summary || runUsage ? { ...task, ...(summary ? { journal: summary } : {}), ...(runUsage ? { runUsage } : {}) } as Task : task;
  });
}
/** The views of tasks, runs and questions read outside the state view (pages, the changed records of a broadcast). */
export interface RecordViews { tasks?: Task[]; runs?: Run[]; questions?: Question[] }

/** Sparse terminal indicators for the sidebar and for a single project's shells event. */
export function projectTerminalStatuses(terminals: ControlState['terminals'] = [], projectId?: string): Record<string, boolean> {
  const statuses: Record<string, boolean> = Object.create(null);
  for (const run of terminals) {
    if (projectId !== undefined && projectId !== run.projectId) continue;
    statuses[run.projectId] ||= run.status === 'running';
    if (projectId !== undefined && statuses[projectId]) break;
  }
  return statuses;
}

/**
 * A JSON-ready view sharing objects with the live state: serialize it at once.
 * Terminal replays are never part of the state; they stream separately. Each task carries its journal summary
 * (`journal`); with `includeJournal`, the view carries the newest page of the journal (`events`, `messages`). Tasks,
 * runs and questions are the live ones (liveRecords), or with `all` every one of them.
 */
export function stateView(state: ControlState, sources: StateViewSources, includeJournal = true, all = false): ControlState {
  const current = Date.now(), records = all ? sources.allRecords() : liveRecords(state, sources.handles);
  const runs = records.runs.map((run) => runView(run, current));
  const tasks = taskViews(records.tasks, sources.journal, sources.runUsage(all ? undefined : records.tasks.map((task) => task.id)));
  // Project terminals are listed per project (GET /api/projects/:id/terminals), not as part of the state.
  const { terminals, ...rest } = state, claims = sources.claims();
  const projectTerminalStatus = projectTerminalStatuses(terminals);
  return { ...rest, projectTerminalStatus, ...(includeJournal ? sources.journal.newest() : {}), tasks, runs, questions: records.questions, agentAvailability: agentAvailability(state, sources), projectStats: sources.projectStats(),
    resolvedProviderSettings: Object.fromEntries([...state.projects, ...(state.generalWorkspace ? [state.generalWorkspace] : [])].filter((project) => project.providerSettings).map((project) => [project.id, effectiveProviderSettings(state.settings, project)])),
    ...projectTeams([...state.projects, ...(state.generalWorkspace ? [state.generalWorkspace] : [])], sources.projectTeam),
    controllerId: claims.controller, projectClaims: claims.projects, organizations: Object.fromEntries(sources.organizations), aiProviders: aiProviderInfo, executionBackends: executionBackends.info(), codeHosts: sources.codeHosts(),
    systemStatus: state.settings.systemEnabled ? 'running' : sources.draining() ? 'draining' : 'stopped' } as ControlState;
}

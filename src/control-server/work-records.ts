/**
 * The one owner of how the service finds, adds and removes tasks, runs and questions. Every lookup names what it wants
 * (a task's runs, a project's tasks, the unfinished runs, …) instead of scanning the state arrays, so each query can be
 * answered by the database (db/record-pages.ts) once only the working set is kept in memory. Records come back as the
 * instances the service edits in place; mark an edit with `changed()` as before.
 *
 * Today every record is still in `ControlState`, and the queries filter it in collection order.
 */
import type { ControlState, Question, Run, Task, TaskStatus } from './types.js';
import { runEnded } from './service/common.js';

/** Statuses of tasks that are not finished: their dependencies raise priorities (service/common.ts effectivePriorities). */
export const OPEN_TASK_STATUSES: readonly TaskStatus[] = ['backlog', 'ready', 'running', 'waiting', 'paused', 'review', 'completing', 'failed'];

export interface TaskQuery {
  projectId?: string | undefined;
  ids?: readonly string[] | undefined;
  statuses?: readonly TaskStatus[] | undefined;
  /** true: archived tasks only; false: tasks that are not archived; undefined: both. */
  archived?: boolean | undefined;
  /** Tasks linked to this work item number of their project's code host. */
  workItemNumber?: number | undefined;
  agentId?: string | undefined;
  skillId?: string | undefined;
  scheduleId?: string | undefined;
  milestoneId?: string | undefined;
  /** Tasks whose workflow is this one, or whose running workflow progress is. */
  workflowId?: string | undefined;
  /** Tasks that have this optional field set. */
  withField?: 'handoffRequest' | 'historyResume' | 'externalHistory' | 'usageTrigger' | 'worktree' | 'queuedContinuation' | 'queueOrder' | 'workItem' | undefined;
  /** Tasks blocked by any of these tasks. */
  dependsOnAny?: readonly string[] | undefined;
}
export interface RunQuery {
  ids?: readonly string[] | undefined;
  taskId?: string | undefined;
  taskIds?: readonly string[] | undefined;
  /** true: runs that have not ended (see runEnded); false: ended ones. */
  unfinished?: boolean | undefined;
  /** Runs that started at or after this time (ISO 8601). */
  startedSince?: string | undefined;
}
export interface QuestionQuery {
  ids?: readonly string[] | undefined;
  taskId?: string | undefined;
  runId?: string | undefined;
  status?: Question['status'] | undefined;
}

const matchesTask = (task: Task, query: TaskQuery): boolean =>
  (query.projectId === undefined || task.projectId === query.projectId)
  && (query.ids === undefined || query.ids.includes(task.id))
  && (query.statuses === undefined || query.statuses.includes(task.status))
  && (query.archived === undefined || Boolean(task.archivedAt) === query.archived)
  && (query.workItemNumber === undefined || task.workItem?.number === query.workItemNumber)
  && (query.agentId === undefined || task.agentId === query.agentId)
  && (query.skillId === undefined || Boolean(task.skillIds?.includes(query.skillId)))
  && (query.scheduleId === undefined || task.scheduleId === query.scheduleId)
  && (query.milestoneId === undefined || task.milestoneId === query.milestoneId)
  && (query.workflowId === undefined || task.workflowId === query.workflowId || (task.workflowProgress?.definition.id === query.workflowId && task.workflowProgress.status === 'running'))
  && (query.withField === undefined || task[query.withField] !== undefined)
  && (query.dependsOnAny === undefined || task.dependsOn.some((id) => query.dependsOnAny!.includes(id)));
const matchesRun = (run: Run, query: RunQuery): boolean =>
  (query.ids === undefined || query.ids.includes(run.id))
  && (query.taskId === undefined || run.taskId === query.taskId)
  && (query.taskIds === undefined || query.taskIds.includes(run.taskId))
  && (query.unfinished === undefined || !runEnded(run) === query.unfinished)
  && (query.startedSince === undefined || run.startedAt >= query.startedSince);
const matchesQuestion = (question: Question, query: QuestionQuery): boolean =>
  (query.ids === undefined || query.ids.includes(question.id))
  && (query.taskId === undefined || question.taskId === query.taskId)
  && (query.runId === undefined || question.runId === query.runId)
  && (query.status === undefined || question.status === query.status);

export class WorkRecords {
  constructor(private readonly state: () => ControlState) {}

  task(id: string): Task | undefined { return this.state().tasks.find((task) => task.id === id); }
  run(id: string): Run | undefined { return this.state().runs.find((run) => run.id === id); }
  question(id: string): Question | undefined { return this.state().questions.find((question) => question.id === id); }
  /** Tasks that match, in collection order. */
  tasks(query: TaskQuery = {}): Task[] { return this.state().tasks.filter((task) => matchesTask(task, query)); }
  /** Whether any task matches. */
  anyTask(query: TaskQuery, where: (task: Task) => boolean = () => true): boolean { return this.state().tasks.some((task) => matchesTask(task, query) && where(task)); }
  runs(query: RunQuery = {}): Run[] { return this.state().runs.filter((run) => matchesRun(run, query)); }
  questions(query: QuestionQuery = {}): Question[] { return this.state().questions.filter((question) => matchesQuestion(question, query)); }
  /** The tasks whose dependencies raise priorities in the ready queue (service/common.ts readyQueue). */
  priorityTasks(): Task[] { return this.tasks({ archived: false, statuses: OPEN_TASK_STATUSES }); }
  /** A task's newest run in collection order. */
  latestRun(taskId: string): Run | undefined { return this.runs({ taskId }).at(-1); }
  /** The provider session ids of every run, lower case. */
  runSessionIds(): Set<string> { const ids = new Set<string>(); for (const run of this.state().runs) if (run.sessionId) ids.add(run.sessionId.toLowerCase()); return ids; }
  /** Whether the task is still stored: work that waited may find it deleted meanwhile. */
  has(task: Task): boolean { return this.state().tasks.includes(task); }

  addTasks(...tasks: Task[]): void { this.state().tasks.push(...tasks); }
  addRun(run: Run): void { this.state().runs.push(run); }
  addQuestion(question: Question): void { this.state().questions.push(question); }
  /** Removes tasks with their runs and questions; returns the runs removed. */
  removeTasks(ids: ReadonlySet<string>): Run[] {
    const state = this.state(), removed = state.runs.filter((run) => ids.has(run.taskId));
    state.tasks = state.tasks.filter((task) => !ids.has(task.id));
    state.runs = state.runs.filter((run) => !ids.has(run.taskId));
    state.questions = state.questions.filter((question) => !ids.has(question.taskId));
    return removed;
  }
}

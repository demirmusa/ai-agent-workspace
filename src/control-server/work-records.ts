/**
 * The one owner of how the service finds, adds and removes tasks, runs and questions. Every lookup names what it wants
 * (a task's runs, a project's tasks, the unfinished runs, …) instead of scanning the state arrays, so each query can be
 * answered by the database (db/record-pages.ts) once only the working set is kept in memory. Records come back as the
 * instances the service edits in place; mark an edit with `changed()` as before.
 *
 * The database answers the queries (db/work-queries.ts); the ids it returns resolve to the in-memory instances. What the
 * tables do not hold yet is matched in memory instead: the records marked since the last save (a mark of everything
 * commits the pending save first: flush-before-read), the records the service took this turn (the identity map: every
 * record a lookup returned or that was added), which may carry an edit not marked yet, and the records the tables
 * refused. Outside the change check a record looked up by id is also marked, so an edit nobody marked is still saved. While the
 * database cannot be read or a save waits for its retry, the queries filter the state as before. Under the change check
 * (Vitest, `AIWS_DEBUG_STATE_DIFF=1`) every answer is compared with the in-memory filter, and a record that differs is
 * reported as a missed mark.
 *
 * Today every record is still in `ControlState`; the next steps keep only the working set there.
 */
import type { ControlState, Question, Run, Task, TaskStatus } from './types.js';
import { runEnded } from './service/common.js';
import { checkingStateChanges, MissedChangeError, reportMissedChange, type DirtyRecords, type StateChange } from './state-changes.js';
import type { WorkQueries } from './db/work-queries.js';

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

type Collection = 'tasks' | 'runs' | 'questions';
/** What the store gives the queries: the SQL, once the tables hold every marked change. */
export interface WorkRecordsSource {
  /**
   * The queries, with the records marked since the last save (matched in memory); commits the pending save first when
   * everything is marked. Undefined while the tables cannot answer for the state (a failed save waits).
   */
  flushed(name: Collection): { queries: WorkQueries; marked: DirtyRecords } | undefined;
  /** Marks a record for the next save, without scheduling one. */
  mark(change: StateChange): void;
  /** Deletes records from the tables with the next save: a record missing from the state is not deleted. */
  remove(name: Collection, ids: readonly string[]): void;
  /** Records only in memory: the tables refused them, or their parent row is gone (`<collection> <id>`). */
  unstored(): ReadonlySet<string>;
}
type Item = Task | Run | Question;

export class WorkRecords {
  /** Each collection's ids by place, rebuilt when the array was replaced or changed length. */
  private readonly indexes = new Map<Collection, { items: readonly Item[]; length: number; places: Map<string, number> }>();
  /** The records the service took this turn; cleared on the next turn. */
  private readonly taken = new Set<Item>();
  private clearing = false;
  private source: WorkRecordsSource | undefined;
  constructor(private readonly state: () => ControlState) {}
  /** Lets the database answer the queries (the store, once its tables are open); undefined filters the state again. */
  connect(source: WorkRecordsSource | undefined): void { this.source = source; this.taken.clear(); }

  task(id: string): Task | undefined { return this.take('tasks', this.byId('tasks', id) as Task | undefined, true); }
  run(id: string): Run | undefined { return this.take('runs', this.byId('runs', id) as Run | undefined, true); }
  question(id: string): Question | undefined { return this.take('questions', this.byId('questions', id) as Question | undefined, true); }
  /** Tasks that match, in collection order. */
  tasks(query: TaskQuery = {}): Task[] { return this.query('tasks', (sql) => sql.taskIds(query), (task) => matchesTask(task, query)); }
  /** Whether any task matches. */
  anyTask(query: TaskQuery, where: (task: Task) => boolean = () => true): boolean { return this.tasks(query).some(where); }
  runs(query: RunQuery = {}): Run[] { return this.query('runs', (sql) => sql.runIds(query), (run) => matchesRun(run, query)); }
  questions(query: QuestionQuery = {}): Question[] { return this.query('questions', (sql) => sql.questionIds(query), (question) => matchesQuestion(question, query)); }
  /** The tasks whose dependencies raise priorities in the ready queue (service/common.ts readyQueue). */
  priorityTasks(): Task[] { return this.tasks({ archived: false, statuses: OPEN_TASK_STATUSES }); }
  /** A task's newest run in collection order. */
  latestRun(taskId: string): Run | undefined { return this.runs({ taskId }).at(-1); }
  /** The provider session ids of every run, lower case. */
  runSessionIds(): Set<string> {
    const flushed = this.source?.flushed('runs'), sql = flushed?.queries, ids = new Set<string>(sql?.runSessionIds());
    const memory = (run: Run): void => { if (run.sessionId) ids.add(run.sessionId.toLowerCase()); };
    if (!sql) { for (const run of this.state().runs) memory(run); return ids; }
    for (const item of this.loaded('runs', flushed!.marked)) memory(item as Run);
    if (checkingStateChanges()) for (const run of this.state().runs) if (run.sessionId && !ids.has(run.sessionId.toLowerCase())) reportMissedChange(new MissedChangeError('query', 'runs', run.id));
    return ids;
  }
  /** Whether the task is still stored: work that waited may find it deleted meanwhile. */
  has(task: Task): boolean { return this.byId('tasks', task.id) === task; }

  /** A record added is marked for the next save at once: until then only memory has it. */
  addTasks(...tasks: Task[]): void { this.state().tasks.push(...tasks); for (const task of tasks) this.added('tasks', task); }
  addRun(run: Run): void { this.state().runs.push(run); this.added('runs', run); }
  addQuestion(question: Question): void { this.state().questions.push(question); this.added('questions', question); }
  private added(name: Collection, item: Item): void { this.take(name, item); this.source?.mark({ [name]: [item] }); }
  /** Removes tasks with their runs and questions; returns the runs removed. */
  removeTasks(ids: ReadonlySet<string>): Run[] {
    const state = this.state(), removed = state.runs.filter((run) => ids.has(run.taskId));
    state.tasks = state.tasks.filter((task) => !ids.has(task.id));
    state.runs = state.runs.filter((run) => !ids.has(run.taskId));
    const questions = state.questions.filter((question) => ids.has(question.taskId));
    state.questions = state.questions.filter((question) => !ids.has(question.taskId));
    this.source?.remove('tasks', [...ids]);
    this.source?.remove('runs', removed.map((run) => run.id));
    this.source?.remove('questions', questions.map((question) => question.id));
    return removed;
  }

  /**
   * The records the database matched, with the records of this turn and the unstored ones matched in memory, in
   * collection order. Without the database, the in-memory filter.
   */
  private query<T extends Item>(name: Collection, sql: (queries: WorkQueries) => string[], matches: (item: T) => boolean): T[] {
    const items = this.state()[name] as T[], flushed = this.source?.flushed(name);
    if (!flushed || flushed.marked.all) return items.filter(matches).map((item) => this.take(name, item));
    const queries = flushed.queries, loaded = this.loaded(name, flushed.marked), found = new Map<number, T>(), { places } = this.index(name);
    for (const id of sql(queries)) {
      const place = places.get(id), item = place === undefined ? undefined : items[place];
      // A record of this turn may have changed since the save; it is matched below.
      if (item && !loaded.has(item)) found.set(place!, item);
    }
    for (const item of loaded) { const place = places.get(item.id); if (place !== undefined && items[place] === item && matches(item as T)) found.set(place, item as T); }
    const result = [...found.keys()].sort((a, b) => a - b).map((place) => this.take(name, found.get(place)!));
    if (checkingStateChanges()) this.check(name, items.filter(matches), result);
    return result;
  }
  /** Under the change check: a record the database answered differently changed without a mark before the query. */
  private check(name: Collection, expected: readonly Item[], actual: readonly Item[]): void {
    const got = new Set(actual);
    for (const item of expected) if (!got.has(item)) reportMissedChange(new MissedChangeError('query', name, item.id));
    const wanted = new Set(expected);
    for (const item of actual) if (!wanted.has(item)) reportMissedChange(new MissedChangeError('query', name, item.id));
  }
  /** The records of this collection that only memory can match: taken this turn, marked since the save, or not stored. */
  private loaded(name: Collection, marked: DirtyRecords): Set<Item> {
    const items = this.state()[name] as readonly Item[], { places } = this.index(name), loaded = new Set<Item>();
    for (const item of this.taken) if (items[places.get(item.id) ?? -1] === item) loaded.add(item);
    for (const id of marked.marked(name)) { const item = this.byId(name, id); if (item) loaded.add(item); }
    // A task's mark covers its runs and questions.
    const tasks = marked.marked('tasks');
    if (name !== 'tasks' && tasks.size) for (const item of items) if (tasks.has((item as Run | Question).taskId)) loaded.add(item);
    for (const key of this.source?.unstored() ?? []) {
      if (!key.startsWith(`${name} `)) continue;
      const item = this.byId(name, key.slice(name.length + 1));
      if (item) loaded.add(item);
    }
    return loaded;
  }
  private byId(name: Collection, id: string): Item | undefined {
    const items = this.state()[name] as readonly Item[];
    let place = this.index(name).places.get(id);
    // The array changed in place without changing length (a record replaced by another): read it again.
    if (place !== undefined && items[place]?.id !== id) { this.indexes.delete(name); place = this.index(name).places.get(id); }
    return place === undefined ? undefined : items[place];
  }
  private index(name: Collection): { places: Map<string, number> } {
    const items = this.state()[name] as readonly Item[];
    let index = this.indexes.get(name);
    if (!index || index.items !== items || index.length !== items.length) {
      const places = new Map<string, number>();
      items.forEach((item, place) => { if (!places.has(item.id)) places.set(item.id, place); });
      this.indexes.set(name, index = { items, length: items.length, places });
    }
    return index;
  }
  /**
   * Notes a record the service took this turn: it may edit it before marking the edit. Outside the change check a record
   * looked up by id (`mark`) is also marked for the next save, so an edit after an await that nobody marked is still
   * written, and matched in memory until then; query results are not, which would rewrite them all at every save. Under
   * the check nothing is marked, so that the check reports the missing mark.
   */
  private take<T extends Item | undefined>(name: Collection, item: T, mark = false): T {
    if (!item || !this.source) return item;
    this.taken.add(item);
    if (mark && !checkingStateChanges()) this.source.mark({ [name]: [item] });
    if (!this.clearing) { this.clearing = true; setImmediate(() => { this.clearing = false; this.taken.clear(); }); }
    return item;
  }
}

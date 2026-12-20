/**
 * The one owner of how the service finds, adds and removes tasks, runs and questions. Every lookup names what it wants
 * (a task's runs, a project's tasks, the unfinished runs, …) instead of scanning the state arrays. Records come back as
 * the instances the service edits in place; mark an edit with `changed({ tasks: [task] })`.
 *
 * Memory holds the working set: the live records (service/state-view.ts liveRecords) and the records taken since the
 * last eviction (the identity map). Every other record is only in the database. A lookup matches the records in memory
 * in memory, and asks the database (db/work-queries.ts) for the others: those it finds are read into memory
 * (`load`), as the same instance while anything still holds one that left (`held`). After each save, and shortly
 * after records were read, `evict` drops what is no longer live and was not taken this turn; a record whose rows differ
 * from it (an edit not stored yet) stays until a save stores it, and one changed without a mark is reported. A record
 * that left memory and is marked again (named by `changed` after an await) comes back into memory, so the save writes it.
 *
 * Under the change check (Vitest, `AIWS_DEBUG_STATE_DIFF=1`) the database also answers for the records in memory, and a
 * record whose answer differs from the in-memory filter although nothing marked it is reported as a missed mark.
 */
import type { ControlState, HistoricalSession, Question, Run, Task, TaskStatus } from './types.js';
import { deliverySettled, hasMergeTarget, runEnded } from './service/common.js';
import { checkingStateChanges, MissedChangeError, reportMissedChange, type DirtyRecords, type StateChange } from './state-changes.js';
import { batches, matchesDependency, type DependencyRow, type WorkQueries } from './db/work-queries.js';
import { liveRecords, taskRunUsage, type TaskRunUsage } from './service/state-view.js';

/** Statuses of tasks that are not finished: their dependencies raise priorities (service/common.ts effectivePriorities). */
export const OPEN_TASK_STATUSES: readonly TaskStatus[] = ['backlog', 'ready', 'running', 'waiting', 'paused', 'review', 'completing', 'failed'];

type SessionKey = Pick<HistoricalSession, 'provider' | 'sessionId'>;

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
  /** Tasks that resume the specified provider session. */
  resumedSession?: SessionKey | undefined;
  /** Tasks blocked by any of these tasks. */
  dependsOnAny?: readonly string[] | undefined;
  /** Tasks blocked by at least one task. */
  withDependencies?: true | undefined;
  /**
   * Tasks that take their project's default provider (no agent, provider override, command, current run or provider
   * session of their own) and whose provider is not this one.
   */
  inheritsProviderOtherThan?: string | undefined;
  /** Tasks with something to deliver (service/common.ts hasMergeTarget) whose delivery is not settled (deliverySettled). */
  awaitingDelivery?: true | undefined;
  /** Tasks whose queued continuation holds a run slot (`queuedContinuation.awaitingSlot`). */
  awaitingSlot?: true | undefined;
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
  taskIds?: readonly string[] | undefined;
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
  && (!query.resumedSession || sameHistorySession(query.resumedSession, task.historyResume))
  && (query.dependsOnAny === undefined || task.dependsOn.some((id) => query.dependsOnAny!.includes(id)))
  && (query.withDependencies === undefined || task.dependsOn.length > 0)
  && (query.inheritsProviderOtherThan === undefined || (!task.agentId && !task.providerOverride && !task.command && !task.currentRunId && !task.historyResume && !task.externalHistory && task.provider !== query.inheritsProviderOtherThan))
  && (query.awaitingDelivery === undefined || (hasMergeTarget(task) && !deliverySettled(task)))
  && (query.awaitingSlot === undefined || Boolean(task.queuedContinuation?.awaitingSlot));
const matchesRun = (run: Run, query: RunQuery): boolean =>
  (query.ids === undefined || query.ids.includes(run.id))
  && (query.taskId === undefined || run.taskId === query.taskId)
  && (query.taskIds === undefined || query.taskIds.includes(run.taskId))
  && (query.unfinished === undefined || !runEnded(run) === query.unfinished)
  && (query.startedSince === undefined || run.startedAt >= query.startedSince);
const matchesQuestion = (question: Question, query: QuestionQuery): boolean =>
  (query.ids === undefined || query.ids.includes(question.id))
  && (query.taskId === undefined || question.taskId === query.taskId)
  && (query.taskIds === undefined || query.taskIds.includes(question.taskId))
  && (query.runId === undefined || question.runId === query.runId)
  && (query.status === undefined || question.status === query.status);

type Collection = 'tasks' | 'runs' | 'questions';
const COLLECTIONS: readonly Collection[] = ['tasks', 'runs', 'questions'];
/** What the store gives the queries: the database, while it is open. */
export interface WorkRecordsSource {
  /** The queries, with the records marked since the last save; undefined once the store is closed. */
  flushed(): { queries: WorkQueries; marked: DirtyRecords } | undefined;
  /** Marks a record for the next save, without scheduling one. */
  mark(change: StateChange): void;
  /** Deletes records from the tables with the next save: a record missing from the state is not deleted. */
  remove(name: Collection, ids: readonly string[]): void;
  /** Records only in memory: the tables refused them, or their parent row is gone (`<collection> <id>`). */
  unstored(): ReadonlySet<string>;
  /** Reads stored records that are not in memory (db/state-tables.ts load); one removed and not deleted yet is left out. */
  load(name: Collection, ids: readonly string[]): Item[];
  /** Where a record is stored; undefined for one not stored yet. */
  position(name: Collection, id: string): number | undefined;
  /** Whether a record in memory is what its rows hold (db/state-tables.ts compare). */
  compare(name: Collection, item: Item): 'same' | 'changed' | 'unknown';
  /** Whether a record is removed and its rows not deleted yet: the queries still find them. */
  removed(name: Collection, id: string): boolean;
  removedIds(name: Collection): Iterable<string>;
  /** A record left memory. */
  evicted(name: Collection, id: string): void;
  /** A record that left memory is held by nothing any more. */
  release(name: Collection, id: string): void;
  /** Records were read into memory: an eviction follows soon. */
  loaded(): void;
}
type Item = Task | Run | Question;
/** A held record's key, `<collection> <id>`, back in its parts. */
const splitKey = (key: string): [Collection, string] => { const at = key.indexOf(' '); return [key.slice(0, at) as Collection, key.slice(at + 1)]; };
const NO_HANDLES: ReadonlyMap<string, unknown> = new Map();

/** Sessions are scoped by provider. UUIDs from file names and recorded sessions can differ in case. */
export function sameHistorySession(session: SessionKey, source?: { provider: string; sessionId?: string | undefined }): boolean {
  return source?.provider === session.provider && source.sessionId?.toLowerCase() === session.sessionId.toLowerCase();
}

export class WorkRecords {
  /** Each collection's ids by place, rebuilt when the array was replaced or changed length. */
  private readonly indexes = new Map<Collection, { items: readonly Item[]; length: number; places: Map<string, number> }>();
  /** The records the service took this turn; cleared on the next turn. */
  private readonly taken = new Set<Item>();
  /** The ids of the tasks added this turn, in order (`addedSince`). */
  private added: string[] = [];
  private clearing = false;
  private source: WorkRecordsSource | undefined;
  /** `priorityTasks` as of the last change that named tasks. */
  private priority: Task[] | undefined;
  /** Records that left memory, by `<collection> <id>`, while anything still holds them: read back as the same instance. */
  private readonly held = new Map<string, WeakRef<Item>>();
  private readonly finalizer = new FinalizationRegistry<string>((key) => {
    if (this.held.get(key)?.deref()) return;
    this.held.delete(key);
    const [name, id] = splitKey(key);
    if (!this.inMemory(name, id)) this.source?.release(name, id);
  });
  /**
   * The records the last eviction dropped, held strongly until the next one compared them with their rows (sweepHeld):
   * an edit made without a mark after they left is not lost when nothing else holds them by then.
   */
  private recentlyEvicted: Item[] = [];
  /** Tasks whose latest runs have joined the live set. New runs enter through addRun and leave with their task. */
  private liveTasks = new Set<string>();
  /** The runs with a process (service/context.ts handles): live whether or not they ended. */
  liveHandles: () => ReadonlyMap<string, unknown> = () => NO_HANDLES;
  constructor(private readonly state: () => ControlState) {}
  /** Lets the database answer the queries (the store, once its tables are open); undefined filters the state again. */
  connect(source: WorkRecordsSource | undefined): void { this.source = source; this.priority = undefined; this.taken.clear(); this.liveTasks.clear(); this.held.clear(); this.recentlyEvicted = []; }

  task(id: string): Task | undefined { return this.take('tasks', this.byId('tasks', id) as Task | undefined, true); }
  run(id: string): Run | undefined { return this.take('runs', this.byId('runs', id) as Run | undefined, true); }
  question(id: string): Question | undefined { return this.take('questions', this.byId('questions', id) as Question | undefined, true); }
  /** Tasks that match, in collection order. */
  tasks(query: TaskQuery = {}): Task[] { return this.query('tasks', (sql) => sql.taskIds(query), (task) => matchesTask(task, query)); }
  /** Whether any task matches. */
  anyTask(query: TaskQuery, where?: (task: Task) => boolean): boolean {
    if (where || checkingStateChanges()) return where ? this.tasks(query).some(where) : this.tasks(query).length > 0;
    const source = this.source, sql = source?.flushed()?.queries;
    if (this.state().tasks.some((task) => matchesTask(task, query))) return true;
    return Boolean(sql?.anyTask(query, (id) => !this.inMemory('tasks', id) && !source!.removed('tasks', id)));
  }
  runs(query: RunQuery = {}): Run[] { return this.query('runs', (sql) => sql.runIds(query), (run) => matchesRun(run, query)); }
  questions(query: QuestionQuery = {}): Question[] { return this.query('questions', (sql) => sql.questionIds(query), (question) => matchesQuestion(question, query)); }
  /**
   * The tasks whose dependencies raise priorities in the ready queue (service/common.ts readyQueue): the unfinished ones
   * blocked by another task. Only a blocked task raises a priority, so the others are not read. With a database the
   * answer is kept until a change names tasks or a commit changes them (`tasksChanged`): a ready task waiting for a slot asks every second.
   */
  priorityTasks(): Task[] {
    const query = (): Task[] => this.tasks({ archived: false, statuses: OPEN_TASK_STATUSES, withDependencies: true });
    // Under the change check every answer is asked again, so the cross-check still sees it.
    return this.source && !checkingStateChanges() ? this.priority ??= query() : query();
  }
  /** Tasks were marked or committed: answers kept from before are asked again. */
  tasksChanged(): void { this.priority = undefined; }
  private taskOverrides(): string[] {
    return [...this.state().tasks.map((task) => task.id), ...this.source?.removedIds('tasks') ?? []];
  }
  /** Return only picker fields, including unsaved tasks, in creation order. Look ahead one row for the cursor. */
  dependencyPage(projectId: string, q: string, number: number | null, excludeId: string | undefined, offset: number, limit: number) {
    const sql = this.source?.flushed()?.queries, query = { projectId, statuses: OPEN_TASK_STATUSES, archived: false };
    const lower = q.toLocaleLowerCase(), key = /^(?:aiws-)?([0-9a-f-]{2,})$/.exec(lower)?.[1] ?? null;
    const rows: DependencyRow[] = [];
    for (const task of this.state().tasks) {
      const issue = task.workItem?.number ?? null;
      if (task.id !== excludeId && matchesTask(task, query) && matchesDependency(task.id, task.title, issue, lower, key, number)) {
        rows.push({ id: task.id, title: task.title, description: task.description, status: task.status, createdAt: task.createdAt, number: issue, url: task.workItem?.url ?? null });
      }
    }
    // Even if every unsaved match sorts first, the rows before 'from' cannot reach this page.
    // Retain one extra preceding row to distinguish a remote result at this offset from one already passed.
    const from = Math.max(0, offset - rows.length - 1);
    if (sql) {
      const skip = this.taskOverrides();
      if (excludeId) skip.push(excludeId);
      for (const row of sql.dependencyWindow(query, lower, key, number, skip, from, offset - from + limit + 1)) rows.push(row);
    }
    rows.sort((a, b) => a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    return { rows: rows.slice(offset - from, offset - from + limit + 1), pastEnd: offset - from > rows.length };
  }
  /** A sync probe should never materialize a project's history just to test whether anything changed. */
  syncSummary(projectId: string): { count: number; latest: string; unsynced: boolean } {
    const source = this.source, sql = source?.flushed()?.queries, tasks = this.state().tasks;
    const result = sql?.syncSummary(projectId, this.taskOverrides()) ?? { count: 0, latest: '', unsynced: false };
    for (const task of tasks) {
      if (task.projectId !== projectId) continue;
      result.count++;
      if (task.updatedAt > result.latest) result.latest = task.updatedAt;
      const synced = task.workItem?.lastSyncedAt;
      if (!task.workItem || (synced && task.updatedAt > synced)) result.unsynced = true;
    }
    return result;
  }
  /** A task's newest run in collection order. */
  latestRun(taskId: string): Run | undefined {
    const id = this.source?.flushed()?.queries.lastRun(taskId);
    if (id && !this.inMemory('runs', id)) this.readBack('runs', [id]);
    const runs = this.state().runs.filter((run) => run.taskId === taskId);
    return this.take('runs', this.ordered('runs', runs).at(-1) as Run | undefined);
  }
  /**
   * First linked task in project order, including imports, resumptions and managed runs. Query only matching
   * link ids. In-memory edits supersede their own stored link, including when a session changed or was cleared.
   */
  sessionTask(projectId: string, session: HistoricalSession): Task | undefined {
    const ids = new Set<string>(), source = this.source;
    for (const { taskId, runId } of source?.flushed()?.queries.sessionLinks(projectId, session.provider, session.sessionId) ?? []) {
      if (source!.removed('tasks', taskId)) continue;
      if (runId ? this.inMemory('runs', runId) || source!.removed('runs', runId) : this.inMemory('tasks', taskId)) continue;
      ids.add(taskId);
    }
    for (const task of this.state().tasks) {
      if (task.projectId === projectId && (sameHistorySession(session, task.externalHistory) || sameHistorySession(session, task.historyResume))) ids.add(task.id);
    }
    for (const run of this.state().runs) if (sameHistorySession(session, run) || sameHistorySession(session, run.historyResume)) ids.add(run.taskId);
    const matches = batches([...ids], (batch) => this.tasks({ projectId, ids: batch }));
    return matches.length > 1 ? this.ordered('tasks', matches)[0] as Task : matches[0];
  }
  /** Candidate session IDs already assigned to a task run, including unsaved edits and removals. */
  runSessionIds(candidates: readonly string[]): Set<string> {
    const pending = new Set(candidates.map((id) => id.toLowerCase()).filter(Boolean)), known = new Set<string>();
    if (!pending.size) return known;
    for (const run of this.state().runs) {
      const id = run.sessionId?.toLowerCase();
      if (id && pending.delete(id)) known.add(id);
      if (!pending.size) return known;
    }
    const source = this.source, queries = source?.flushed()?.queries;
    if (source && queries) for (const { id, sessionId } of queries.runSessions([...pending])) {
      if (!this.inMemory('runs', id) && !source.removed('runs', id) && pending.delete(sessionId)) known.add(sessionId);
      if (!pending.size) break;
    }
    return known;
  }
  /** Merge the database totals with current runs. Runs leave the database with their deleted task. */
  runUsage(taskIds?: readonly string[]): ReadonlyMap<string, TaskRunUsage> {
    const source = this.source, sql = source?.flushed()?.queries;
    const wanted = taskIds && new Set(taskIds), memory = this.state().runs.filter((run) => !wanted || wanted.has(run.taskId));
    const skip = memory.filter((run) => source?.position('runs', run.id) !== undefined).map((run) => run.id);
    const totals = sql?.runUsage(wanted && [...wanted], skip) ?? new Map<string, TaskRunUsage>();
    for (const id of totals.keys()) if (source?.removed('tasks', id)) totals.delete(id);
    return taskRunUsage(memory, totals);
  }
  /**
   * The latest time a queued continuation was queued at, in memory or stored (service/common.ts continuationQueuedAt),
   * without reading the tasks. A stored time an edit in memory replaced may still count: the next queue time only has to
   * come after it.
   */
  latestContinuationQueuedAt(): number {
    const stored = this.source?.flushed()?.queries.latestContinuationQueuedAt();
    return Math.max(0, Date.parse(stored ?? '') || 0, ...this.state().tasks.map((task) => Date.parse(task.queuedContinuation?.queuedAt ?? '') || 0));
  }
  /** Whether the task is still stored: work that waited may find it deleted meanwhile. */
  has(task: Task): boolean { return this.byId('tasks', task.id) === task; }

  /** A record added is marked for the next save at once: until then only memory has it. */
  addTasks(...tasks: Task[]): void { this.state().tasks.push(...tasks); for (const task of tasks) { this.adding('tasks', task); this.added.push(task.id); } this.tasksChanged(); }
  addRun(run: Run): void { this.state().runs.push(run); this.adding('runs', run); }
  addQuestion(question: Question): void { this.state().questions.push(question); this.adding('questions', question); }
  private adding(name: Collection, item: Item): void { this.take(name, item); this.source?.mark({ [name]: [item] }); }
  /** How many tasks were added this turn: `addedSince` lists those added after. */
  addedCount(): number { return this.added.length; }
  addedSince(count: number): string[] { return this.added.slice(count); }
  /** Removes tasks with their runs and questions, also those only stored: their rows and terminal replays go with the next save. */
  removeTasks(ids: ReadonlySet<string>): void {
    this.tasksChanged();
    const state = this.state(), sql = this.source?.flushed()?.queries;
    const stored = (read: (taskIds: readonly string[]) => string[]): string[] => sql ? batches([...ids], read) : [];
    const runs = new Set([...state.runs.filter((run) => ids.has(run.taskId)).map((run) => run.id), ...stored((taskIds) => sql!.runIds({ taskIds }))]);
    const questions = new Set([...state.questions.filter((question) => ids.has(question.taskId)).map((question) => question.id), ...stored((taskIds) => sql!.questionIds({ taskIds }))]);
    state.tasks = state.tasks.filter((task) => !ids.has(task.id));
    state.runs = state.runs.filter((run) => !runs.has(run.id));
    state.questions = state.questions.filter((question) => !questions.has(question.id));
    for (const id of ids) this.liveTasks.delete(id);
    for (const [name, gone] of [['tasks', ids], ['runs', runs], ['questions', questions]] as const) {
      for (const id of gone) { const item = this.held.get(`${name} ${id}`)?.deref(); if (item) this.finalizer.unregister(item); this.held.delete(`${name} ${id}`); }
      this.source?.remove(name, [...gone]);
    }
  }
  /**
   * Records marked by a change: one that left memory comes back (the instance named, or the one still held for an id),
   * so the save writes it. One removed, or no longer stored, does not. A `full` change may have changed any
   * record anything holds: every held one that differs from its rows comes back, so the save writes it.
   */
  adopt(change: StateChange): void {
    if (!this.source) return;
    if (change.full) {
      for (const name of COLLECTIONS) {
        // Only the held records that differ from their rows: the others need no write.
        for (const [key, ref] of [...this.held]) {
          const item = ref.deref(), [collection, id] = splitKey(key);
          if (item && collection === name && !this.inMemory(name, id) && this.source.compare(name, item) === 'changed') this.readBack(name, [id], item);
        }
      }
      return;
    }
    for (const name of COLLECTIONS) for (const ref of change[name] ?? []) {
      const id = typeof ref === 'string' ? ref : ref.id;
      if (this.inMemory(name, id)) continue;
      const item = typeof ref === 'string' ? this.held.get(`${name} ${id}`)?.deref() : ref as Item;
      if (item) this.readBack(name, [id], item);
    }
  }

  /**
   * Drops the records that are not live (liveRecords, with the latest runs of the live tasks read when memory lacks
   * them) and were not taken this turn. A record not stored yet, refused, or whose rows differ from it stays; one that
   * differs without a mark (`marks`) is reported and marked, so the next save stores it. Returns whether it marked any.
   */
  evict(marks: DirtyRecords): boolean {
    const source = this.source, sql = source?.flushed()?.queries;
    let marked = false;
    if (!source || !sql) return marked;
    const state = this.state(), handles = this.liveHandles();
    marked = this.sweepHeld(marks);
    this.recentlyEvicted = [];
    let live = liveRecords(state, handles);
    // The latest runs of the live tasks, from the stored runs and the ones in memory, which may be newer.
    const taskIds = new Set(live.tasks.map((task) => task.id));
    const unknown = [...taskIds].filter((id) => !this.liveTasks.has(id));
    const missing = sql.latestRuns(unknown).filter((id) => !this.inMemory('runs', id));
    if (missing.length) {
      this.readBack('runs', missing);
      state.runs = this.ordered('runs', state.runs.slice()) as Run[];
      live = liveRecords(state, handles);
    }
    this.liveTasks = taskIds;
    const keep = { tasks: new Set(live.tasks), runs: new Set(live.runs), questions: new Set(live.questions) } as Record<Collection, Set<Item>>;
    const unstored = source.unstored();
    for (const name of COLLECTIONS) {
      const items = state[name] as Item[], kept: Item[] = [];
      for (const item of items) {
        if (keep[name].has(item) || this.taken.has(item) || unstored.has(`${name} ${item.id}`) || source.position(name, item.id) === undefined) { kept.push(item); continue; }
        const stored = source.compare(name, item);
        if (stored !== 'same') {
          kept.push(item);
          if (stored === 'changed' && !marks.has(name, item.id, (item as Run).taskId)) { reportMissedChange(new MissedChangeError('save', name, item.id)); source.mark({ [name]: [item] }); marked = true; }
          continue;
        }
        source.evicted(name, item.id);
        const key = `${name} ${item.id}`;
        this.held.set(key, new WeakRef(item)); this.finalizer.unregister(item); this.finalizer.register(item, key, item);
        this.recentlyEvicted.push(item);
      }
      if (kept.length !== items.length) (state as unknown as Record<Collection, Item[]>)[name] = kept;
    }
    return marked;
  }

  /**
   * Records that left memory but are still held somewhere and differ from their rows were edited without a mark: each
   * is reported, read back into memory and marked, so the next save stores the edit. Returns whether it marked any.
   */
  private sweepHeld(marks: DirtyRecords): boolean {
    const source = this.source!;
    let marked = false;
    for (const [key, ref] of [...this.held]) {
      const item = ref.deref(), [name, id] = splitKey(key);
      if (!item || this.inMemory(name, id) || source.compare(name, item) !== 'changed') continue;
      if (!marks.has(name, id, (item as Run).taskId)) reportMissedChange(new MissedChangeError('save', name, id));
      if (this.readBack(name, [id], item).length) { source.mark({ [name]: [item] }); marked = true; }
    }
    return marked;
  }

  /**
   * The records that match, in collection order: those in memory matched in memory, the others found by the database
   * and read into memory. Without the database, the in-memory filter.
   */
  private query<T extends Item>(name: Collection, sql: (queries: WorkQueries) => string[], matches: (item: T) => boolean): T[] {
    const memory = this.state()[name] as T[], flushed = this.source?.flushed();
    const found = new Set<Item>(memory.filter(matches));
    if (flushed) {
      const ids = sql(flushed.queries), present = this.index(name).places;
      if (checkingStateChanges() && !flushed.marked.all) this.check(name, flushed.marked, new Set(ids), found);
      const outside = ids.filter((id) => !present.has(id));
      for (const item of this.readBack(name, outside)) {
        if (!matches(item as T)) { if (checkingStateChanges()) reportMissedChange(new MissedChangeError('query', name, item.id)); continue; }
        found.add(item);
      }
    }
    return this.ordered(name, [...found]).map((item) => this.take(name, item as T));
  }
  /** Records in collection order: stored ones by their place, then the ones not stored yet as they were added. */
  private ordered(name: Collection, items: Item[]): Item[] {
    const places = this.index(name).places, at = (item: Item): number => this.source?.position(name, item.id) ?? Number.MAX_SAFE_INTEGER;
    return items.sort((a, b) => at(a) - at(b) || (places.get(a.id) ?? 0) - (places.get(b.id) ?? 0));
  }
  /**
   * Under the change check: for each record in memory that nothing marked, took this turn or left unstored, the
   * database's answer must be the in-memory one; a record that differs changed without a mark.
   */
  private check(name: Collection, marked: DirtyRecords, stored: ReadonlySet<string>, matched: ReadonlySet<Item>): void {
    const unstored = this.source?.unstored() ?? new Set<string>();
    for (const item of this.state()[name] as Item[]) {
      if (this.taken.has(item) || marked.has(name, item.id, (item as Run).taskId) || unstored.has(`${name} ${item.id}`) || this.source?.position(name, item.id) === undefined) continue;
      if (stored.has(item.id) !== matched.has(item)) reportMissedChange(new MissedChangeError('query', name, item.id));
    }
  }
  /**
   * Reads stored records into memory: the instance still held for an id (or `instance`) when there is one, otherwise
   * the one read. Returns what came into memory.
   */
  private readBack(name: Collection, ids: readonly string[], instance?: Item): Item[] {
    if (!ids.length || !this.source) return [];
    const items = this.state()[name] as Item[], read = this.source.load(name, ids).map((item) => instance && item.id === instance.id ? instance : this.held.get(`${name} ${item.id}`)?.deref() ?? item);
    if (!read.length) return read;
    for (const item of read) { this.held.delete(`${name} ${item.id}`); this.finalizer.unregister(item); }
    items.push(...read);
    this.source.loaded();
    return read;
  }
  private inMemory(name: Collection, id: string): boolean { return this.memoryById(name, id) !== undefined; }
  /** A record in memory, without reading the database (store maintenance). */
  peek(name: Collection, id: string): Item | undefined { return this.memoryById(name, id); }
  private memoryById(name: Collection, id: string): Item | undefined {
    const items = this.state()[name] as readonly Item[];
    let place = this.index(name).places.get(id);
    // The array changed in place without changing length (a record replaced by another): read it again.
    if (place !== undefined && items[place]?.id !== id) { this.indexes.delete(name); place = this.index(name).places.get(id); }
    return place === undefined ? undefined : items[place];
  }
  /** A record in memory, or read from the database. */
  private byId(name: Collection, id: string): Item | undefined { return this.memoryById(name, id) ?? this.readBack(name, [id])[0]; }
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
   * Notes a record the service took this turn: it may edit it before marking the edit, and it stays in memory until the
   * turn ends. Outside the change check a record looked up by id (`mark`) is also marked for the next save, so an edit
   * after an await that nobody marked is still written; query results are not, which would rewrite them all at every
   * save. Under the check nothing is marked, so that the check reports the missing mark.
   */
  private take<T extends Item | undefined>(name: Collection, item: T, mark = false): T {
    if (!item || !this.source) return item;
    this.taken.add(item);
    if (mark && !checkingStateChanges()) this.source.mark({ [name]: [item] });
    if (!this.clearing) { this.clearing = true; setImmediate(() => { this.clearing = false; this.taken.clear(); this.added = []; }); }
    return item;
  }
}

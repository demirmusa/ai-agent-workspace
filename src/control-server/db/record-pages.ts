/**
 * Pages of tasks, runs and questions read from the tables (`GET /api/tasks`, `/api/runs`, `/api/questions`, the plugin
 * `query()` API). Each page is ordered newest first with the record id as the tie-breaker, and continues after the last
 * record of the previous page (keyset paging). The order is a time that never changes (a task's or question's
 * creation, a run's start), so a loop that follows `nextCursor` reads every record that existed when it started exactly
 * once, however the records change meanwhile. Tasks may instead be ordered by their last update (`order: 'updated'`),
 * as the board shows done tasks: a task updated while a loop pages moves ahead of the cursor and that loop does not read
 * it again, so only a reader that receives changes another way (the interface's event stream) should page in that order.
 * A page reports how many records match in all.
 */
import { Buffer } from 'node:buffer';
import type { DatabaseSync } from 'node:sqlite';
import type { Question, Task } from '../types.js';
import { ControlError } from '../types.js';
import { FINISHED_RUN, type RunRecord } from './codecs/runs.js';
import type { SqlValue } from './mapping.js';
import { likeText, parameters, type Records } from './records.js';
import { TaskSearchIndex } from './task-search-index.js';
import { sessionLinksSql, type SessionLink } from './session-links.js';
import { latestRunSelection } from './work-queries.js';
import { dashboard, type DashboardQuery } from './dashboard.js';
import { taskKeySuffix } from '../../shared/core/task-title.js';

export interface Page<T> { items: T[]; nextCursor: string | null; total: number }
export const PAGE_LIMIT = { default: 50, max: 200 } as const;

interface Common {
  /** Only records of these projects (the caller's visible projects); undefined: every project. */
  projectIds?: readonly string[] | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}
export interface TaskPageQuery extends Common {
  ids?: readonly string[] | undefined;
  statuses?: readonly string[] | undefined;
  /** false (the default): tasks that are not archived; true: archived ones; 'all': both. */
  archived?: boolean | 'all' | undefined;
  /** Search text, matched as the interface's search does: title, description, task key, work item number and labels. */
  q?: string | undefined;
  /** A milestone id, or 'none' for tasks without one. */
  milestoneId?: string | undefined;
  /** false: tasks opened from a provider session are left out; true: only those; undefined: both. */
  sessionContinuation?: boolean | undefined;
  /** Only tasks updated at or after this time (ISO 8601). */
  updatedSince?: string | undefined;
  /** 'created' (the default): newest created first, a stable order; 'updated': last updated first (see above). */
  order?: TaskPageOrder | undefined;
}
export type TaskPageOrder = 'created' | 'updated';
export const TASK_PAGE_ORDERS: readonly TaskPageOrder[] = ['created', 'updated'];
export interface RunPageQuery extends Common {
  ids?: readonly string[] | undefined;
  taskIds?: readonly string[] | undefined;
  /** Only the newest run and newest agent run of each specified task, as in the live state. */
  latest?: boolean | undefined;
  /** Latest finished run of each of the most recently finished tasks within finishedSince. */
  recentTasks?: number | undefined;
  statuses?: readonly string[] | undefined;
  /** Only runs that finished at or after this time (ISO 8601). */
  finishedSince?: string | undefined;
  /** Only runs that started at or after this time (ISO 8601). */
  startedSince?: string | undefined;
  /** Only runs started on or before this time (ISO 8601), for a fixed timeline window. */
  startedThrough?: string | undefined;
}
export interface QuestionPageQuery extends Common {
  ids?: readonly string[] | undefined;
  taskIds?: readonly string[] | undefined;
  runIds?: readonly string[] | undefined;
  statuses?: readonly string[] | undefined;
}

/**
 * Search text folded as the interface folds it (control-ui/app/selectors.js `searchFold`): Turkish lower case, with
 * dotted and dotless i alike. Registered on the connection as `aiws_fold`.
 */
export const searchFold = (text: string): string => text.toLocaleLowerCase('tr').replace(/ı/g, 'i');
/** The task key the interface shows for a task without a work item (control-ui/app/format.js `localTaskKey`). */
const localTaskKey = (id: string): string => `AIWS-${taskKeySuffix(id).slice(0, 6).toUpperCase()}`;

/** The text a task search looks in, as the interface's `taskMatchesQuery` builds it. */
const TASK_TEXT = `aiws_fold(title || ' ' || description || ' ' || CASE WHEN wi_number IS NOT NULL AND wi_number <> 0 THEN '#' || wi_number ELSE aiws_task_key(id) END
  || ' ' || COALESCE(NULLIF(wi_number, 0), '') || ' ' || COALESCE((SELECT group_concat(name, ' ') FROM task_tags WHERE task_tags.task_id = tasks.id), ''))`;

/** A cursor names the order column it continues, so one from a page in another order is refused, not misread. */
const encodeCursor = (column: string, value: string, id: string): string => Buffer.from(JSON.stringify([column, value, id])).toString('base64url');
function decodeCursor(cursor: string, column: string): [string, string] {
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString()) as unknown;
    if (Array.isArray(value) && value.length === 3 && value[0] === column && typeof value[1] === 'string' && typeof value[2] === 'string') return [value[1], value[2]];
  } catch { /* Reported below. */ }
  throw new ControlError('cursor is not one a previous page in this order returned.');
}
function pageLimit(limit: number | undefined): number {
  if (limit === undefined) return PAGE_LIMIT.default;
  if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_LIMIT.max) throw new ControlError(`limit must be 1..${PAGE_LIMIT.max}.`);
  return limit;
}

/** WHERE conditions with their parameters, built one filter at a time. */
class Conditions {
  readonly clauses: string[] = [];
  readonly params: SqlValue[] = [];
  add(clause: string, ...params: SqlValue[]): void { this.clauses.push(clause); this.params.push(...params); }
  /** `column IN (values)`; an empty list matches nothing. */
  in(column: string, values: readonly SqlValue[] | undefined): void {
    if (values === undefined) return;
    if (!values.length) { this.add('0'); return; }
    this.add(`${column} IN (${parameters(values)})`, ...values);
  }
  /** By-id lookups check the parent task by key instead of listing a project's entire history. */
  visibleTasks(table: 'runs' | 'questions', projectIds: readonly string[] | undefined, byId: boolean): void {
    if (!projectIds) return;
    const tasks = new Conditions();
    tasks.in('project_id', projectIds);
    this.add(byId
      ? `EXISTS (SELECT 1 FROM tasks WHERE id = ${table}.task_id AND ${tasks.where})`
      : `task_id IN (SELECT id FROM tasks WHERE ${tasks.where})`, ...tasks.params);
  }
  get where(): string { return this.clauses.join(' AND '); }
}

/** Use the page authorization predicates for the complete collection too. */
export function visibleBatches<T>(records: Records<T>, name: 'tasks' | 'runs' | 'questions', projects?: readonly string[]) {
  const where = new Conditions();
  if (name === 'tasks') where.in('project_id', projects);
  else where.visibleTasks(name, projects, false);
  return records.orderedBatches(where.where, where.params, PAGE_LIMIT.default);
}

export class RecordPages {
  private readonly imported;
  readonly searchIndex?: TaskSearchIndex;
  constructor(private readonly db: DatabaseSync, private readonly tables: { tasks: Records<Task>; runs: Records<RunRecord>; questions: Records<Question> },
    private readonly taskTotal: (query: TaskPageQuery) => number | undefined) {
    db.function('aiws_fold', { deterministic: true }, (text) => searchFold(String(text ?? '')));
    db.function('aiws_task_key', { deterministic: true }, (id) => localTaskKey(String(id ?? '')));
    if (process.env.AIWS_CONTROL_TASK_SEARCH_INDEX === '1') this.searchIndex = new TaskSearchIndex(db, TASK_TEXT);
    this.imported = db.prepare(`SELECT eh_source_id AS id FROM tasks
      WHERE project_id = ? AND eh_source_id IS NOT NULL AND current_run_id IS NULL ORDER BY position LIMIT ?`);
  }

  /** Every task, run or question, in collection order. */
  allTasks(): Task[] { return this.tables.tasks.all(); }
  allRuns(): RunRecord[] { return this.tables.runs.all(); }
  allQuestions(): Question[] { return this.tables.questions.all(); }
  dashboard(query: DashboardQuery, labels: readonly { id: string; name: string }[]) { return dashboard(this.db, query, labels); }

  /**
   * The provider sessions a project's tasks hold (an imported session, a resumed one, a run's), each with its task: the
   * tasks' own first, in collection order, then their runs'. The interface links history sessions to tasks with them.
   */
  sessionTasks(projectId: string): SessionLink[] {
    return this.db.prepare(sessionLinksSql(false)).all(projectId) as unknown as SessionLink[];
  }

  /** Only the source ids the live session poll will actually resolve, in collection order. */
  importedSources(projectId: string, limit: number): string[] {
    return this.imported.all(projectId, limit).map((row) => String(row.id));
  }

  tasks(query: TaskPageQuery): Page<Task> {
    const where = new Conditions();
    where.in('project_id', query.projectIds); where.in('id', query.ids); where.in('status', query.statuses);
    if (query.archived !== 'all') where.add(query.archived ? 'archived_at IS NOT NULL' : 'archived_at IS NULL');
    if (query.milestoneId !== undefined) { if (query.milestoneId === 'none') where.add('milestone_id IS NULL'); else where.add('milestone_id = ?', query.milestoneId); }
    if (query.sessionContinuation !== undefined) where.add(query.sessionContinuation ? 'session_continuation = 1' : 'COALESCE(session_continuation, 0) = 0');
    if (query.updatedSince) where.add('updated_at >= ?', query.updatedSince);
    const needle = query.q?.trim();
    if (needle) {
      if (needle.length > 200) throw new ControlError('Search text must be at most 200 characters.');
      const folded = searchFold(needle);
      if (!query.ids) where.in('rowid', this.searchIndex?.candidates(folded));
      where.add(`${TASK_TEXT} LIKE ? ESCAPE '\\'`, `%${likeText(folded)}%`);
    }
    if (query.order !== undefined && !TASK_PAGE_ORDERS.includes(query.order)) throw new ControlError(`order must be ${TASK_PAGE_ORDERS.join(' or ')}.`);
    return this.page(this.tables.tasks, where, query.order === 'updated' ? 'updated_at' : 'created_at', query, this.taskTotal(query));
  }

  runs(query: RunPageQuery): Page<RunRecord> {
    const where = new Conditions();
    where.visibleTasks('runs', query.projectIds, Boolean(query.ids || query.taskIds || query.recentTasks));
    where.in('id', query.ids); where.in('status', query.statuses);
    if (query.latest) {
      if (!query.taskIds?.length || query.taskIds.length > PAGE_LIMIT.max) throw new ControlError(`latest requires 1..${PAGE_LIMIT.max} task ids.`);
      where.add(`id IN (${latestRunSelection(query.taskIds)})`, ...query.taskIds);
    } else where.in('task_id', query.taskIds);
    if (query.finishedSince) where.add('finished_at >= ?', query.finishedSince);
    if (query.startedSince) where.add('started_at >= ?', query.startedSince);
    if (query.startedThrough) where.add('started_at <= ?', query.startedThrough);
    if (query.recentTasks !== undefined) {
      if (!query.finishedSince) throw new ControlError('recentTasks requires finishedSince.');
      const cap = pageLimit(query.recentTasks), ids = new Map<string, string>();
      // Stop the index walk as soon as the visible list is complete. Ranking every run by task would
      // sort the entire time range even for a list of only a few recent tasks.
      const rows = this.db.prepare(`SELECT task_id, id FROM runs WHERE ${FINISHED_RUN} AND ${where.where} ORDER BY finished_at DESC, id DESC`);
      for (const row of rows.iterate(...where.params)) {
        const task = String(row.task_id);
        if (!ids.has(task)) ids.set(task, String(row.id));
        if (ids.size === cap) break;
      }
      const keys = [...ids.values()];
      if (!query.cursor && pageLimit(query.limit) >= keys.length) return { items: this.tables.runs.getMany(keys), nextCursor: null, total: keys.length };
      const selected = new Conditions(); selected.in('id', keys);
      return this.page(this.tables.runs, selected, 'finished_at', query);
    }
    return this.page(this.tables.runs, where, 'started_at', query);
  }

  questions(query: QuestionPageQuery): Page<Question> {
    const where = new Conditions();
    where.visibleTasks('questions', query.projectIds, Boolean(query.ids || query.taskIds || query.runIds));
    where.in('id', query.ids); where.in('task_id', query.taskIds); where.in('run_id', query.runIds); where.in('status', query.statuses);
    return this.page(this.tables.questions, where, 'created_at', query);
  }

  /** One page, newest `order` first, after the cursor's record; `total` counts every match. */
  private page<T extends { id: string }>(records: Records<T>, where: Conditions, order: string, query: Common, knownTotal?: number): Page<T> {
    const limit = pageLimit(query.limit), total = knownTotal ?? records.count(where.where, where.params);
    const after = new Conditions(); after.clauses.push(...where.clauses); after.params.push(...where.params);
    if (query.cursor) { const [value, id] = decodeCursor(query.cursor, order); after.add(`(${order}, id) < (?, ?)`, value, id); }
    const keys = records.keysWhere(after.where, after.params, `${order} DESC, id DESC`, limit + 1);
    const items = records.getMany(keys.slice(0, limit));
    const last = items.at(-1), lastOrder = last && orderValue(last, order);
    return { items, nextCursor: keys.length > limit && last && lastOrder !== undefined ? encodeCursor(order, lastOrder, last.id) : null, total };
  }
}

/** The value of the order column of a record read from it, as the table stores it. */
function orderValue(record: { id: string }, column: string): string | undefined {
  const field = column.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());
  const value = (record as unknown as Record<string, unknown>)[field];
  return typeof value === 'string' ? value : undefined;
}

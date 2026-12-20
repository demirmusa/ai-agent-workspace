/**
 * The SQL behind the service's lookups of tasks, runs and questions (work-records.ts): each query returns the ids of the
 * stored records that match, in collection order (`position`). work-records.ts resolves the ids to the instances the
 * service edits. The conditions mirror work-records.ts `matchesTask`, `matchesRun` and `matchesQuestion`.
 */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { taskKeySuffix } from '../../shared/core/task-title.js';
import type { Task } from '../types.js';
import { parameters as list, StatementCache } from './records.js';
import type { QuestionQuery, RunQuery, TaskQuery } from '../work-records.js';
import type { TaskRunUsage } from '../service/state-view.js';
import { sessionLinksSql } from './session-links.js';
import { AGENT_RUN, RUN_RECENCY, TASK_RUNS, UNFINISHED_RUN } from './codecs/runs.js';
import { DEPENDENCY_CANDIDATE, filled, LIVE_TASK, PENDING_DELIVERY_TARGET, UNARCHIVED_TASK, VERIFIED_DELIVERY } from './codecs/tasks.js';

/** Latest run and latest agent run per selected task. Both probes stop at the first matching index entry. */
export function latestRunSelection(taskIds: readonly string[]): string {
  const latest = (filter: string) => `SELECT (SELECT id FROM runs WHERE ${TASK_RUNS} AND task_id = selected.id${filter}
    ORDER BY ${RUN_RECENCY.join(', ')} LIMIT 1) AS id FROM selected`;
  return `WITH selected(id) AS (SELECT id FROM tasks WHERE id IN (${list(taskIds)})) ${latest('')} UNION ${latest(` AND ${AGENT_RUN}`)}`;
}

type Condition = [sql: string, params: SQLInputValue[]];
/** Lists longer than this are read in batches, so that a statement stays under SQLite's limit of parameters. */
export const BATCH = 500;
/** Reads a long list of values in batches of BATCH and joins what each batch read. */
export const batches = <T>(values: readonly string[], read: (batch: readonly string[]) => T[]): T[] => {
  const out: T[] = [];
  for (let start = 0; start < values.length; start += BATCH) out.push(...read(values.slice(start, start + BATCH)));
  return out;
};
/** The condition that matches nothing: `ids` answers it without a statement. */
const NOTHING = '0';
/** `column IN (…)`; an empty list matches nothing, as `includes` on an empty array does. */
const among = (column: string, values: readonly string[]): Condition => values.length ? [`${column} IN (${list(values)})`, [...values]] : [NOTHING, []];

const WORKTREE = 'SELECT 1 FROM task_worktrees WHERE task_worktrees.task_id = tasks.id';
/** The column that holds a required part of each optional task field `TaskQuery.withField` names. */
const PRESENT: Record<NonNullable<TaskQuery['withField']>, string> = {
  handoffRequest: 'ho_run_id IS NOT NULL', historyResume: 'hr_source_id IS NOT NULL', externalHistory: 'eh_source_id IS NOT NULL',
  usageTrigger: 'ut_provider IS NOT NULL', worktree: `EXISTS (${WORKTREE})`,
  queuedContinuation: 'qc_instruction IS NOT NULL', queueOrder: 'queue_order IS NOT NULL', workItem: 'wi_number IS NOT NULL',
};

/** Filter status inside both branches. An outer status filter would walk the entire done history.
 * A verified task can still need worktree cleanup. IN combines overlapping targets only once. */
function awaitingDelivery(statuses: TaskQuery['statuses']): Condition {
  if (statuses && !statuses.length) return [NOTHING, []];
  const filter = statuses ? ` AND status IN (${list(statuses)})` : '';
  return [`rowid IN (SELECT rowid FROM tasks WHERE ${PENDING_DELIVERY_TARGET}${filter}
    UNION ALL SELECT t.rowid FROM task_worktrees w CROSS JOIN tasks t ON t.id = w.task_id
    WHERE NOT (${VERIFIED_DELIVERY} AND ${filled('merged_sha')} AND ${filled('cleaned_at')} AND NOT ${filled('cleanup_error')})${filter})`,
    statuses ? [...statuses, ...statuses] : []];
}

/** `TaskQuery.inheritsProviderOtherThan` without the provider: the task has no provider source of its own. */
const INHERITS_PROVIDER = `NOT ${filled('agent_id')} AND NOT ${filled('provider_override')} AND command_executable IS NULL AND NOT ${filled('current_run_id')} AND hr_source_id IS NULL AND eh_source_id IS NULL`;

function taskConditions(query: TaskQuery): Condition[] {
  const conditions: Condition[] = [];
  if (query.projectId !== undefined) conditions.push(['project_id = ?', [query.projectId]]);
  if (query.ids !== undefined) conditions.push(among('id', query.ids));
  if (query.awaitingDelivery) conditions.push(awaitingDelivery(query.statuses));
  else if (query.statuses !== undefined) conditions.push(among('status', query.statuses));
  if (query.archived !== undefined) conditions.push([query.archived ? "archived_at IS NOT NULL AND archived_at <> ''" : UNARCHIVED_TASK, []]);
  if (query.workItemNumber !== undefined) conditions.push(['wi_number = ?', [query.workItemNumber]]);
  if (query.agentId !== undefined) conditions.push(['agent_id = ?', [query.agentId]]);
  if (query.skillId !== undefined) conditions.push(['EXISTS (SELECT 1 FROM task_skill_ids WHERE task_skill_ids.task_id = tasks.id AND skill_id = ?)', [query.skillId]]);
  if (query.scheduleId !== undefined) conditions.push(['schedule_id = ?', [query.scheduleId]]);
  if (query.milestoneId !== undefined) conditions.push(['milestone_id = ?', [query.milestoneId]]);
  if (query.workflowId !== undefined) conditions.push(["(workflow_id = ? OR EXISTS (SELECT 1 FROM task_workflow_progress WHERE task_workflow_progress.task_id = tasks.id AND def_id = ? AND status = 'running'))", [query.workflowId, query.workflowId]]);
  if (query.withField !== undefined) conditions.push([PRESENT[query.withField], []]);
  if (query.resumedSession) {
    const { provider, sessionId, exact } = query.resumedSession;
    // Use the same SQL normalization on both sides of the index probe, even for opaque non-ASCII IDs.
    conditions.push(['hr_session_id IS NOT NULL AND hr_provider = ? AND lower(hr_session_id) = lower(?)', [provider, sessionId]]);
    if (exact) conditions.push(['hr_session_id = ?', [sessionId]]);
  }
  if (query.dependsOnAny !== undefined) conditions.push(query.dependsOnAny.length ? [`EXISTS (SELECT 1 FROM task_depends_on WHERE task_depends_on.task_id = tasks.id AND depends_on_id IN (${list(query.dependsOnAny)}))`, [...query.dependsOnAny]] : [NOTHING, []]);
  if (query.withDependencies) conditions.push(['EXISTS (SELECT 1 FROM task_depends_on WHERE task_depends_on.task_id = tasks.id)', []]);
  if (query.inheritsProviderOtherThan !== undefined) conditions.push([`${INHERITS_PROVIDER} AND provider <> ?`, [query.inheritsProviderOtherThan]]);
  if (query.awaitingSlot) conditions.push(['qc_awaiting_slot = 1', []]);
  return conditions;
}
const SESSION_LINKS = sessionLinksSql(true);
function runConditions(query: RunQuery): Condition[] {
  const conditions: Condition[] = [[TASK_RUNS, []]];
  if (query.ids !== undefined) conditions.push(among('id', query.ids));
  if (query.taskId !== undefined) conditions.push(['task_id = ?', [query.taskId]]);
  if (query.taskIds !== undefined) conditions.push(among('task_id', query.taskIds));
  if (query.unfinished !== undefined) conditions.push([query.unfinished ? UNFINISHED_RUN : `NOT (${UNFINISHED_RUN})`, []]);
  if (query.startedSince !== undefined) conditions.push(['started_at >= ?', [query.startedSince]]);
  return conditions;
}
function questionConditions(query: QuestionQuery): Condition[] {
  const conditions: Condition[] = [];
  if (query.ids !== undefined) conditions.push(among('id', query.ids));
  if (query.taskId !== undefined) conditions.push(['task_id = ?', [query.taskId]]);
  if (query.taskIds !== undefined) conditions.push(among('task_id', query.taskIds));
  if (query.runId !== undefined) conditions.push(['run_id = ?', [query.runId]]);
  if (query.status !== undefined) conditions.push(['status = ?', [query.status]]);
  return conditions;
}

export type DependencyRow = Pick<Task, 'id' | 'title' | 'description' | 'status' | 'createdAt'> & { number: number | null; url: string | null };
/** #42 is a work item only. Bare digits can also begin a short task key. */
export function matchesDependency(id: string, title: string, issue: number | null, lower: string, key: string | null, number: number | null): boolean {
  if (number !== null && issue === number) return true;
  const folded = id.toLocaleLowerCase();
  if (key && taskKeySuffix(folded).startsWith(key)) return true;
  return number === null && (folded.startsWith(lower) || title.toLocaleLowerCase().includes(lower));
}

/** WorkRecords adds unsaved usage to its result in place. Keep stored totals private. */
function copyTotals(source: ReadonlyMap<string, TaskRunUsage>): Map<string, TaskRunUsage> {
  const copy = new Map<string, TaskRunUsage>();
  for (const [id, value] of source) copy.set(id, { ...value });
  return copy;
}

export class WorkQueries extends StatementCache {
  constructor(db: DatabaseSync) {
    super(db);
    db.function('aiws_dependency', { deterministic: true }, (id, title, issue, lower, key, number) =>
      Number(matchesDependency(String(id), String(title), issue as number | null, String(lower), key as string | null, number as number | null)));
  }
  // No stored matches is the common answer to the service's one-second polls. Memory is always
  // matched separately, including unsaved changes. A commit affecting the table forgets the answers.
  private readonly empty = new Map<string, Set<string>>();
  /** Only the last bounded page of stored totals. The working set is always added afresh. */
  private usagePage: { tasks: readonly string[]; skip: readonly string[]; totals: Map<string, TaskRunUsage> } | undefined;

  changed(table: 'tasks' | 'runs' | 'questions'): void {
    this.empty.delete(table);
    if (table === 'runs') this.usagePage = undefined;
  }

  taskIds(query: TaskQuery): string[] { return this.ids('tasks', taskConditions(query)); }
  anyTask(query: TaskQuery, accept: (id: string) => boolean): boolean {
    return this.ids('tasks', taskConditions(query), accept).length > 0;
  }
  runIds(query: RunQuery): string[] { return this.ids('runs', runConditions(query)); }
  questionIds(query: QuestionQuery): string[] { return this.ids('questions', questionConditions(query)); }
  /** Matching task and run ids only. Session keys are provider UUIDs compared without case. */
  sessionLinks(projectId: string, provider: string, sessionId: string): Array<{ taskId: string; runId: string | null }> {
    return this.statement(SESSION_LINKS).all(projectId, provider, sessionId.toLowerCase()) as Array<{ taskId: string; runId: string | null }>;
  }
  /** Probe only candidate session IDs. A session may have many historical runs, so stream matching IDs. */
  *runSessions(sessionIds: readonly string[]): Iterable<{ id: string; sessionId: string }> {
    for (let start = 0; start < sessionIds.length; start += BATCH) {
      const batch = sessionIds.slice(start, start + BATCH);
      const query = this.statement(`SELECT id, lower(session_id) AS sessionId FROM runs WHERE ${TASK_RUNS} AND session_id IS NOT NULL AND lower(session_id) IN (${list(batch)})`);
      yield* query.iterate(...batch) as Iterable<{ id: string; sessionId: string }>;
    }
  }

  /**
   * The records the live state starts from (service/state-view.ts liveRecords, without the latest runs, which the
   * working set adds from `latestRuns`): active and scheduled tasks, the latest task of each schedule, pending questions
   * with their tasks and runs, and the unfinished runs with their tasks.
   */
  liveIds(scheduleTaskIds: readonly string[]): { tasks: string[]; runs: string[]; questions: string[] } {
    const questions = this.statement("SELECT id, task_id AS taskId, run_id AS runId FROM questions WHERE status = 'pending' ORDER BY position").all() as Array<{ id: string; taskId: string; runId: string }>;
    const unfinished = this.statement(`SELECT id, task_id AS taskId FROM runs WHERE ${TASK_RUNS} AND ${UNFINISHED_RUN} ORDER BY position`).all() as Array<{ id: string; taskId: string | null }>;
    const tasks = new Set(this.ids('tasks', [[LIVE_TASK, []]]));
    for (const id of [...scheduleTaskIds, ...questions.map((question) => question.taskId), ...unfinished.flatMap((run) => run.taskId ? [run.taskId] : [])]) tasks.add(id);
    return { tasks: [...tasks], runs: [...new Set([...unfinished.map((run) => run.id), ...questions.map((question) => question.runId)])], questions: questions.map((question) => question.id) };
  }
  latestRuns(taskIds: readonly string[]): string[] {
    return batches(taskIds, (batch) => this.statement(latestRunSelection(batch))
      .all(...batch).flatMap(({ id }) => typeof id === 'string' ? [id] : []));
  }
  /** Last by insertion, as distinct from the latest start used in the live view. */
  lastRun(taskId: string): string | undefined {
    return this.statement(`SELECT id FROM runs WHERE ${TASK_RUNS} AND task_id = ? ORDER BY position DESC LIMIT 1`).get(taskId)?.id as string | undefined;
  }
  /** The latest queue time of a stored queued continuation (work-records.ts latestContinuationQueuedAt). */
  latestContinuationQueuedAt(): string | undefined {
    return (this.statement('SELECT MAX(qc_queued_at) AS latest FROM tasks WHERE qc_instruction IS NOT NULL').get() as { latest: string | null } | undefined)?.latest ?? undefined;
  }
  /** Aggregate the stored rows outside the working set. In-memory edits are applied by WorkRecords. */
  private excluding<T>(skip: string[], query: (condition: string, params: string[]) => T): T {
    if (!skip.length) return query('', []);
    if (skip.length <= BATCH) return query(` AND id NOT IN (${list(skip)})`, skip);
    // A large working set must not exceed SQLite's bind limit. The temporary rows never outlive the query.
    this.db.exec('CREATE TEMP TABLE IF NOT EXISTS work_skip(id TEXT PRIMARY KEY) WITHOUT ROWID');
    try {
      const insert = this.statement('INSERT OR IGNORE INTO temp.work_skip VALUES (?)');
      for (const id of skip) insert.run(id);
      return query(' AND id NOT IN (SELECT id FROM temp.work_skip)', []);
    } finally { this.db.exec('DELETE FROM temp.work_skip'); }
  }
  dependencyWindow(projectId: string, lower: string, key: string | null, number: number | null, skip: string[], offset: number, limit: number): DependencyRow[] {
    const conditions: Condition[] = [['project_id = ?', [projectId]], [DEPENDENCY_CANDIDATE, []]];
    if (number !== null && !key) conditions.push(['wi_number = ?', [number]]);
    else conditions.push(['aiws_dependency(id, title, wi_number, ?, ?, ?)', [lower, key, number]]);
    const where = conditions.map(([condition]) => condition).join(' AND ');
    return this.excluding(skip, (exclude, params) => this.statement(`SELECT id, title, CASE WHEN title = '' THEN description ELSE '' END AS description,
      status, created_at AS createdAt, wi_number AS number, wi_url AS url FROM tasks WHERE ${where}${exclude}
      ORDER BY created_at, id LIMIT ? OFFSET ?`).all(...conditions.flatMap(([, values]) => values), ...params, limit, offset) as DependencyRow[]);
  }
  syncSummary(projectId: string, skip: string[]): { count: number; latest: string; unsynced: boolean } {
    return this.excluding(skip, (exclude, params) => {
      const row = this.statement(`SELECT COUNT(*) AS n, MAX(updated_at) AS latest,
        MAX(wi_number IS NULL OR (wi_last_synced_at <> '' AND updated_at > wi_last_synced_at)) AS unsynced
        FROM tasks WHERE project_id = ?${exclude}`).get(projectId, ...params)!;
      return { count: Number(row.n), latest: String(row.latest ?? ''), unsynced: Boolean(row.unsynced) };
    });
  }
  /** One total per task. In-memory runs are counted separately so unsaved edits replace their stored values. */
  runUsage(taskIds: readonly string[] | undefined, skip: string[]): Map<string, TaskRunUsage> {
    const totals = new Map<string, TaskRunUsage>();
    if (taskIds && !taskIds.length) return totals;
    const cacheable = taskIds && taskIds.length <= BATCH && skip.length <= BATCH && !this.db.isTransaction;
    const page = this.usagePage;
    const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, i) => id === b[i]);
    if (cacheable && page && same(taskIds, page.tasks) && same(skip, page.skip)) return copyTotals(page.totals);
    this.excluding(skip, (exclude, params) => {
      const read = (batch?: readonly string[]): void => {
        const sql = `SELECT task_id AS taskId, TOTAL(u_input_tokens) AS inputTokens, TOTAL(u_output_tokens) AS outputTokens,
          TOTAL(u_cache_read_tokens) AS cacheReadTokens, TOTAL(u_cache_write_tokens) AS cacheWriteTokens, TOTAL(u_total_tokens) AS totalTokens,
          SUM(u_cost_usd) AS costUsd, COUNT(u_cost_usd) = COUNT(*) AS costComplete, COUNT(*) AS runs
          FROM runs WHERE ${TASK_RUNS} AND u_total_tokens IS NOT NULL${batch ? ` AND task_id IN (${list(batch)})` : ''}${exclude} GROUP BY task_id`;
        for (const row of this.statement(sql).iterate(...(batch ?? []), ...params)) {
          const { taskId, ...total } = row;
          totals.set(String(taskId), { ...total, costComplete: Boolean(total.costComplete) } as unknown as TaskRunUsage);
        }
      };
      if (!taskIds) read();
      else for (let start = 0; start < taskIds.length; start += BATCH) read(taskIds.slice(start, start + BATCH));
    });
    if (cacheable) this.usagePage = { tasks: [...taskIds], skip: [...skip], totals: copyTotals(totals) };
    return totals;
  }

  private ids(table: string, conditions: Condition[], first?: (id: string) => boolean): string[] {
    // A condition that matches nothing (an empty list) needs no statement.
    if (conditions.some(([sql]) => sql === NOTHING)) return [];
    const where = conditions.length ? ` WHERE ${conditions.map(([sql]) => `(${sql})`).join(' AND ')}` : '';
    const params = conditions.flatMap(([, params]) => params);
    const key = !this.db.isTransaction && params.length <= 12 && params.every((value) => typeof value === 'string' && value.length <= 64) ? where + JSON.stringify(params) : undefined;
    if (key && this.empty.get(table)?.has(key)) return [];
    const select = `SELECT id FROM ${table}${where}`;
    let matched = false;
    if (first) {
      // A stored match hidden by an unsaved edit is not a cacheable miss. Stop at the first visible id.
      for (const { id } of this.statement(select).iterate(...params)) {
        matched = true;
        if (first(id as string)) return [id as string];
      }
    } else {
      const rows = this.statement(`${select} ORDER BY position`).all(...params) as Array<{ id: string }>;
      if (rows.length) return rows.map((row) => row.id);
    }
    if (!matched && key) {
      let absent = this.empty.get(table);
      if (!absent) this.empty.set(table, absent = new Set());
      if (absent.size >= 32) absent.delete(absent.values().next().value!);
      absent.add(key);
    }
    return [];
  }
}

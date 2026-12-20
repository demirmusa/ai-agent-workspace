/**
 * The SQL behind the service's lookups of tasks, runs and questions (work-records.ts): each query returns the ids of the
 * stored records that match, in collection order (`position`). work-records.ts resolves the ids to the instances the
 * service edits. The conditions mirror work-records.ts `matchesTask`, `matchesRun` and `matchesQuestion`.
 */
import type { SQLInputValue } from 'node:sqlite';
import { StatementCache } from './records.js';
import { NATIVE_CONTRACT } from '../../shared/contract/native-contract.js';
import type { QuestionQuery, RunQuery, TaskQuery } from '../work-records.js';
import type { RunStart, UsageRun } from '../service/state-view.js';
import { LIVE_TASK_STATUSES } from '../service/state-view.js';
import { TASK_RUNS } from './codecs/runs.js';
import { sessionLinksSql } from './session-links.js';

type Condition = [sql: string, params: SQLInputValue[]];
const list = (values: readonly string[]): string => values.map(() => '?').join(', ');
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

const filled = (column: string): string => `COALESCE(${column}, '') <> ''`;
/** `TaskQuery.awaitingDelivery`: service/common.ts hasMergeTarget and not deliverySettled. */
const AWAITING_DELIVERY = `(EXISTS (${WORKTREE}) OR ${filled('task_branch')} OR COALESCE(pr_number, 0) <> 0 OR COALESCE(wi_number, 0) <> 0)
  AND NOT (status = 'done' AND ${filled('delivery_verified_at')} AND NOT EXISTS (${WORKTREE} AND NOT (${filled('merged_sha')} AND ${filled('cleaned_at')} AND NOT ${filled('cleanup_error')})))`;

/** `TaskQuery.inheritsProviderOtherThan` without the provider: the task has no provider source of its own. */
const INHERITS_PROVIDER = `NOT ${filled('agent_id')} AND NOT ${filled('provider_override')} AND command_executable IS NULL AND NOT ${filled('current_run_id')} AND hr_source_id IS NULL AND eh_source_id IS NULL`;

function taskConditions(query: TaskQuery): Condition[] {
  const conditions: Condition[] = [];
  if (query.projectId !== undefined) conditions.push(['project_id = ?', [query.projectId]]);
  if (query.ids !== undefined) conditions.push(among('id', query.ids));
  if (query.statuses !== undefined) conditions.push(among('status', query.statuses));
  if (query.archived !== undefined) conditions.push([query.archived ? "archived_at IS NOT NULL AND archived_at <> ''" : "(archived_at IS NULL OR archived_at = '')", []]);
  if (query.workItemNumber !== undefined) conditions.push(['wi_number = ?', [query.workItemNumber]]);
  if (query.agentId !== undefined) conditions.push(['agent_id = ?', [query.agentId]]);
  if (query.skillId !== undefined) conditions.push(['EXISTS (SELECT 1 FROM task_skill_ids WHERE task_skill_ids.task_id = tasks.id AND skill_id = ?)', [query.skillId]]);
  if (query.scheduleId !== undefined) conditions.push(['schedule_id = ?', [query.scheduleId]]);
  if (query.milestoneId !== undefined) conditions.push(['milestone_id = ?', [query.milestoneId]]);
  if (query.workflowId !== undefined) conditions.push(["(workflow_id = ? OR EXISTS (SELECT 1 FROM task_workflow_progress WHERE task_workflow_progress.task_id = tasks.id AND def_id = ? AND status = 'running'))", [query.workflowId, query.workflowId]]);
  if (query.withField !== undefined) conditions.push([PRESENT[query.withField], []]);
  if (query.dependsOnAny !== undefined) conditions.push(query.dependsOnAny.length ? [`EXISTS (SELECT 1 FROM task_depends_on WHERE task_depends_on.task_id = tasks.id AND depends_on_id IN (${list(query.dependsOnAny)}))`, [...query.dependsOnAny]] : [NOTHING, []]);
  if (query.withDependencies) conditions.push(['EXISTS (SELECT 1 FROM task_depends_on WHERE task_depends_on.task_id = tasks.id)', []]);
  if (query.inheritsProviderOtherThan !== undefined) conditions.push([`${INHERITS_PROVIDER} AND provider <> ?`, [query.inheritsProviderOtherThan]]);
  if (query.awaitingDelivery) conditions.push([AWAITING_DELIVERY, []]);
  if (query.awaitingSlot) conditions.push(['qc_awaiting_slot = 1', []]);
  return conditions;
}
const ENDED = NATIVE_CONTRACT.runs.endedStatuses;
const SESSION_LINKS = sessionLinksSql(true);
function runConditions(query: RunQuery): Condition[] {
  const conditions: Condition[] = [[TASK_RUNS, []]];
  if (query.ids !== undefined) conditions.push(among('id', query.ids));
  if (query.taskId !== undefined) conditions.push(['task_id = ?', [query.taskId]]);
  if (query.taskIds !== undefined) conditions.push(among('task_id', query.taskIds));
  if (query.unfinished !== undefined) conditions.push([`status ${query.unfinished ? 'NOT IN' : 'IN'} (${list(ENDED)})`, [...ENDED]]);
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

export class WorkQueries extends StatementCache {
  // No stored matches is the common answer to the service's one-second polls. Memory is always
  // matched separately, including unsaved changes. A commit affecting the table forgets the answers.
  private readonly empty = new Map<string, Set<string>>();

  changed(table: 'tasks' | 'runs' | 'questions'): void { this.empty.delete(table); }

  taskIds(query: TaskQuery): string[] { return this.ids('tasks', taskConditions(query)); }
  runIds(query: RunQuery): string[] { return this.ids('runs', runConditions(query)); }
  questionIds(query: QuestionQuery): string[] { return this.ids('questions', questionConditions(query)); }
  /** Matching task and run ids only. Session keys are provider UUIDs compared without case. */
  sessionLinks(projectId: string, provider: string, sessionId: string): Array<{ taskId: string; runId: string | null }> {
    return this.statement(SESSION_LINKS).all(projectId, provider, sessionId.toLowerCase()) as Array<{ taskId: string; runId: string | null }>;
  }
  /** The provider session id of each task run that has one, lower case, with the run id. */
  runSessionIds(): Array<{ id: string; sessionId: string }> {
    return this.statement(`SELECT id, lower(session_id) AS sessionId FROM runs WHERE ${TASK_RUNS} AND session_id IS NOT NULL AND session_id <> ''`).all() as Array<{ id: string; sessionId: string }>;
  }

  /**
   * The records the live state starts from (service/state-view.ts liveRecords, without the latest runs, which the
   * working set adds from `runStarts`): active and scheduled tasks, the latest task of each schedule, pending questions
   * with their tasks and runs, and the unfinished runs with their tasks.
   */
  liveIds(scheduleTaskIds: readonly string[]): { tasks: string[]; runs: string[]; questions: string[] } {
    const questions = this.statement("SELECT id, task_id AS taskId, run_id AS runId FROM questions WHERE status = 'pending' ORDER BY position").all() as Array<{ id: string; taskId: string; runId: string }>;
    const unfinished = this.statement(`SELECT id, task_id AS taskId FROM runs WHERE ${TASK_RUNS} AND status NOT IN (${list(ENDED)}) ORDER BY position`).all(...ENDED) as Array<{ id: string; taskId: string | null }>;
    const live = [...LIVE_TASK_STATUSES];
    const tasks = new Set(this.ids('tasks', [[`(archived_at IS NULL OR archived_at = '') AND (status IN (${list(live)}) OR (status = 'backlog' AND scheduled_at IS NOT NULL AND scheduled_at <> ''))`, live]]));
    for (const id of [...scheduleTaskIds, ...questions.map((question) => question.taskId), ...unfinished.flatMap((run) => run.taskId ? [run.taskId] : [])]) tasks.add(id);
    return { tasks: [...tasks], runs: [...new Set([...unfinished.map((run) => run.id), ...questions.map((question) => question.runId)])], questions: questions.map((question) => question.id) };
  }
  /** The start of every stored run of these tasks, in collection order: what their latest run is chosen by. */
  runStarts(taskIds: readonly string[]): RunStart[] {
    const rows = batches(taskIds, (batch) => this.statement(`SELECT id, task_id AS taskId, provider, started_at AS startedAt, position FROM runs WHERE ${TASK_RUNS} AND task_id IN (${list(batch)})`).all(...batch) as unknown as Array<RunStart & { position: number }>);
    return rows.sort((a, b) => a.position - b.position).map(({ position: _position, ...start }) => start);
  }
  /** The latest queue time of a stored queued continuation (work-records.ts latestContinuationQueuedAt). */
  latestContinuationQueuedAt(): string | undefined {
    return (this.statement('SELECT MAX(qc_queued_at) AS latest FROM tasks WHERE qc_instruction IS NOT NULL').get() as { latest: string | null } | undefined)?.latest ?? undefined;
  }
  /** The usage of each stored run that reported one, of these tasks or (undefined) of every task, with the run id. */
  usageRuns(taskIds: readonly string[] | undefined): Array<UsageRun & { id: string }> {
    type Row = { id: string; taskId: string; position: number } & NonNullable<UsageRun['usage']>;
    const read = (batch: readonly string[] | undefined): Row[] => this.statement(`SELECT id, task_id AS taskId, position, u_input_tokens AS inputTokens, u_output_tokens AS outputTokens, u_cache_read_tokens AS cacheReadTokens, u_cache_write_tokens AS cacheWriteTokens, u_total_tokens AS totalTokens, u_cost_usd AS costUsd, u_recorded_at AS recordedAt
      FROM runs WHERE ${TASK_RUNS} AND u_total_tokens IS NOT NULL${batch ? ` AND task_id IN (${list(batch)})` : ''}`).all(...(batch ?? [])) as unknown as Row[];
    const rows = taskIds ? batches(taskIds, read) : read(undefined);
    return rows.sort((a, b) => a.position - b.position).map(({ id, taskId, position: _position, ...usage }) => ({ id, taskId, usage }));
  }

  private ids(table: string, conditions: Condition[]): string[] {
    // A condition that matches nothing (an empty list) needs no statement.
    if (conditions.some(([sql]) => sql === NOTHING)) return [];
    const where = conditions.length ? ` WHERE ${conditions.map(([sql]) => `(${sql})`).join(' AND ')}` : '';
    const params = conditions.flatMap(([, params]) => params);
    const key = params.length <= 12 && params.every((value) => typeof value === 'string' && value.length <= 64) ? where + JSON.stringify(params) : undefined;
    if (key && this.empty.get(table)?.has(key)) return [];
    const rows = this.statement(`SELECT id FROM ${table}${where} ORDER BY position`).all(...params) as Array<{ id: string }>;
    if (!rows.length && key) {
      let absent = this.empty.get(table);
      if (!absent) this.empty.set(table, absent = new Set());
      if (absent.size >= 32) absent.delete(absent.values().next().value!);
      absent.add(key);
    }
    return rows.map((row) => row.id);
  }
}

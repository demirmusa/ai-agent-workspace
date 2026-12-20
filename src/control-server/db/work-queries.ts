/**
 * The SQL behind the service's lookups of tasks, runs and questions (work-records.ts): each query returns the ids of the
 * stored records that match, in collection order (`position`). work-records.ts resolves the ids to the instances the
 * service edits. The conditions mirror work-records.ts `matchesTask`, `matchesRun` and `matchesQuestion`.
 */
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import { NATIVE_CONTRACT } from '../../shared/contract/native-contract.js';
import type { QuestionQuery, RunQuery, TaskQuery } from '../work-records.js';
import { TASK_RUNS } from './codecs/runs.js';

type Condition = [sql: string, params: SQLInputValue[]];
const list = (values: readonly string[]): string => values.map(() => '?').join(', ');
/** `column IN (…)`; an empty list matches nothing, as `includes` on an empty array does. */
const among = (column: string, values: readonly string[]): Condition => values.length ? [`${column} IN (${list(values)})`, [...values]] : ['0', []];

/** The column that holds a required part of each optional task field `TaskQuery.withField` names. */
const PRESENT: Record<NonNullable<TaskQuery['withField']>, string> = {
  handoffRequest: 'ho_run_id IS NOT NULL', historyResume: 'hr_source_id IS NOT NULL', externalHistory: 'eh_source_id IS NOT NULL',
  usageTrigger: 'ut_provider IS NOT NULL', worktree: 'EXISTS (SELECT 1 FROM task_worktrees WHERE task_worktrees.task_id = tasks.id)',
  queuedContinuation: 'qc_instruction IS NOT NULL', queueOrder: 'queue_order IS NOT NULL', workItem: 'wi_number IS NOT NULL',
};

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
  if (query.dependsOnAny !== undefined) conditions.push(query.dependsOnAny.length ? [`EXISTS (SELECT 1 FROM task_depends_on WHERE task_depends_on.task_id = tasks.id AND depends_on_id IN (${list(query.dependsOnAny)}))`, [...query.dependsOnAny]] : ['0', []]);
  return conditions;
}
const ENDED = NATIVE_CONTRACT.runs.endedStatuses;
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
  if (query.runId !== undefined) conditions.push(['run_id = ?', [query.runId]]);
  if (query.status !== undefined) conditions.push(['status = ?', [query.status]]);
  return conditions;
}

export class WorkQueries {
  private readonly statements = new Map<string, StatementSync>();
  constructor(private readonly db: DatabaseSync) {}

  taskIds(query: TaskQuery): string[] { return this.ids('tasks', taskConditions(query)); }
  runIds(query: RunQuery): string[] { return this.ids('runs', runConditions(query)); }
  questionIds(query: QuestionQuery): string[] { return this.ids('questions', questionConditions(query)); }
  /** The distinct provider session ids of the task runs, lower case. */
  runSessionIds(): string[] {
    return (this.statement(`SELECT DISTINCT lower(session_id) AS id FROM runs WHERE ${TASK_RUNS} AND session_id IS NOT NULL AND session_id <> ''`).all() as Array<{ id: string }>).map((row) => row.id);
  }

  private ids(table: string, conditions: Condition[]): string[] {
    const where = conditions.length ? ` WHERE ${conditions.map(([sql]) => `(${sql})`).join(' AND ')}` : '';
    const rows = this.statement(`SELECT id FROM ${table}${where} ORDER BY position`).all(...conditions.flatMap(([, params]) => params)) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }
  /** Statements are prepared once per shape; a list's length is part of the shape. */
  private statement(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) { if (this.statements.size > 500) this.statements.clear(); this.statements.set(sql, statement = this.db.prepare(sql)); }
    return statement;
  }
}

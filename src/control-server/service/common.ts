import { randomUUID } from 'node:crypto';
import { renderTerminalScreen } from '../terminal-screen.js';
import { ControlError, type Run, type Task, type TaskStatus } from '../types.js';
import { NATIVE_CONTRACT } from '../../shared/contract/native-contract.js';
import type { WorkRecords } from '../work-records.js';

/** Shared helpers and constants of the control service modules. */

/** The built-in workspace for work outside any repository, such as recurring automations. */
export const GENERAL_WORKSPACE_ID = 'project_general';
/** The workspace of every project that names no other (service/workspaces.ts). */
export const DEFAULT_WORKSPACE_ID = 'workspace_default';
export const TASK_STATUSES: readonly TaskStatus[] = ['backlog', 'ready', 'running', 'waiting', 'paused', 'review', 'completing', 'done', 'failed', 'cancelled'];
/** Task statuses that only a run can enter. */
export const ACTIVE_TASK_STATUSES: readonly TaskStatus[] = ['running', 'waiting', 'paused'];
const finishedRunStatuses = new Set<string>(NATIVE_CONTRACT.runs.endedStatuses);
/** True once a run has ended; its process may still be exiting. */
export const runEnded = (run: Pick<Run, 'status'>): boolean => finishedRunStatuses.has(run.status);
/** A task delivers something: a worktree, a branch, a pull request or a work item to merge or close. */
export const hasMergeTarget = (task: Task): boolean => !!(task.worktree || task.taskBranch || task.pullRequest?.number || task.workItem?.number);
/**
 * A done task whose delivery was verified and whose worktree, if any, was merged and cleaned up without an error:
 * nothing is left to deliver (service/delivery.ts dependencySatisfied holds for it).
 */
export const deliverySettled = (task: Task): boolean => task.status === 'done' && !!task.deliveryVerifiedAt && worktreeSettled(task);
/** The task has no worktree, or its worktree was merged and cleaned up without an error. */
export const worktreeSettled = (task: Task): boolean => !task.worktree || !!(task.worktree.mergedSha && task.worktree.cleanedAt && !task.worktree.cleanupError);

export class ExecutionCapacityError extends ControlError {}

export const now = (): string => new Date().toISOString();
let lastCreated = 0;
/**
 * The creation time of a new task: now, but always later than the previous one this process gave, so tasks created
 * within one millisecond keep the order they were created in wherever they are sorted by it (pages, the interface).
 */
export const createdNow = (): string => { lastCreated = Math.max(Date.now(), lastCreated + 1); return new Date(lastCreated).toISOString(); };
export const newId = (prefix: string): string => `${prefix}_${randomUUID()}`;
/** A required text field; `fallback` replaces only a missing value. */
export function text(value: unknown, name: string, max = 20_000, fallback?: string): string {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== 'string' || value.length > max) throw new ControlError(`${name} must be text, at most ${max} characters.`);
  return value;
}
export const has = (input: Record<string, unknown>, key: string): boolean => Object.prototype.hasOwnProperty.call(input, key);

type QueueTask = Pick<Task, 'id' | 'queueOrder' | 'priority' | 'createdAt' | 'dependsOn' | 'status'> & { archivedAt?: string };
/** A task's priority raised to the highest priority of the unfinished tasks waiting on it, directly or through other blockers. */
export function effectivePriorities(all: readonly QueueTask[]): Map<string, number> {
  const dependents = new Map<string, QueueTask[]>();
  for (const task of all) {
    if (task.archivedAt || task.status === 'done' || task.status === 'cancelled') continue;
    for (const id of task.dependsOn ?? []) { const list = dependents.get(id); if (list) list.push(task); else dependents.set(id, [task]); }
  }
  const result = new Map<string, number>(), visiting = new Set<string>();
  const resolve = (task: QueueTask): number => {
    const known = result.get(task.id);
    if (known !== undefined) return known;
    if (visiting.has(task.id)) return task.priority;
    visiting.add(task.id);
    let value = task.priority;
    for (const dependent of dependents.get(task.id) ?? []) value = Math.max(value, resolve(dependent));
    visiting.delete(task.id); result.set(task.id, value);
    return value;
  };
  for (const task of all) resolve(task);
  return result;
}
/**
 * Ready queue order. Unplaced tasks run by effective priority (see effectivePriorities), then oldest. Manually placed tasks keep
 * their positions; an unplaced task goes ahead of the first placed task with a lower effective priority. Blocked ones are skipped
 * when dispatched. `all` holds the tasks whose dependencies raise priorities (at least the blocked ones); it defaults to `tasks`.
 */
export function readyQueue<T extends QueueTask>(tasks: readonly T[], all: readonly QueueTask[] = tasks): T[] {
  const priorities = effectivePriorities(all === tasks ? tasks : [...tasks, ...all]), priority = (task: T) => priorities.get(task.id) ?? task.priority;
  const placed = tasks.filter((task) => task.queueOrder !== undefined).sort((a, b) => a.queueOrder! - b.queueOrder! || a.createdAt.localeCompare(b.createdAt));
  const unplaced = tasks.filter((task) => task.queueOrder === undefined).sort((a, b) => priority(b) - priority(a) || a.createdAt.localeCompare(b.createdAt));
  const ordered: T[] = [];
  for (const task of placed) {
    while (unplaced.length && priority(unplaced[0]!) > priority(task)) ordered.push(unplaced.shift()!);
    ordered.push(task);
  }
  return [...ordered, ...unplaced];
}
/** Queued continuations start first-in, first-out, ahead of other ready tasks. */
export function continuationOrder(a: Pick<Task, 'queuedContinuation' | 'updatedAt' | 'id'>, b: Pick<Task, 'queuedContinuation' | 'updatedAt' | 'id'>): number {
  return (a.queuedContinuation?.queuedAt ?? a.updatedAt).localeCompare(b.queuedContinuation?.queuedAt ?? b.updatedAt) || a.id.localeCompare(b.id);
}
/** A queue time after every queued continuation, so two queued within the same millisecond keep their order. */
export function continuationQueuedAt(records: Pick<WorkRecords, 'latestContinuationQueuedAt'>): string {
  return new Date(Math.max(Date.now(), records.latestContinuationQueuedAt() + 1)).toISOString();
}
/** A project-relative POSIX path that stays inside the project; a trailing slash marks a folder. */
export const validAttachedFile = (value: string): boolean => value.length > 0 && value.length <= 1_000 && !/[\\\x00\r\n]/.test(value) && !value.startsWith('/') && !/^[A-Za-z]:/.test(value)
  && value.replace(/\/$/, '').split('/').every((part) => part && part !== '.' && part !== '..');

/** Readable tail of a raw PTY replay for provider prompts and transcripts. */
export function terminalTranscript(output: string, limit: number): string {
  return renderTerminalScreen(output).join('\n').replace(/\n{3,}/g, '\n\n').slice(-limit).trim();
}
/** Undoes changes made to a task while an operation failed: the stored object keeps its identity. */
export function restoreTask(task: Task, before: Task): void {
  for (const field of Object.keys(task)) delete (task as unknown as Record<string, unknown>)[field];
  Object.assign(task, before);
}
/** Milliseconds a run has been working, including the current stretch. */
/** Whether the run's active time is growing now. */
export const activeTimeRunning = (run: Pick<Run, 'lastResumedAt' | 'status'>): boolean => Boolean(run.lastResumedAt) && (run.status === 'running' || run.status === 'waiting');
export function activeMs(run: Pick<Run, 'activeMs' | 'lastResumedAt' | 'status'>, current = Date.now()): number {
  return (run.activeMs ?? 0) + (activeTimeRunning(run) ? Math.max(0, current - Date.parse(run.lastResumedAt!)) : 0);
}
/** Adds the time since the run last resumed to its active time. */
export function accumulateTime(run: Run): void {
  if (run.lastResumedAt) run.activeMs = (run.activeMs ?? 0) + Math.max(0, Date.now() - Date.parse(run.lastResumedAt));
  delete run.lastResumedAt;
}
export const delay = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

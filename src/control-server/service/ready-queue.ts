import { ControlError, type Run, type Task } from '../types.js';
import { continuationOrder, ExecutionCapacityError, readyQueue } from './common.js';
import type { ControlContext } from './context.js';

export interface ReadyQueueDependencies {
  startTask(taskId: string): Run;
  startQueuedTask(taskId: string): Promise<Run>;
  /** Commits pending state changes and publishes them to clients at once; mark what was changed before. */
  publish(): void;
  /** A session operation of the task is in progress. */
  continuing(taskId: string): boolean;
  /** The task waits for a provider quota window. */
  usageWaiting(task: Task, current: number): boolean;
  /** When a task whose workspace failed may be tried again. */
  retryAt(taskId: string): number;
  runtimeError(error: unknown): void;
}

/** Starts ready tasks in queue order while capacity allows; blocked ones keep the reason they wait. */
export class ReadyQueueDispatcher {
  constructor(private readonly ctx: ControlContext, private readonly deps: ReadyQueueDependencies) {}

  tick(current: number): void {
    const { ctx, deps } = this, records = ctx.records;
    const changed: Task[] = [];
    // A task that left the ready queue loses its manual position, so returning puts it at the end.
    for (const task of records.tasks({ withField: 'queueOrder' })) if (task.status !== 'ready') { delete task.queueOrder; changed.push(task); }
    // A scheduled ready task waits for its time; a time already past (also after a restart) starts it now.
    const ready = records.tasks({ statuses: ['ready'], archived: false }).filter((item) => (!item.externalHistory || item.queuedContinuation) && !(item.scheduledAt && Date.parse(item.scheduledAt) > current) && !deps.usageWaiting(item, current));
    // A continuation that cannot start now for another reason stops holding a slot.
    for (const task of records.tasks({ withField: 'queuedContinuation' })) if (task.queuedContinuation?.awaitingSlot && !ready.includes(task)) { delete task.queuedContinuation.awaitingSlot; changed.push(task); }
    // Continuations go first: they reserve the slots they wait for, so a ready task cannot take one while their start is in progress.
    // The tasks that raise priorities are read only when a ready task waits to be ordered: most ticks have none.
    const plain = ready.filter((item) => !item.queuedContinuation);
    for (const task of [...ready.filter((item) => item.queuedContinuation).sort(continuationOrder), ...(plain.length ? readyQueue(plain, records.priorityTasks()) : [])]) {
      const queued = task.queuedContinuation;
      if (queued) {
        if (!queued.confirmationRequired && !deps.continuing(task.id) && ctx.state.settings.systemEnabled) {
          void deps.startQueuedTask(task.id).catch((error) => {
            if (!(error instanceof ControlError)) { deps.runtimeError(error); return; }
            const awaiting = error instanceof ExecutionCapacityError, current = task.queuedContinuation === queued && task.status === 'ready';
            if (current && (task.queueReason !== error.message || Boolean(queued.awaitingSlot) !== awaiting)) {
              task.queueReason = error.message;
              if (awaiting) queued.awaitingSlot = true; else delete queued.awaitingSlot;
              ctx.changed({ tasks: [task] });
            }
          });
        }
        continue;
      }
      // Preparing the workspace runs Git synchronously; a blocked one is not retried on every tick.
      if (deps.retryAt(task.id) > current) continue;
      const reason = task.queueReason;
      // Starting prepares the workspace synchronously, so clients first receive the task as it is (a just-created card).
      // Publishing commits the state first: the changes made so far are marked before it.
      if (changed.length) ctx.changed({ tasks: changed.splice(0) });
      deps.publish();
      try { deps.startTask(task.id); } catch (error) {
        if (error instanceof ControlError) { task.queueReason = error.message; if (reason !== error.message) changed.push(task); }
        else deps.runtimeError(error);
      }
    }
    if (changed.length) ctx.changed({ tasks: changed });
  }
}

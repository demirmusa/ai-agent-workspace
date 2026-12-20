import type { ControlStore } from '../../store.js';
import type { ControlState } from '../../types.js';

/**
 * Every task, run and question of a store, read through its records: memory holds only the working set
 * (work-records.ts), so the state arrays alone no longer list them all.
 */
export const everyRecord = (store: ControlStore): Pick<ControlState, 'tasks' | 'runs' | 'questions'> => ({ tasks: store.records.tasks(), runs: store.records.runs(), questions: store.records.questions() });

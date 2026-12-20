/**
 * Which records of the state changed, so that a save serializes only those records instead of the whole state on every
 * change. The broadcast does not read these marks: it sends what the save's commits changed (db/change-capture.ts).
 *
 * The service mutates its state in place and then calls `changed(change)` (or the store's `scheduleSave(change)`),
 * naming the records it changed in place. A record that appears, disappears or moves needs no mark: its consumers
 * compare the ids. A `full` change (rare: the records are not known, or clients need the whole journal) marks
 * everything, and the next save compares the whole state as before. Top-level values that are not collections are small and always compared.
 *
 * The store owns the one `StateChanges`; its consumer, the scheduled save, takes the marks gathered since it last looked.
 * Besides the marked records, each pass re-checks a rotating slice of the rest, so a mark that a code path forgot delays
 * a record by a few passes instead of losing it. In tests and with `AIWS_DEBUG_STATE_DIFF=1` the save also runs the full
 * comparison and reports every record the marks missed.
 */

/** State collections whose records have an `id`: stored one row per record and patched record by record. */
export const RECORD_COLLECTIONS = ['projects', 'tasks', 'runs', 'terminals', 'questions', 'agents', 'skills', 'workflows', 'plannerMessages', 'schedules'] as const;
export type RecordCollection = (typeof RECORD_COLLECTIONS)[number];
const recordCollections = new Set<string>(RECORD_COLLECTIONS);
export const isRecordCollection = (key: string): key is RecordCollection => recordCollections.has(key);

/** A record, or its id. */
export type RecordRef = string | { readonly id: string };
/**
 * What a mutation changed; every mutation names one. With `full` (which also sends the full journal to clients),
 * anything may have changed. Without it, only the records it lists changed in place; `{}` says that no record did (only the journal or
 * top-level values). Records that were added, removed or reordered need not be listed.
 *
 * A listed task stands for the task with its runs and questions, which code acting on a task usually changes together.
 */
export type StateChange = { readonly full?: boolean } & { readonly [K in RecordCollection]?: readonly RecordRef[] };

/** Every Nth record is re-checked in each pass whatever its marks, starting at a different offset every pass. */
export const SWEEP_SLICES = 32;

const NO_IDS: ReadonlySet<string> = new Set();
/** The records marked since a consumer last took its set. */
export class DirtyRecords {
  private everything: boolean;
  private readonly ids = new Map<string, Set<string>>();
  constructor(all = false) { this.everything = all; }
  /** Everything may have changed: compare the whole state. */
  get all(): boolean { return this.everything; }
  add(change: StateChange): void {
    if (this.everything) return;
    if (change.full) { this.everything = true; this.ids.clear(); return; }
    for (const collection of RECORD_COLLECTIONS) {
      const refs = change[collection]; if (!refs?.length) continue;
      let ids = this.ids.get(collection); if (!ids) this.ids.set(collection, ids = new Set());
      for (const ref of refs) ids.add(typeof ref === 'string' ? ref : ref.id);
    }
  }
  /** The ids marked in one collection (empty when `all`). */
  marked(collection: RecordCollection): ReadonlySet<string> { return this.ids.get(collection) ?? NO_IDS; }
  /** Whether the record must be serialized again; `taskId` is the task a run or question belongs to. */
  has(collection: string, id: string, taskId?: unknown): boolean {
    if (this.everything || this.ids.get(collection)?.has(id)) return true;
    return typeof taskId === 'string' && (collection === 'runs' || collection === 'questions') && Boolean(this.ids.get('tasks')?.has(taskId));
  }
}

/** One consumer's view of the change journal. */
export class ChangeConsumer {
  /** The first pass compares everything: nothing is known about what was there before. */
  private pending = new DirtyRecords(true);
  mark(change: StateChange): void { this.pending.add(change); }
  /** The marks gathered so far, without taking them. */
  peek(): DirtyRecords { return this.pending; }
  /** The marks gathered since the previous call; the consumer starts a new set. */
  take(): DirtyRecords { const taken = this.pending; this.pending = new DirtyRecords(); return taken; }
}

/** Whether the record at `position` belongs to the slice the pass re-checks without a mark. */
export const swept = (position: number, pass: number): boolean => (position + pass) % SWEEP_SLICES === 0;

/** The change journal of one state: marks go to every consumer. */
export class StateChanges {
  private readonly consumers: ChangeConsumer[] = [];
  /** A new consumer; its first set marks everything. */
  consumer(): ChangeConsumer { const consumer = new ChangeConsumer(); this.consumers.push(consumer); return consumer; }
  /** Records a change for every consumer. */
  mark(change: StateChange): void { for (const consumer of this.consumers) consumer.mark(change); }
}

/** Whether consumers check the marks against a full comparison: in tests and with `AIWS_DEBUG_STATE_DIFF=1`. */
export const checkingStateChanges = (): boolean => process.env.AIWS_DEBUG_STATE_DIFF === '1' || Boolean(process.env.VITEST);

/** A record that changed although no mark named it: a `changed()` call is missing its ids. */
export class MissedChangeError extends Error {
  constructor(readonly where: 'save' | 'query', readonly collection: string, readonly id: string) {
    super(`State change check: ${collection} record ${id} changed without a mark before the ${where}. Name it in the changed() call of the code that changed it.`);
    this.name = 'MissedChangeError';
  }
}
let missedChangeHandler: ((error: MissedChangeError) => void) | undefined;
/** Replaces the report of a missed mark (tests of the check itself); without a handler the default report applies again. */
export function onMissedChange(handler?: (error: MissedChangeError) => void): void { missedChangeHandler = handler; }
/**
 * Reports a missed mark. The caller has already used the full result, so nothing is lost; the report is written to stderr
 * and, under Vitest, thrown outside the current call stack so that the test run fails.
 */
export function reportMissedChange(error: MissedChangeError): void {
  if (missedChangeHandler) { missedChangeHandler(error); return; }
  process.stderr.write(`AIWS: ${error.message}\n`);
  if (process.env.VITEST) setImmediate(() => { throw error; });
}

import type { ControlStore } from '../store.js';
import type { ServiceMetrics } from '../metrics.js';
import type { ControlState, TaskMessage } from '../types.js';
import type { StateChange } from '../state-changes.js';
import { CapturedChanges, type BroadcastChanges, type CapturedKind } from '../db/change-capture.js';
import { JOURNAL_DELTA, type JournalEntries, type JournalKind } from '../store-journal.js';
import { activeMs, activeTimeRunning, runEnded } from './common.js';
import type { RecordViews } from './state-view.js';

export type ChangeEmitter = (event: 'change' | 'update' | 'terminal', ...args: unknown[]) => void;

/**
 * A run's PTY output goes to clients at most about once per interval: the first chunk after a quiet interval on the next
 * turn of the event loop, so an echo is not held back by a timer, and what follows within the interval in one message.
 * The PTY host batches the same way. A timer alone delayed every echo: Windows wakes timers in steps of about 15.6 ms,
 * so a 16 ms timer fired 16-31 ms later (see "Terminal input latency" in wiki/Development.md).
 */
const TERMINAL_INTERVAL_MS = 16;

/**
 * Persists state changes in the background and publishes them to clients: the compact
 * state at most once per frame interval, journal deltas, run output and PTY chunks.
 *
 * Each broadcast first commits the pending save and then sends the records those commits changed (db/change-capture.ts),
 * whatever code wrote them: the view holds the live state, and changed tasks, runs and questions outside it go along
 * (`records`), so a client that loaded them keeps them current. A commit outside a broadcast (a save retried after a failure, a sweep that found an unmarked
 * change) schedules one; a save of terminal output goes out with the next broadcast. Records the tables refused are
 * sent from memory with every broadcast until they are stored.
 *
 * The journal is not in memory: the store hands each appended entry over (store-journal.ts), and only the entries
 * since the previous broadcast are kept, to go out as its delta. Every broadcast carries the journal cursor it reaches,
 * which the event stream sends as the message's `id`: a client that reconnects with it receives what it missed.
 */
export class StateBroadcaster {
  private broadcastTimer: NodeJS.Timeout | undefined;
  private outputTimer: NodeJS.Timeout | undefined;
  private terminalTimer: NodeJS.Timeout | undefined;
  private terminalImmediate: NodeJS.Immediate | undefined;
  private fullBroadcast = false;
  private lastBroadcast = 0;
  /** Entries appended since the previous broadcast; `overflow` once they were too many to send as a delta. */
  private unpublished: JournalEntries = { events: [], messages: [] };
  private unpublishedCharacters = 0;
  private overflow = false;
  /** Tasks whose journal summary (`task.journal` in the state view) changed since the previous state broadcast. */
  private readonly touched = new Set<string>();
  private terminalPending = new Map<string, { offset: number; data: string }>();
  /** When each run's output last went out, for runs that sent within the last interval. */
  private terminalSent = new Map<string, number>();
  private closed = false;
  /** Grows with every change and across restarts, so clients can tell which of two state copies is newer. */
  private changes = Date.now();
  /** The records committed since the previous broadcast; the patch sends those. */
  private captured = new CapturedChanges();
  private broadcasting = false;

  constructor(private readonly store: ControlStore, private readonly emit: ChangeEmitter, private readonly view: (includeJournal: boolean) => ControlState, private readonly metrics?: ServiceMetrics,
    /** The views of changed tasks, runs and questions that the (live) view does not hold. */
    private readonly records: (ids: Record<'tasks' | 'runs' | 'questions', Iterable<string>>) => RecordViews = () => ({})) {
    store.journal.onAppend((kind, entry) => this.journaled(kind, entry));
    store.onCommit((changes, terminal) => { this.captured.merge(changes); if (!terminal && !this.broadcasting) this.schedule(); });
  }

  /**
   * Persist in the background and publish at most once per frame interval. Clients
   * receive the compact state plus only the journal entries they have not seen yet.
   * `change` names the records that changed (see `StateChange`); without it, anything may have.
   */
  changed(change?: StateChange): void {
    this.changes++;
    this.store.scheduleSave(change);
    if (change?.full) this.fullBroadcast = true;
    this.schedule();
  }
  private schedule(): void {
    if (this.broadcastTimer || this.closed) return;
    // Leading edge: an isolated change goes out on the next turn (batching this turn's
    // mutations); bursts are throttled to one broadcast per 40 ms.
    const wait = Math.max(0, this.lastBroadcast + 40 - Date.now());
    this.broadcastTimer = setTimeout(() => { this.broadcastTimer = undefined; if (!this.closed) this.broadcast(); }, wait);
  }
  /**
   * Publishes a scheduled broadcast now. Callers about to block the event loop (synchronous Git work)
   * use it so clients see the current state, such as a just-created task, before the work starts.
   */
  flush(): void {
    if (!this.broadcastTimer || this.closed) return;
    clearTimeout(this.broadcastTimer); this.broadcastTimer = undefined; this.broadcast();
  }
  /** The revision of the state as it is right now. */
  get revision(): number { return this.changes; }
  /** Keeps an appended entry for the next delta. */
  private journaled(kind: JournalKind, entry: JournalEntries[JournalKind][number]): void {
    if (entry.taskId) this.touched.add(entry.taskId);
    if (this.overflow) return;
    const entries = this.unpublished[kind] as Array<typeof entry>;
    entries.push(entry); this.unpublishedCharacters += ((entry as TaskMessage).text ?? (entry as { message?: string }).message ?? '').length;
    if (entries.length > JOURNAL_DELTA.entries || this.unpublishedCharacters > JOURNAL_DELTA.characters) { this.markPublished(); this.overflow = true; }
  }
  /** Run output is published at most once a second, unless a state broadcast carries it first. */
  scheduleOutput(): void {
    if (!this.outputTimer) this.outputTimer = setTimeout(() => { this.outputTimer = undefined; if (!this.closed) this.publishOutput(); }, 1000);
  }
  /** A small run change (such as terminal dimensions) that clients apply at once. */
  updateRun(run: Record<string, unknown> & { id: string }): void { this.emit('update', { events: [], messages: [], runs: [run], tasks: [] }); }
  /** PTY chunks are batched per run (see TERMINAL_INTERVAL_MS) and carry their offset, so clients can join a live stream exactly. */
  terminal(runId: string, offset: number, data: string): void {
    this.metrics?.terminalBytes.add(Buffer.byteLength(data));
    const pending = this.terminalPending.get(runId);
    if (pending && pending.offset + pending.data.length === offset && pending.data.length < 256_000) pending.data += data;
    else { if (pending) this.emit('terminal', { runId, offset: pending.offset, data: pending.data }); this.terminalPending.set(runId, { offset, data }); }
    if (this.closed) return;
    const sent = this.terminalSent.get(runId);
    if (sent === undefined || performance.now() - sent >= TERMINAL_INTERVAL_MS) this.terminalImmediate ??= setImmediate(() => { this.terminalImmediate = undefined; this.publishTerminal(); });
    else this.terminalTimer ??= setTimeout(() => { this.terminalTimer = undefined; this.publishTerminal(); }, TERMINAL_INTERVAL_MS);
  }
  close(): void {
    this.closed = true;
    for (const timer of [this.outputTimer, this.broadcastTimer, this.terminalTimer]) if (timer) clearTimeout(timer);
    if (this.terminalImmediate) clearImmediate(this.terminalImmediate);
  }
  /** Sends every pending chunk, a busy run's included (it only merges less), and notes when each run's output went out. */
  private publishTerminal(): void {
    const current = performance.now();
    for (const [id, sent] of this.terminalSent) if (current - sent >= TERMINAL_INTERVAL_MS) this.terminalSent.delete(id);
    for (const [id, chunk] of this.terminalPending) { this.emit('terminal', { runId: id, offset: chunk.offset, data: chunk.data }); this.terminalSent.set(id, current); }
    this.terminalPending.clear();
  }
  /**
   * Its duration covers building the state view and what the listeners do with it (the server's patch and send). Listeners
   * receive the view, the journal delta (absent when the view carries the newest page of the journal instead), the
   * records changed since the previous broadcast and the journal cursor the broadcast reaches.
   */
  private broadcast(): void {
    const started = performance.now();
    this.lastBroadcast = Date.now();
    this.broadcasting = true;
    try { this.store.commitPending(); } finally { this.broadcasting = false; }
    const refreshed = new Map<CapturedKind, Set<string>>([['runs', new Set(this.store.records.runs({ unfinished: true }).filter(activeTimeRunning).map((run) => run.id))], ['tasks', new Set(this.touched)]]);
    for (const [kind, ids] of this.store.refusedIds()) { const set = refreshed.get(kind as CapturedKind) ?? new Set(); for (const id of ids) set.add(id); refreshed.set(kind as CapturedKind, set); }
    // A task's view sums its runs' usage (state-view.ts taskRunUsage): a changed run changes its task's view.
    const changedRuns = this.captured.of('runs');
    if (changedRuns.size) { const tasks = refreshed.get('tasks')!; for (const run of this.store.records.runs({ ids: [...changedRuns.keys()] })) if (run.taskId) tasks.add(run.taskId); }
    const changes: BroadcastChanges = { captured: this.captured, refreshed };
    this.captured = new CapturedChanges(); this.touched.clear();
    const delta = this.fullBroadcast ? null : this.journalDelta();
    this.fullBroadcast = false; this.markPublished();
    const cursor = this.store.journal.cursor();
    const changedIds = (kind: CapturedKind): Set<string> => new Set([...changes.captured.of(kind).keys(), ...(refreshed.get(kind) ?? [])]);
    const records = this.records({ tasks: changedIds('tasks'), runs: changedIds('runs'), questions: changedIds('questions') });
    if (delta) this.emit('change', this.view(false), delta, changes, cursor, records); else this.emit('change', this.view(true), undefined, changes, cursor, records);
    this.metrics?.broadcasts.record(performance.now() - started);
  }
  /** Entries journaled so far count as delivered; clients load the newest page with the full state. */
  markPublished(): void { this.unpublished = { events: [], messages: [] }; this.unpublishedCharacters = 0; this.overflow = false; }
  /** Unpublished journal entries, or null when they were too many and a client must reload the newest page. */
  private journalDelta(): JournalEntries | null { return this.overflow ? null : this.unpublished; }
  private publishOutput(): void {
    if (this.broadcastTimer) return; // A state broadcast with the same entries is due.
    const delta = this.journalDelta();
    if (!delta) { this.changed({ full: true }); return; }
    const current = Date.now();
    const runs = this.store.records.runs({ unfinished: true }).map((run) => ({ id: run.id, status: run.status, executionInfo: run.executionInfo, lastActivityAt: run.lastActivityAt, activeMs: activeMs(run, current) }));
    // The summaries of the tasks these entries belong to; the next state broadcast carries them in its patch as well.
    const tasks = [...this.touched].flatMap((id) => { const journal = this.store.journal.summary(id); return journal ? [{ id, journal }] : []; });
    this.markPublished();
    this.emit('update', { ...delta, runs, tasks }, this.store.journal.cursor());
  }
}

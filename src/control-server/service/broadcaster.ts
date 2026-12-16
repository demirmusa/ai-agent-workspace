import type { ControlStore } from '../store.js';
import type { ServiceMetrics } from '../metrics.js';
import type { ControlEvent, ControlState, TaskMessage } from '../types.js';
import type { ChangeConsumer, StateChange } from '../state-changes.js';
import { activeMs, runEnded } from './common.js';
import { timedRecords } from './state-view.js';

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
 */
export class StateBroadcaster {
  private broadcastTimer: NodeJS.Timeout | undefined;
  private outputTimer: NodeJS.Timeout | undefined;
  private terminalTimer: NodeJS.Timeout | undefined;
  private terminalImmediate: NodeJS.Immediate | undefined;
  private fullBroadcast = false;
  private lastBroadcast = 0;
  private publishedEventId: string | undefined;
  private publishedMessageId: string | undefined;
  private terminalPending = new Map<string, { offset: number; data: string }>();
  /** When each run's output last went out, for runs that sent within the last interval. */
  private terminalSent = new Map<string, number>();
  private closed = false;
  /** Grows with every change and across restarts, so clients can tell which of two state copies is newer. */
  private changes = Date.now();
  /** The records changed since the previous broadcast; the patch serializes only those. */
  private readonly marks: ChangeConsumer;

  constructor(private readonly store: ControlStore, private readonly emit: ChangeEmitter, private readonly view: (includeJournal: boolean) => ControlState, private readonly metrics?: ServiceMetrics) {
    this.marks = store.changes.consumer(); this.markPublished();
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
  /** Run output is published at most once a second, unless a state broadcast carries it first. */
  scheduleOutput(): void {
    if (!this.outputTimer) this.outputTimer = setTimeout(() => { this.outputTimer = undefined; if (!this.closed) this.publishOutput(); }, 1000);
  }
  /** A small run change (such as terminal dimensions) that clients apply at once. */
  updateRun(run: Record<string, unknown> & { id: string }): void { this.emit('update', { events: [], messages: [], runs: [run] }); }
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
   * receive the view, the journal delta (absent when the view carries the journal) and the records changed since the previous broadcast.
   */
  private broadcast(): void {
    const started = performance.now();
    this.lastBroadcast = Date.now();
    const delta = this.fullBroadcast ? null : this.journalDelta(), dirty = this.marks.take();
    dirty.add(timedRecords(this.store.state));
    this.fullBroadcast = false; this.markPublished();
    if (delta) this.emit('change', this.view(false), delta, dirty); else this.emit('change', this.view(true), undefined, dirty);
    this.metrics?.broadcasts.record(performance.now() - started);
  }
  /** Entries journaled so far count as delivered; clients load them with the full state. */
  markPublished(): void { this.publishedEventId = this.store.state.events.at(-1)?.id; this.publishedMessageId = this.store.state.messages.at(-1)?.id; }
  /** Unpublished journal entries, or null when a client must reload the full journal. */
  private journalDelta(): { events: ControlEvent[]; messages: TaskMessage[] } | null {
    const since = <T extends { id: string; text?: string; message?: string }>(entries: T[], published: string | undefined): T[] | null => {
      if (!published) return entries.length > 2000 ? null : entries.slice();
      let characters = 0;
      for (let index = entries.length - 1; index >= 0; index--) {
        if (entries[index]!.id === published) return entries.slice(index + 1);
        characters += (entries[index]!.text ?? entries[index]!.message ?? '').length;
        if (entries.length - index > 2000 || characters > 2_000_000) return null;
      }
      return null;
    };
    const events = since(this.store.state.events, this.publishedEventId), messages = since(this.store.state.messages, this.publishedMessageId);
    return events && messages ? { events, messages } : null;
  }
  private publishOutput(): void {
    if (this.broadcastTimer) return; // A state broadcast with the same entries is due.
    const delta = this.journalDelta();
    if (!delta) { this.changed({ full: true }); return; }
    const current = Date.now();
    const runs = this.store.state.runs.filter((run) => !runEnded(run)).map((run) => ({ id: run.id, status: run.status, executionInfo: run.executionInfo, lastActivityAt: run.lastActivityAt, activeMs: activeMs(run, current) }));
    this.markPublished();
    this.emit('update', { ...delta, runs });
  }
}

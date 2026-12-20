/**
 * The event journal and the task messages as the store keeps them: in the database (db/journal.ts), not in memory.
 *
 * An entry gets its `seq` (the journal's cursor) when it is appended and waits in memory only until the next write,
 * which the store's save does in its transaction, or until a read: every read writes the waiting entries first, so a
 * page always holds everything appended before it. Listeners (the broadcaster) receive each entry as it is appended,
 * with its `seq`, so live clients get it without a read. The state view requests summaries only for the tasks it shows.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { taskJournalCounts, type Journal, type JournalPage, type JournalQuery } from './db/journal.js';
import type { Repositories } from './db/repositories.js';
import { transaction } from './db/records.js';
import { BATCH } from './db/work-queries.js';
import type { ControlEvent, TaskJournalSummary, TaskMessage } from './types.js';

/** Events each task summary keeps: enough for a board card's latest activity line. */
export const TASK_JOURNAL_EVENTS = 3;
/** The newest entries of each journal a state view carries (`GET /api/state`, the event stream's full state). */
export const JOURNAL_PAGE = 200;
/**
 * The most entries one read of a task's or a run's whole journal returns, the newest kept: as many as the service kept
 * in memory before the journal moved to disk, so such a read returns what it always did.
 */
export const JOURNAL_READ_LIMIT = { events: 20_000, messages: 10_000 } as const;
/**
 * Entries one live delta carries at most: the event stream's broadcasts and what a reconnecting client missed. Past
 * them, clients reload the newest page with a full state instead.
 */
export const JOURNAL_DELTA = { entries: 2000, characters: 2_000_000 } as const;
/** A cursor as the event stream's `id`: `<epoch>.<events>.<messages>`. */
export const formatJournalCursor = (cursor: JournalCursor): string => `${cursor.epoch}.${cursor.events}.${cursor.messages}`;
/** A cursor a client sent back (`Last-Event-ID`); undefined for anything else. */
export function parseJournalCursor(text: string | string[] | undefined): JournalCursor | undefined {
  const match = typeof text === 'string' ? /^([0-9a-f]{1,32})\.(\d{1,15})\.(\d{1,15})$/.exec(text.trim()) : null;
  return match ? { epoch: match[1]!, events: Number(match[2]), messages: Number(match[3]) } : undefined;
}
/** Whose journal: a task's or a run's. */
export type JournalOwner = { taskId: string } | { runId: string };
/**
 * The highest `seq` of each journal: what a client has seen (the event stream's `id`). `epoch` names the service process
 * that gave it: entries get their `seq` before they are written, so after a crash a new process can give the same `seq`
 * to other entries, and a cursor of another process is never resumed.
 */
export interface JournalCursor { epoch: string; events: number; messages: number }
export interface JournalEntries { events: ControlEvent[]; messages: TaskMessage[] }
export type JournalKind = keyof JournalEntries;
/** Receives every appended entry with its `seq`. */
export type JournalListener = (kind: JournalKind, entry: ControlEvent | TaskMessage, seq: number) => void;
/** An entry the tables refused (see `write`): it stays waiting and is written again with the next write. */
export interface RefusedEntry { what: string; error: Error }

interface Waiting<T> { seq: number; entry: T }

export class StoreJournal {
  private readonly output;
  private readonly waiting: { events: Array<Waiting<ControlEvent>>; messages: Array<Waiting<TaskMessage>> } = { events: [], messages: [] };
  private readonly last: JournalCursor;
  /** The waiting entries as they were before the open transaction's `write`, put back if that transaction rolls back. */
  private undo: { events: Array<Waiting<ControlEvent>>; messages: Array<Waiting<TaskMessage>> } | undefined;
  /** Deleted tasks whose stored journal the next save deletes, in the transaction that deletes the tasks. */
  private readonly deleting = new Set<string>();
  private deleted: string[] = [];
  /** At most a page of summaries, including misses. Only hot entries are updated as events arrive. */
  private readonly summaries = new Map<string, TaskJournalSummary | undefined>();
  private readonly listeners = new Set<JournalListener>();
  /** `open` tells whether the store's database is still open: once it is closed, reads find nothing and nothing is written. */
  constructor(private readonly db: DatabaseSync, private readonly tables: Repositories, private readonly refused: (entries: RefusedEntry[]) => void, private readonly open: () => boolean) {
    this.last = { epoch: randomUUID().replace(/-/g, ''), events: tables.events.last(), messages: tables.messages.last() };
    this.output = db.prepare(`SELECT task_id, created_at, message FROM events WHERE run_id = ? AND type = 'stdout'
      AND seq > COALESCE((SELECT seq FROM events WHERE run_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?), 0)
      ORDER BY seq DESC`);
  }

  /** Appends an event; returns its `seq`. */
  appendEvent(entry: ControlEvent): number {
    const seq = ++this.last.events;
    this.waiting.events.push({ seq, entry });
    if (entry.taskId && this.summaries.has(entry.taskId)) {
      const prior = this.summaries.get(entry.taskId);
      this.summaries.set(entry.taskId, { messages: prior?.messages ?? 0, events: [...prior?.events ?? [], entry].slice(-TASK_JOURNAL_EVENTS) });
    }
    for (const listener of this.listeners) listener('events', entry, seq);
    return seq;
  }
  /** Appends a task message; returns its `seq`. */
  appendMessage(entry: TaskMessage): number {
    const seq = ++this.last.messages;
    this.waiting.messages.push({ seq, entry });
    if (this.summaries.has(entry.taskId)) {
      const prior = this.summaries.get(entry.taskId);
      this.summaries.set(entry.taskId, { messages: (prior?.messages ?? 0) + 1, events: prior?.events ?? [] });
    }
    for (const listener of this.listeners) listener('messages', entry, seq);
    return seq;
  }
  onAppend(listener: JournalListener): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  /** The highest `seq` of each journal. */
  cursor(): JournalCursor { return { ...this.last }; }
  /** Whether entries wait to be written. */
  get pending(): boolean { return this.waiting.events.length > 0 || this.waiting.messages.length > 0; }
  /** Whether deleted tasks wait for the save that deletes their stored journal with them (`write(true)`). */
  get deletesPending(): boolean { return this.deleting.size > 0; }

  /**
   * Inside the caller's transaction: writes the waiting entries at their `seq`. Each is written on its own savepoint, so
   * one the tables refuse (a value the mapping cannot hold) is undone alone, stays waiting and is reported; the others,
   * and the rest of the transaction, are written. With `deletes` (the store's save, which deletes the tasks in the same
   * transaction) it also deletes the stored journal of deleted tasks. The caller ends the transaction with `committed`
   * or `rolledBack`, so nothing is lost when it does not commit.
   */
  write(deletes = false): void {
    this.undo ??= { events: [...this.waiting.events], messages: [...this.waiting.messages] };
    if (deletes) for (const taskId of this.deleting) { this.tables.events.deleteTask(taskId); this.tables.messages.deleteTask(taskId); this.deleted.push(taskId); }
    const refused: RefusedEntry[] = [];
    const flush = <T extends ControlEvent | TaskMessage>(journal: Journal<T>, entries: Array<Waiting<T>>, what: string): Array<Waiting<T>> => entries.filter(({ seq, entry }) => {
      const error = this.tables.isolated(() => journal.append(entry, seq));
      if (error) {
        if (entry.taskId) this.summaries.delete(entry.taskId);
        refused.push({ what: `${what} ${entry.id}`, error });
      }
      return error !== undefined;
    });
    this.waiting.events = flush(this.tables.events, this.waiting.events, 'journal event');
    this.waiting.messages = flush(this.tables.messages, this.waiting.messages, 'task message');
    if (refused.length) this.refused(refused);
  }
  /** The transaction of `write` committed. */
  committed(): void { this.undo = undefined; for (const taskId of this.deleted) this.deleting.delete(taskId); this.deleted = []; }
  /** The transaction of `write` rolled back: what it wrote waits again (with what was appended since), in `seq` order. */
  rolledBack(): void {
    const undo = this.undo;
    this.undo = undefined; this.deleted = [];
    if (!undo) return;
    this.summaries.clear();
    const merge = <T>(before: Array<Waiting<T>>, now: Array<Waiting<T>>): Array<Waiting<T>> => {
      const seqs = new Set(now.map((item) => item.seq));
      return [...before.filter((item) => !seqs.has(item.seq)), ...now].sort((a, b) => a.seq - b.seq);
    };
    // Entries of tasks deleted meanwhile stay out.
    const kept = ({ entry }: Waiting<ControlEvent | TaskMessage>): boolean => !entry.taskId || !this.deleting.has(entry.taskId);
    this.waiting.events = merge(undo.events, this.waiting.events).filter(kept);
    this.waiting.messages = merge(undo.messages, this.waiting.messages).filter(kept);
  }
  /**
   * Writes the waiting entries now, in their own transaction. Inside another transaction it writes nothing: only the
   * store's saves write the journal into a transaction, because only they end it with `committed` or `rolledBack`.
   */
  flush(): void {
    if (!this.pending || !this.open() || this.db.isTransaction) return;
    try { transaction(this.db, () => this.write()); } catch (error) { this.rolledBack(); throw error; }
    this.committed();
  }

  /** Newest stdout within the same event window as eventsOf. Stop before decoding older rows or event data. */
  runOutput(runId: string, characters: number): Pick<ControlEvent, 'createdAt' | 'message'>[] {
    this.flush();
    const chunks: Pick<ControlEvent, 'createdAt' | 'message'>[] = [];
    if (!this.open()) return chunks;
    for (const row of this.output.iterate(runId, runId, JOURNAL_READ_LIMIT.events)) {
      if (row.task_id && this.deleting.has(String(row.task_id))) continue;
      const message = String(row.message);
      if (message.length > characters) break;
      characters -= message.length;
      chunks.push({ createdAt: String(row.created_at), message });
    }
    return chunks.reverse();
  }
  /** The newest events that match, oldest first; see `JournalQuery`. */
  events(query: JournalQuery): JournalPage<ControlEvent> { this.flush(); return this.open() ? this.live(this.tables.events.page(query)) : { items: [], nextCursor: null }; }
  /** The newest task messages that match, oldest first (`projectId` and `types` are for events only). */
  messages(query: Omit<JournalQuery, 'projectId' | 'types'>): JournalPage<TaskMessage> { this.flush(); return this.open() ? this.live(this.tables.messages.page(query)) : { items: [], nextCursor: null }; }
  /** Leaves out the stored entries of deleted tasks whose save has not run yet. Reads never run inside a transaction (see `flush`). */
  private live<T extends ControlEvent | TaskMessage>(page: JournalPage<T>): JournalPage<T> {
    return this.deleting.size ? { ...page, items: page.items.filter((item) => !item.taskId || !this.deleting.has(item.taskId)) } : page;
  }
  /** A task's or a run's events, oldest first (at most JOURNAL_READ_LIMIT); `types` keeps only those types. */
  eventsOf(owner: JournalOwner, types?: readonly string[], limit: number = JOURNAL_READ_LIMIT.events): ControlEvent[] { return this.events({ ...owner, ...(types ? { types } : {}), limit }).items; }
  /** A task's or a run's messages, oldest first (at most JOURNAL_READ_LIMIT). */
  messagesOf(owner: JournalOwner): TaskMessage[] { return this.messages({ ...owner, limit: JOURNAL_READ_LIMIT.messages }).items; }
  /** The newest page of each journal, as a state view carries it. */
  newest(limit = JOURNAL_PAGE): JournalEntries { return { events: this.events({ limit }).items, messages: this.messages({ limit }).items }; }
  /**
   * The entries after a cursor, oldest first, with the cursor they reach; null when the cursor is not one this journal
   * gave or more than `limit` entries of a journal follow it (the client then reloads the newest page).
   */
  since(cursor: JournalCursor, limit: number): { entries: JournalEntries; cursor: JournalCursor } | null {
    if (!this.open() || cursor.epoch !== this.last.epoch || cursor.events > this.last.events || cursor.messages > this.last.messages || cursor.events < 0 || cursor.messages < 0) return null;
    this.flush();
    const events = this.tables.events.since(cursor.events, limit), messages = this.tables.messages.since(cursor.messages, limit);
    if (!events || !messages) return null;
    const kept = (item: ControlEvent | TaskMessage): boolean => !item.taskId || !this.deleting.has(item.taskId);
    return { entries: { events: events.map((item) => item.entry).filter(kept), messages: messages.map((item) => item.entry).filter(kept) }, cursor: this.cursor() };
  }

  /** Only the requested summaries. A full export cannot displace the live page. */
  summariesFor(taskIds: readonly string[]): Map<string, TaskJournalSummary> {
    const result = new Map<string, TaskJournalSummary>(), missing = new Set<string>();
    if (!this.open()) return result;
    for (const id of taskIds) {
      if (this.deleting.has(id)) continue;
      if (!this.summaries.has(id)) missing.add(id);
      else { const summary = this.summaries.get(id); if (summary) result.set(id, summary); }
    }
    if (!missing.size) return result;
    this.flush();
    const ids = [...missing];
    for (let start = 0; start < ids.length; start += BATCH) {
      const batch = ids.slice(start, start + BATCH);
      const counts = taskJournalCounts(this.db, this.tables.events, batch, TASK_JOURNAL_EVENTS);
      for (const id of batch) {
        const summary = counts.get(id);
        if (summary) result.set(id, summary);
        if (taskIds.length > JOURNAL_PAGE || this.pending || this.db.isTransaction) continue;
        if (this.summaries.size >= JOURNAL_PAGE) this.summaries.delete(this.summaries.keys().next().value!);
        this.summaries.set(id, summary);
      }
    }
    return result;
  }
  /**
   * Deletes the journal of deleted tasks: what waits at once, what is stored with the save that deletes the tasks (the
   * same transaction, so a crash between them cannot leave a task without its journal).
   */
  deleteTasks(taskIds: ReadonlySet<string>): void {
    const kept = ({ entry }: Waiting<ControlEvent | TaskMessage>): boolean => !entry.taskId || !taskIds.has(entry.taskId);
    this.waiting.events = this.waiting.events.filter(kept); this.waiting.messages = this.waiting.messages.filter(kept);
    for (const taskId of taskIds) { this.summaries.delete(taskId); this.deleting.add(taskId); }
  }
  /** The retention of the event journal: keeps the newest `count` events. */
  keepNewestEvents(count: number): void {
    this.flush();
    if (!this.open()) return;
    // An earlier batch may have committed even if a later one fails.
    let changed = true;
    try { changed = Boolean(this.tables.events.keepNewest(count)); }
    finally { if (changed) this.summaries.clear(); }
  }
}

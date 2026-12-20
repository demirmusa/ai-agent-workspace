/** The journals (events, task messages) and the audit log, read a page at a time by their `seq` cursor. */
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { AuditFilter, AuditRecord } from '../audit-log.js';
import type { ControlEvent, TaskJournalSummary, TaskMessage } from '../types.js';
import { AUDIT_ACTOR, audit, events, messages } from './codecs/journal.js';
import type { Aggregate, SqlValue } from './mapping.js';
import { likeText, parameters, Records } from './records.js';
import { AUDIT_CUTOFF_META } from './schema.js';
import { MetaValues } from './service-tables.js';

/** Let SQLite checkpoint between oversized retention batches on an imported journal. */
const RETENTION_BATCH = 8192;

/** A page of a journal, oldest first; `nextCursor` is the `before` of the next (older) page, null when none is left. */
export interface JournalPage<T> { items: T[]; nextCursor: number | null }
/**
 * Which entries a page holds: those of a task, a run or (events only) a project's events of some types, or all; older
 * than `before`. A page is the newest `limit` of them.
 */
export interface JournalQuery {
  taskId?: string; runId?: string; projectId?: string; types?: readonly string[]; before?: number; limit: number;
  /** A live task view can discard an old page and resume before the first entry it still holds. */
  beforeId?: string;
  /** Message journal only. */
  authorType?: TaskMessage['authorType'];
  /** A system message matching the exact text and run of this task's completion event. */
  completionId?: string;
}

/**
 * One journal on disk: entries are appended with the `seq` the store gave them (store.ts keeps the counter, so an entry
 * has its cursor before it is written) and read a page at a time by `seq`, through the `(task_id, seq)`,
 * `(run_id, seq)` and `(project_id, type, seq)` indexes.
 */
export class Journal<T extends ControlEvent | TaskMessage> {
  readonly records: Records<T>;
  private readonly lastSeq: StatementSync;
  constructor(private readonly db: DatabaseSync, aggregateOf: Aggregate<T>) {
    this.records = new Records(db, aggregateOf);
    // AUTOINCREMENT keeps the highest seq ever given in sqlite_sequence, so a seq is never given twice, not even after the newest entries were deleted.
    this.lastSeq = db.prepare(`SELECT MAX(COALESCE((SELECT seq FROM sqlite_sequence WHERE name = '${aggregateOf.root.name}'), 0), COALESCE((SELECT MAX(seq) FROM ${aggregateOf.root.name}), 0)) AS seq`);
  }
  /** The highest `seq` given so far. */
  last(): number { return Number((this.lastSeq.get() as { seq: number }).seq); }
  /** Writes one entry at its `seq`; an entry already stored (by id) is written again. */
  append(entry: T, seq?: number): void { this.records.put(entry, seq === undefined ? {} : { position: seq }); }
  /** The newest entries that match, oldest first. */
  page(query: JournalQuery): JournalPage<T> {
    const where: string[] = [], params: SqlValue[] = [];
    if (query.taskId !== undefined) { where.push('task_id = ?'); params.push(query.taskId); }
    if (query.runId !== undefined) { where.push('run_id = ?'); params.push(query.runId); }
    if (query.projectId !== undefined) { where.push('project_id = ?'); params.push(query.projectId); }
    if (query.types?.length) { where.push(`type IN (${parameters(query.types)})`); params.push(...query.types); }
    if (query.authorType) { where.push('author_type = ?'); params.push(query.authorType); }
    if (query.completionId) {
      where.push(`author_type = 'system' AND EXISTS (SELECT 1 FROM events e WHERE e.id = ? AND e.type = 'completed'
        AND e.task_id = messages.task_id AND e.run_id IS messages.run_id AND e.message = messages.text)`);
      params.push(query.completionId);
    }
    if (query.before !== undefined) { where.push('seq < ?'); params.push(query.before); }
    if (query.beforeId !== undefined && query.taskId !== undefined) {
      where.push(`seq < (SELECT seq FROM ${this.records.aggregate.root.name} WHERE id = ? AND task_id = ?)`);
      params.push(query.beforeId, query.taskId);
    }
    const limit = Math.max(1, Math.trunc(query.limit));
    const rows = this.records.query({ ...(where.length ? { where: where.join(' AND '), params } : {}), descending: true, limit: limit + 1 });
    const items = rows.slice(0, limit).reverse();
    return { items: items.map((item) => item.value), nextCursor: rows.length > limit ? items[0]!.order : null };
  }
  /** The entries after `seq`, oldest first, with their `seq`; null when there are more than `limit`. */
  since(seq: number, limit: number): Array<{ seq: number; entry: T }> | null {
    const rows = this.records.query({ where: 'seq > ?', params: [seq], limit: limit + 1 });
    return rows.length > limit ? null : rows.map((item) => ({ seq: item.order, entry: item.value }));
  }
  /** Deletes a task's entries, with the task. */
  deleteTask(taskId: string): number { return this.records.deleteWhere('task_id = ?', [taskId]); }
  /** Keeps only the newest `count` entries. */
  keepNewest(count: number): number {
    const table = this.records.aggregate.root.name, limit = Math.max(0, Math.trunc(count));
    // An unfiltered COUNT uses SQLite's compact index pages. Skip the ordered walk and write
    // transaction at startup when retention is already satisfied.
    if (this.records.count('', []) <= limit) return 0;
    const cutoff = this.db.prepare(`SELECT seq FROM ${table} ORDER BY seq DESC LIMIT 1 OFFSET ?`).get(limit)?.seq;
    if (typeof cutoff !== 'number') return 0;
    // A fixed cutoff keeps the newest entries safe across batches and gaps in seq. With no
    // outer transaction each batch commits independently and a retry resumes at the oldest row.
    let removed = 0;
    for (;;) {
      const n = this.records.deleteWhere(`seq IN (SELECT seq FROM ${table} WHERE seq <= ? ORDER BY seq LIMIT ?)`, [cutoff, RETENTION_BATCH]);
      removed += n;
      if (n < RETENTION_BATCH) return removed;
    }
  }
}
export const openEvents = (db: DatabaseSync): Journal<ControlEvent> => new Journal(db, events);
export const openMessages = (db: DatabaseSync): Journal<TaskMessage> => new Journal(db, messages);

/** One batch of visible tasks. The correlated limits walk only the newest events in each task's index range. */
export function taskJournalCounts(db: DatabaseSync, events: Journal<ControlEvent>, ids: readonly string[], count: number): Map<string, TaskJournalSummary> {
  const found = new Map<string, TaskJournalSummary>();
  const wanted = `WITH wanted(task) AS (VALUES ${ids.map(() => '(?)').join(', ')})`;
  const messages = db.prepare(`${wanted} SELECT task, (SELECT COUNT(*) FROM messages WHERE task_id = task) AS n FROM wanted`);
  for (const { task, n } of messages.iterate(...ids)) if (n) found.set(String(task), { messages: Number(n), events: [] });
  const rows = events.records.query({ where: `seq IN (${wanted} SELECT e.seq FROM wanted CROSS JOIN events e
    WHERE e.seq IN (SELECT seq FROM events WHERE task_id = task ORDER BY seq DESC LIMIT ?))`, params: [...ids, count] });
  for (const { value } of rows) {
    const task = value.taskId!, summary = found.get(task);
    if (summary) summary.events.push(value); else found.set(task, { messages: 0, events: [value] });
  }
  return found;
}


/**
 * The audit log's table (audit-log.ts owns its rules). Its triggers refuse every update and every delete of a record
 * that is not older than the retention cutoff `prune` writes to the meta value first.
 */
export class AuditTable {
  readonly records: Records<AuditRecord>;
  private readonly meta: MetaValues;
  constructor(db: DatabaseSync) { this.records = new Records(db, audit); this.meta = new MetaValues(db); }
  /** Appends a record and returns its `seq`. */
  append(record: AuditRecord): number {
    this.records.put(record);
    return this.records.query({ where: 'id = ?', params: [record.id] })[0]!.order;
  }
  /** The newest records that match, newest first. `text` searches the message, the actor's name, the type and the details' text. */
  query(filter: AuditFilter, limit: number): AuditRecord[] {
    const where: string[] = [], params: SqlValue[] = [];
    const add = (sql: string, ...values: SqlValue[]): void => { where.push(sql); params.push(...values); };
    if (filter.categories?.length) add(`category IN (${parameters(filter.categories)})`, ...filter.categories);
    if (filter.sources?.length) add(`source IN (${parameters(filter.sources)})`, ...filter.sources);
    if (filter.type) add("(type = ? OR type LIKE ? ESCAPE '\\')", filter.type, `${likeText(filter.type)}.%`);
    if (filter.actor) add(`${AUDIT_ACTOR} = ?`, filter.actor);
    if (filter.projectId) add('project_id = ?', filter.projectId);
    if (filter.teamId) add('team_id = ?', filter.teamId);
    if (filter.since) add('at >= ?', filter.since);
    if (filter.until) add('at < ?', filter.until);
    if (filter.before !== undefined) add('seq < ?', filter.before);
    if (filter.text) {
      const pattern = `%${likeText(filter.text)}%`;
      add("(message LIKE ? ESCAPE '\\' OR actor_name LIKE ? ESCAPE '\\' OR type LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM audit_details d WHERE d.audit_id = audit.id AND (d.text_value LIKE ? ESCAPE '\\' OR d.key LIKE ? ESCAPE '\\')))", pattern, pattern, pattern, pattern, pattern);
    }
    return this.records.query({ ...(where.length ? { where: where.join(' AND '), params } : {}), descending: true, limit }).map((item) => item.value);
  }
  /** Deletes the records older than `before` (an ISO time); the triggers let nothing newer go. */
  prune(before: string): number {
    this.meta.set(AUDIT_CUTOFF_META, before);
    return this.records.deleteWhere('at < ?', [before]);
  }
}

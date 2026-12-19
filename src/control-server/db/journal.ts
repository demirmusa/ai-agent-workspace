/** The journals (events, task messages) and the audit log, read a page at a time by their `seq` cursor. */
import type { DatabaseSync } from 'node:sqlite';
import type { AuditFilter, AuditRecord } from '../audit-log.js';
import type { ControlEvent, TaskMessage } from '../types.js';
import { AUDIT_ACTOR, audit, events, messages } from './codecs/journal.js';
import type { Aggregate, SqlValue } from './mapping.js';
import { likeText, Records } from './records.js';
import { AUDIT_CUTOFF_META } from './schema.js';
import { MetaValues } from './service-tables.js';

/** A page of a journal, oldest first; `nextCursor` is the `before` of the next (older) page, null when none is left. */
export interface JournalPage<T> { items: T[]; nextCursor: number | null }
/** Which entries a page holds: those of a task or a run (or all), older than `before`. */
export interface JournalQuery { taskId?: string; runId?: string; before?: number; limit: number }

export class Journal<T extends ControlEvent | TaskMessage> {
  readonly records: Records<T>;
  constructor(db: DatabaseSync, aggregateOf: Aggregate<T>) { this.records = new Records(db, aggregateOf); }
  /** Appends entries in order; an entry already stored (by id) is written again. */
  append(entries: readonly T[]): void { for (const entry of entries) this.records.put(entry); }
  /** The newest entries that match, oldest first. */
  page(query: JournalQuery): JournalPage<T> {
    const where: string[] = [], params: SqlValue[] = [];
    if (query.taskId !== undefined) { where.push('task_id = ?'); params.push(query.taskId); }
    if (query.runId !== undefined) { where.push('run_id = ?'); params.push(query.runId); }
    if (query.before !== undefined) { where.push('seq < ?'); params.push(query.before); }
    const limit = Math.max(1, Math.trunc(query.limit));
    const rows = this.records.query({ ...(where.length ? { where: where.join(' AND '), params } : {}), descending: true, limit: limit + 1 });
    const items = rows.slice(0, limit).reverse();
    return { items: items.map((item) => item.value), nextCursor: rows.length > limit ? items[0]!.order : null };
  }
  /** Deletes a task's entries, with the task. */
  deleteTask(taskId: string): number { return this.records.deleteWhere('task_id = ?', [taskId]); }
  /** Keeps only the newest `count` entries. */
  keepNewest(count: number): number {
    const table = this.records.aggregate.root.name;
    return this.records.deleteWhere(`seq <= (SELECT seq FROM ${table} ORDER BY seq DESC LIMIT 1 OFFSET ?)`, [Math.max(0, Math.trunc(count))]);
  }
}
export const openEvents = (db: DatabaseSync): Journal<ControlEvent> => new Journal(db, events);
export const openMessages = (db: DatabaseSync): Journal<TaskMessage> => new Journal(db, messages);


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
    if (filter.categories?.length) add(`category IN (${filter.categories.map(() => '?').join(', ')})`, ...filter.categories);
    if (filter.sources?.length) add(`source IN (${filter.sources.map(() => '?').join(', ')})`, ...filter.sources);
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

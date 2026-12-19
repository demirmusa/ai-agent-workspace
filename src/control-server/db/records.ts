/**
 * Reads and writes the records of one mapped aggregate (see mapping.ts). All SQL on the mapped tables is built here
 * from the mapping, so a record type's tables are named in one place.
 */
import { createHash } from 'node:crypto';
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import { decodeRecords, encodeRecord, groupRows, type Aggregate, type Encoded, type Row, type RowGroups, type SqlValue, type TablePlan } from './mapping.js';

/**
 * What a record's rows were when they were last written: one digest of its root row and one of each child table
 * subtree (64 bits each; '' for an empty subtree). Passed back to `put`, it skips the rows that did not change. The
 * store keeps one per record instead of a copy of the record.
 */
export type RecordDigest = readonly string[];
export interface StoredRecord<T> { key: string; /** Its `position`, or its `seq` in a journal. */ order: number; value: T }
export interface RecordQuery { where?: string; params?: SqlValue[]; descending?: boolean; limit?: number }

/** Child rows are read for at most this many parent keys per statement (SQLite's parameter limit is far above). */
const KEYS_PER_QUERY = 500;

function rowsDigest(hash: ReturnType<typeof createHash>, table: TablePlan, rows: readonly Row[]): void {
  for (const row of rows) for (const column of table.columns) {
    const value = row[column.name] ?? null;
    hash.update(value === null ? '\u0000z' : typeof value === 'number' ? `\u0000n${value}` : `\u0000s${value.length}:${value}`);
  }
  hash.update('\u0001');
}

export class Records<T> {
  private readonly statements = new Map<string, StatementSync>();
  /** The tables of each child subtree of the root, parents first. */
  private readonly subtrees: TablePlan[][];
  private readonly owner: string;
  /** The fields that hold the id of a row of another table (a foreign key), with that table. */
  private readonly referenceFields: Array<{ field: string; table: string }>;
  /** `filter` limits the records to rows of the root table it matches, for record types that share a table. */
  constructor(private readonly db: DatabaseSync, readonly aggregate: Aggregate<T>, private readonly filter?: string) {
    this.owner = aggregate.root.childKey[0]!.child;
    this.subtrees = aggregate.root.children.map((child) => aggregate.tables.filter((table) => { for (let item: TablePlan | undefined = table; item; item = item.parent) if (item === child) return true; return false; }));
    const { node, root } = aggregate, references = new Map(root.columns.filter((column) => column.references).map((column) => [column.name, column.references!]));
    this.referenceFields = node.kind === 'struct' ? node.fields.flatMap(([field, item]) => item.kind === 'scalar' && references.has(item.column) ? [{ field, table: references.get(item.column)! }] : []) : [];
  }
  /** The rows of other tables a record references (its foreign keys): it can be stored only while they exist. */
  parents(value: T): Array<{ table: string; key: string }> {
    const record = value as Record<string, unknown>;
    return this.referenceFields.flatMap(({ field, table }) => typeof record[field] === 'string' && record[field] ? [{ table, key: record[field] }] : []);
  }
  private statement(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) this.statements.set(sql, statement = this.db.prepare(sql));
    return statement;
  }
  private rows(sql: string, params: readonly SqlValue[] = []): Row[] { return this.statement(sql).all(...(params as SQLInputValue[])) as Row[]; }

  /** Every record in collection order. */
  all(): T[] { return this.query().map((item) => item.value); }
  get(key: string): T | undefined { return this.query({ where: `${this.aggregate.keyColumn} = ?`, params: [key] })[0]?.value; }
  keys(): string[] {
    const { root, keyColumn } = this.aggregate;
    return this.rows(`SELECT ${keyColumn} AS key FROM ${root.name}${this.filter ? ` WHERE ${this.filter}` : ''} ORDER BY ${root.orderBy.join(', ')}`).map((row) => row.key as string);
  }
  /** Records whose root row matches `where` (SQL on the root table's columns), in collection order or the reverse. */
  query(query: RecordQuery = {}): Array<StoredRecord<T>> {
    const { root, keyColumn, tables, order } = this.aggregate;
    const conditions = [query.where, this.filter].filter(Boolean).map((condition) => `(${condition})`);
    const roots = this.rows(`SELECT * FROM ${root.name}${conditions.length ? ` WHERE ${conditions.join(' AND ')}` : ''} ORDER BY ${root.orderBy.map((column) => `${column}${query.descending ? ' DESC' : ''}`).join(', ')}${query.limit !== undefined ? ` LIMIT ${Math.max(0, Math.trunc(query.limit))}` : ''}`, query.params);
    if (!roots.length) return [];
    const groups: RowGroups = new Map();
    // Every record's child rows at once: a whole table when every record is read, else by the records' keys.
    const everything = !conditions.length;
    const keys = roots.map((row) => row[keyColumn] as string);
    for (const table of tables) {
      if (table === root) continue;
      const orderBy = ` ORDER BY ${table.orderBy.join(', ')}`;
      if (everything) { groupRows(table, this.rows(`SELECT * FROM ${table.name}${orderBy}`), groups); continue; }
      const rows: Row[] = [];
      for (let start = 0; start < keys.length; start += KEYS_PER_QUERY) {
        const chunk = keys.slice(start, start + KEYS_PER_QUERY);
        rows.push(...this.rows(`SELECT * FROM ${table.name} WHERE ${this.owner} IN (${chunk.map(() => '?').join(', ')})${orderBy}`, chunk));
      }
      groupRows(table, rows, groups);
    }
    return decodeRecords(this.aggregate, roots, groups).map((item, index) => ({ ...item, order: roots[index]![order] as number }));
  }

  /**
   * Writes a record: its root row, then each child table subtree, replaced as a whole. With the digest of its last
   * write, rows that did not change are not written again. Returns the digest of this write. The caller holds the
   * transaction that groups records.
   */
  put(value: T, options: { key?: string; position?: number } = {}, previous?: RecordDigest): RecordDigest {
    const encoded = encodeRecord(this.aggregate, value, options);
    const { root, keyColumn } = this.aggregate, rootRow = encoded.get(root)![0]!, key = rootRow[keyColumn] as string;
    const digest = this.digest(encoded);
    if (previous?.[0] !== digest[0]) this.upsertRoot(rootRow);
    this.subtrees.forEach((tables, index) => {
      if (previous && previous[index + 1] === digest[index + 1]) return;
      for (const table of [...tables].reverse()) this.statement(`DELETE FROM ${table.name} WHERE ${this.owner} = ?`).run(key);
      for (const table of tables) for (const row of encoded.get(table) ?? []) this.insert(table, row);
    });
    return digest;
  }
  /** The digest `put` would return for a record, without writing it. */
  digestOf(value: T, options: { key?: string; position?: number } = {}): RecordDigest { return this.digest(encodeRecord(this.aggregate, value, options)); }
  private digest(encoded: Encoded): RecordDigest {
    const { root } = this.aggregate;
    const one = (tables: TablePlan[]): string => {
      if (tables.every((table) => !encoded.get(table)?.length)) return '';
      const hash = createHash('sha1'); for (const table of tables) rowsDigest(hash, table, encoded.get(table) ?? []);
      return hash.digest().subarray(0, 8).toString('base64');
    };
    return [one([root]), ...this.subtrees.map(one)];
  }
  /** Moves a stored record to another place in its collection (`position`). */
  move(key: string, position: number): void {
    const { root, keyColumn } = this.aggregate;
    this.statement(`UPDATE ${root.name} SET position = ? WHERE ${keyColumn} = ?`).run(position, key);
  }
  /** Deletes a record and its child rows (its own tables only; a foreign key cascades to records that belong to it). */
  delete(key: string): void {
    const { root, keyColumn } = this.aggregate;
    for (const tables of this.subtrees) for (const table of [...tables].reverse()) this.statement(`DELETE FROM ${table.name} WHERE ${this.owner} = ?`).run(key);
    this.statement(`DELETE FROM ${root.name} WHERE ${keyColumn} = ?`).run(key);
  }
  /** Deletes the records whose root row matches `where`, with their child rows; returns how many. */
  deleteWhere(where: string, params: readonly SqlValue[] = []): number {
    const { root, keyColumn } = this.aggregate, selected = `SELECT ${keyColumn} FROM ${root.name} WHERE ${where}`;
    for (const tables of this.subtrees) for (const table of [...tables].reverse()) this.statement(`DELETE FROM ${table.name} WHERE ${this.owner} IN (${selected})`).run(...(params as SQLInputValue[]));
    return Number(this.statement(`DELETE FROM ${root.name} WHERE ${where}`).run(...(params as SQLInputValue[])).changes);
  }
  private upsertRoot(row: Row): void {
    const { root, keyColumn, order } = this.aggregate;
    // A journal entry gets its seq on insert unless one is given (a migration keeps the old ones).
    const columns = root.columns.filter((column) => !(order === 'seq' && column.name === 'seq' && row.seq === null)).map((column) => column.name);
    const updates = columns.filter((column) => column !== keyColumn && column !== 'seq');
    this.statement(`INSERT INTO ${root.name} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) ON CONFLICT (${keyColumn}) DO ${updates.length ? `UPDATE SET ${updates.map((column) => `${column} = excluded.${column}`).join(', ')}` : 'NOTHING'}`)
      .run(...columns.map((column) => row[column] ?? null));
  }
  private insert(table: TablePlan, row: Row): void {
    const columns = table.columns.map((column) => column.name);
    this.statement(`INSERT INTO ${table.name} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...columns.map((column) => row[column] ?? null));
  }
}

/** A LIKE pattern (with `ESCAPE '\\'`) that matches `text` literally. */
export const likeText = (text: string): string => text.replace(/[\\%_]/g, (character) => `\\${character}`);

/** Runs `work` in one write transaction: everything or nothing is written. */
export function transaction<R>(db: DatabaseSync, work: () => R): R {
  db.exec('BEGIN IMMEDIATE');
  try { const result = work(); db.exec('COMMIT'); return result; }
  catch (error) { try { db.exec('ROLLBACK'); } catch { /* The transaction already ended. */ } throw error; }
}

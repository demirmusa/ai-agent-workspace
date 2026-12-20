/**
 * Reads and writes the records of one mapped aggregate (see mapping.ts). All SQL on the mapped tables is built here
 * from the mapping, so a record type's tables are named in one place.
 */
import { createHash } from 'node:crypto';
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import { blankRow, decodeRecord, encodeRecord, type Aggregate, type Encoded, type Row, type SqlValue, type TablePlan } from './mapping.js';

/**
 * What a record's rows were when they were last written: a 64-bit digest of its root row and one of each child table
 * subtree, DIGEST_PART characters each in one string. Passed back to `put`, it skips the rows that did not change. The
 * store keeps one per record instead of a copy of the record.
 */
export type RecordDigest = string;
const DIGEST_PART = 8, EMPTY_PART = '\u0000'.repeat(DIGEST_PART);
/** Part `index` of a digest: the root row (0) or a child table subtree (1, 2, …). */
const digestPart = (digest: RecordDigest, index: number): string => digest.slice(index * DIGEST_PART, (index + 1) * DIGEST_PART);
export interface StoredRecord<T> {
  key: string; /** Its `position`, or its `seq` in a journal. */ order: number; value: T;
  /** The digest of its rows as stored (`query` with `digests`). */
  digest?: RecordDigest;
}
export interface RecordQuery { where?: string; params?: SqlValue[]; descending?: boolean; limit?: number }
/** One SQL placeholder per bound value. */
export const parameters = (values: readonly unknown[]): string => values.length ? '?, '.repeat(values.length - 1) + '?' : '';

/** Hashes a table's rows: each as the JSON array of its column values, which tells a number from a string and null. */
function rowsDigest(hash: ReturnType<typeof createHash>, table: TablePlan, rows: readonly Row[]): void {
  const { columns } = table, values: SqlValue[] = new Array<SqlValue>(columns.length);
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    for (let column = 0; column < columns.length; column++) values[column] = row[columns[column]!.name] ?? null;
    hash.update(JSON.stringify(values));
  }
  hash.update('\u0001');
}

/**
 * A table's rows in a query's order, one at a time, with the row it is at. node:sqlite gives them as arrays (from Node
 * 22.16), each filled into a `blankRow`: its own row object of a wide table is a dictionary several times the size.
 */
class RowCursor {
  current: Row | undefined;
  private readonly rows: Iterator<unknown>;
  private readonly names: string[];
  constructor(readonly table: TablePlan, statement: StatementSync, params: readonly SqlValue[]) {
    this.names = table.columns.map((column) => column.name);
    if ('setReturnArrays' in statement) statement.setReturnArrays(true);
    this.rows = statement.iterate(...(params as SQLInputValue[]));
    this.next();
  }
  next(): void {
    const step = this.rows.next();
    if (step.done) { this.current = undefined; return; }
    if (!Array.isArray(step.value)) { this.current = step.value as Row; return; }
    const row = blankRow(this.table), values = step.value as SqlValue[], names = this.names;
    for (let index = 0; index < names.length; index++) row[names[index]!] = values[index]!;
    this.current = row;
  }
  close(): void { (this.rows as { return?(): unknown }).return?.(); }
}

/** Each combination of filters and IN list lengths yields a different statement. Keep only a bounded working set. */
export class StatementCache {
  private readonly statements = new Map<string, StatementSync>();
  constructor(protected readonly db: DatabaseSync) {}
  protected statement(sql: string): StatementSync {
    const found = this.statements.get(sql);
    if (found) return found;
    const statement = this.db.prepare(sql);
    if (this.statements.size >= 128) this.statements.delete(this.statements.keys().next().value!);
    this.statements.set(sql, statement);
    return statement;
  }
}

export class Records<T> extends StatementCache {
  /** The tables of each child subtree of the root, parents first. */
  private readonly subtrees: TablePlan[][];
  private readonly owner: string;
  /** The fields that hold the id of a row of another table (a foreign key), with that table. */
  private readonly referenceFields: Array<{ field: string; table: string }>;
  /** `filter` limits the records to rows of the root table it matches, for record types that share a table. */
  constructor(db: DatabaseSync, readonly aggregate: Aggregate<T>, private readonly filter?: string) {
    super(db);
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
  private rows(sql: string, params: readonly SqlValue[] = []): Row[] { return this.statement(sql).all(...(params as SQLInputValue[])) as Row[]; }
  /** The rows of `table` that `clauses` (its WHERE and ORDER BY) select, as a cursor. */
  private cursor(table: TablePlan, clauses: string, params: readonly SqlValue[]): RowCursor {
    return new RowCursor(table, this.statement(`SELECT ${table.columns.map((column) => column.name).join(', ')} FROM ${table.name}${clauses}`), params);
  }

  /** Every record in collection order. */
  all(): T[] { return this.query().map((item) => item.value); }
  get(key: string): T | undefined { return this.byKey([key])[0]?.value; }
  /** The records with these keys, in the order given; a key without a record is left out. */
  getMany(keys: readonly string[]): T[] {
    const found = new Map(this.byKey(keys).map((item) => [item.key, item.value]));
    return keys.flatMap((key) => { const value = found.get(key); return value === undefined ? [] : [value]; });
  }
  /** Seek owners by key. Only actual child rows need to check a shared table's filter. */
  byKey(keys: readonly string[], digests = false): Array<StoredRecord<T>> {
    return keys.length ? this.decode(parameters(keys), keys, digests, this.filter) : [];
  }
  /** The keys of the root rows `where` matches (SQL on the root table's columns), in `orderBy`, at most `limit`. */
  keysWhere(where: string, params: readonly SqlValue[], orderBy: string, limit: number): string[] {
    const { root, keyColumn } = this.aggregate, conditions = [where, this.filter].filter(Boolean).map((condition) => `(${condition})`);
    return this.rows(`SELECT ${keyColumn} AS key FROM ${root.name}${conditions.length ? ` WHERE ${conditions.join(' AND ')}` : ''} ORDER BY ${orderBy} LIMIT ?`, [...params, Math.max(0, Math.trunc(limit))]).map((row) => row.key as string);
  }
  /** How many root rows `where` matches. */
  count(where: string, params: readonly SqlValue[]): number {
    const conditions = [where, this.filter].filter(Boolean).map((condition) => `(${condition})`);
    return Number(this.rows(`SELECT COUNT(*) AS count FROM ${this.aggregate.root.name}${conditions.length ? ` WHERE ${conditions.join(' AND ')}` : ''}`, params)[0]?.count ?? 0);
  }
  /** The highest stored `position`; -1 without records. */
  maxPosition(): number {
    const { root } = this.aggregate;
    return Number(this.rows(`SELECT MAX(position) AS position FROM ${root.name}${this.filter ? ` WHERE ${this.filter}` : ''}`)[0]?.position ?? -1);
  }
  private orderedKeys(where = '') {
    const { root, keyColumn } = this.aggregate;
    const conditions = [where, this.filter].filter(Boolean).map(condition => `(${condition})`);
    const clause = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
    return this.statement(`SELECT ${keyColumn} AS key FROM ${root.name}${clause} ORDER BY ${root.orderBy.join(', ')}, ${keyColumn}`);
  }
  keys(): string[] { return this.orderedKeys().all().map(row => String(row.key)); }
  /** One ordered cursor on a snapshot. Decode child tables for only the current batch of keys. */
  *orderedBatches(where: string, params: SqlValue[], size: number): Generator<T[]> {
    const batch: string[] = [];
    for (const row of this.orderedKeys(where).iterate(...params)) {
      batch.push(String(row.key));
      if (batch.length === size) { yield this.getMany(batch); batch.length = 0; }
    }
    if (batch.length) yield this.getMany(batch);
  }
  /**
   * Records whose root row matches `where` (SQL on the root table's columns), in collection order or the reverse; with
   * `digests`, each with the digest of its stored rows. The root rows and each child table are read in key order, one
   * row at a time, and walked side by side: a record is decoded from its own rows only, and no table is held in memory.
   */
  query(query: RecordQuery = {}, options: { digests?: boolean } = {}): Array<StoredRecord<T>> {
    const { root, keyColumn } = this.aggregate;
    const conditions = [query.where, this.filter].filter(Boolean).map((condition) => `(${condition})`);
    const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '', params = query.params ?? [];
    const bound = query.limit === undefined ? params : [...params, Math.max(0, Math.trunc(query.limit))];
    // The keys of the records read: those that match, or the first `limit` of them in collection order.
    const selected = query.limit !== undefined
      ? `SELECT ${keyColumn} FROM ${root.name}${where} ORDER BY ${root.orderBy.map((column) => `${column}${query.descending ? ' DESC' : ''}`).join(', ')} LIMIT ?`
      : where ? `SELECT ${keyColumn} FROM ${root.name}${where}` : undefined;
    return this.decode(selected, selected ? bound : [], options.digests).sort(query.descending ? (a, b) => b.order - a.order : (a, b) => a.order - b.order);
  }
  private decode(selected: string | undefined, params: readonly SqlValue[], digests = false, filter?: string): Array<StoredRecord<T>> {
    const { root, keyColumn, tables, order } = this.aggregate;
    const match = selected ? ` WHERE ${keyColumn} IN (${selected})` : '';
    const roots = this.cursor(root, `${match}${filter ? ` AND (${filter})` : ''} ORDER BY ${keyColumn}`, params);
    const cursors: RowCursor[] = [];
    const records: Array<StoredRecord<T>> = [];
    try {
      if (selected && !roots.current) return records;
      const where = selected ? ` WHERE ${this.owner} IN (${selected})` : '';
      for (const table of tables) if (table !== root) {
        const owned = filter ? ` AND EXISTS (SELECT 1 FROM ${root.name} WHERE ${keyColumn} = ${table.name}.${this.owner} AND (${filter}))` : '';
        cursors.push(this.cursor(table, `${where}${owned} ORDER BY ${table.orderBy.join(', ')}`, params));
      }
      for (; roots.current; roots.next()) {
        const row = roots.current, key = row[keyColumn] as string, children = new Map<TablePlan, Row[]>();
        // Every child table is in owner order, as the root rows are in key order: this record's rows are next in each.
        for (let index = 0; index < cursors.length; index++) {
          const cursor = cursors[index]!;
          if (!cursor.current || cursor.current[this.owner] !== key) continue;
          const rows: Row[] = [];
          for (; cursor.current && cursor.current[this.owner] === key; cursor.next()) rows.push(cursor.current);
          children.set(cursor.table, rows);
        }
        const visited: Encoded | undefined = digests ? new Map() : undefined;
        const record: StoredRecord<T> = { key, order: row[order] as number, value: decodeRecord(this.aggregate, row, children, visited) };
        if (visited) record.digest = this.digest(visited);
        records.push(record);
      }
      const left = cursors.find((cursor) => cursor.current);
      if (left) throw new Error(`${left.table.name} has rows of ${String(left.current![this.owner])}, which ${root.name} does not have in key order.`);
    } finally {
      roots.close();
      for (const cursor of cursors) cursor.close();
    }
    return records;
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
    if (previous === undefined || digestPart(previous, 0) !== digestPart(digest, 0)) this.upsertRoot(rootRow);
    this.subtrees.forEach((tables, index) => {
      if (previous !== undefined && digestPart(previous, index + 1) === digestPart(digest, index + 1)) return;
      for (const table of [...tables].reverse()) this.statement(`DELETE FROM ${table.name} WHERE ${this.owner} = ?`).run(key);
      for (const table of tables) for (const row of encoded.get(table) ?? []) this.insert(table, row);
    });
    return digest;
  }
  /** The initial load into empty tables. Reject duplicate records and skip the digest and child deletes of an update. */
  insertNew(value: T, position: number): void {
    for (const [table, rows] of encodeRecord(this.aggregate, value, { position })) {
      for (const row of rows) this.insert(table, row);
    }
  }
  /** The digest `put` would return for a record, without writing it. */
  digestOf(value: T, options: { key?: string; position?: number } = {}): RecordDigest { return this.digest(encodeRecord(this.aggregate, value, options)); }
  private digest(encoded: Encoded): RecordDigest {
    const one = (tables: TablePlan[]): string => {
      if (tables.every((table) => !encoded.get(table)?.length)) return EMPTY_PART;
      const hash = createHash('sha1'); for (const table of tables) rowsDigest(hash, table, encoded.get(table) ?? []);
      return hash.digest().toString('latin1', 0, DIGEST_PART);
    };
    return one([this.aggregate.root]) + this.subtrees.map(one).join('');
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
    this.statement(`INSERT INTO ${root.name} (${columns.join(', ')}) VALUES (${parameters(columns)}) ON CONFLICT (${keyColumn}) DO ${updates.length ? `UPDATE SET ${updates.map((column) => `${column} = excluded.${column}`).join(', ')}` : 'NOTHING'}`)
      .run(...columns.map((column) => row[column] ?? null));
  }
  private insert(table: TablePlan, row: Row): void {
    const columns = table.columns.map((column) => column.name);
    this.statement(`INSERT INTO ${table.name} (${columns.join(', ')}) VALUES (${parameters(columns)})`).run(...columns.map((column) => row[column] ?? null));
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

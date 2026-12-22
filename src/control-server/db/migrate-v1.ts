/**
 * The one-way upgrade of a control database from schema version 1 (one JSON document per record in `records`, JSON
 * values in `meta`, `events`, `messages` and `audit`; `PRAGMA user_version` 0) to the relational tables of schema.ts.
 *
 * The store runs it once at startup, before the service listens:
 *
 * 1. `backUpV1` checks that the disk has room for a copy of the database and the new tables, then copies the database
 *    to `control.db.pre-v2` (and `settings.json` to `settings.json.pre-v2`). Without the copy nothing is changed and
 *    the service does not start.
 * 2. The store reads the small catalog (`readV1Catalog`) and normalizes it with the code that loaded it before.
 *    Work records go through the built-in plugins' upgrade in batches, keeping just one batch for verification.
 * 3. `migrateV1` writes the tables in one transaction: the v1 tables are renamed aside, the schema is created, the
 *    state is written through the same code a save uses, the journal, the audit log and the meta values are converted
 *    row by row, every record is read back and compared, and the v1 tables are dropped. Every row is converted or the
 *    upgrade fails as a whole: a value the tables cannot hold, a damaged row or a meta value no version wrote stops it
 *    with a message naming the row. A crash or a failed check leaves the v1 database exactly as it was; a commit leaves
 *    a complete version 2 database.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import type { AuditRecord } from '../audit-log.js';
import type { ControlState } from '../types.js';
import type { StoredChangeFeed } from '../service/code-host-changes.js';
import { isRunScriptEntry } from '../run-script-memory.js';
import type { TaskDraft } from '../task-draft.js';
import { isRecordCollection, RECORD_COLLECTIONS, type RecordCollection } from '../state-changes.js';
import { CHANGE_FEED } from './codecs/code-host.js';
import { backupDatabase, BACKUP_RESERVE, MB, megabytes, writeAtomically } from './backup.js';
import { parameters, transaction, type Records } from './records.js';
import { openRepositories, type Repositories } from './repositories.js';
import { AUDIT_CUTOFF_META, SCHEMA_VERSION, schemaSql, V1_GUARD_SQL } from './schema.js';
import { REPLAY_BACKUP_AT_META, REPLAY_BACKUP_FILE_META, CONTROLLER_META, SCHEMA_MIGRATED_META, SETTINGS_UPGRADE_META, type Sealer, type StoredClaim } from './service-tables.js';
import { StateTables, STORED_VALUE_NAMES, WORK_COLLECTIONS } from './state-tables.js';
import { BATCH } from './work-queries.js';

/** The copy of a version 1 database (and of settings.json) taken before the upgrade, next to the original. */
export const V1_BACKUP_SUFFIX = '.pre-v2';
/** The tables of version 1 whose names the new schema reuses; they are renamed aside, then dropped. */
const V1_TABLES = ['records', 'events', 'messages', 'audit', 'meta'] as const;
const aside = (table: string): string => `v1_${table}`;

const userVersion = (db: DatabaseSync): number => Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
const tableExists = (db: DatabaseSync, name: string): boolean => db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name) !== undefined;

/** Whether the database holds version 1 records. */
export function isV1Database(db: DatabaseSync): boolean { return userVersion(db) === 0 && tableExists(db, 'records'); }

type LegacyRecord = { id: string; data: string };
type Item = { id: string };
function record(row: LegacyRecord, name: string): Item {
  const value = parsed(row.data, `${name} ${row.id}`) as Item;
  if (value?.id !== row.id) throw new Error(`${name} ${row.id} has a different id in its data`);
  retireProfileFields(name, value);
  return value;
}

// Both legacy JSON formats may still contain profile assignments. Keep task settings, skills,
// provider sessions and historical authors. The original data remains in the pre-upgrade backup.
const retiredCatalogs = ['agents', 'workflows'];
function retireProfileFields(name: string, item: object): void {
  const value = item as Record<string, unknown>;
  if (name === 'tasks' || name === 'schedules') {
    const task = name === 'tasks' ? value : value.task as Record<string, unknown> | undefined;
    if (!task) return;
    for (const key of ['agentId', 'modelOverride', 'workflowId', 'workflowRequested', 'workflowProgress', 'requestedActions']) delete task[key];
    if (Array.isArray(task.sessions)) for (const session of task.sessions) delete session.agentId;
  } else if (name === 'runs' || name === 'terminals') {
    const snapshot = value.executionSnapshot as Record<string, unknown> | undefined;
    if (snapshot) { delete snapshot.agent; delete snapshot.directory; }
    delete value.stageIndex; delete value.workflowId;
  } else if (name === 'message') delete value.agentId;
}

export function retireProfileCatalogs(state: ControlState): void {
  for (const name of retiredCatalogs) Reflect.deleteProperty(state, name);
  for (const name of ['tasks', 'runs', 'terminals', 'schedules', 'messages'] as const) {
    for (const item of state[name] ?? []) retireProfileFields(name === 'messages' ? 'message' : name, item);
  }
}

/** Only the catalogs and top-level values, as the old store read them (before normalizing). */
export function readV1Catalog(db: DatabaseSync): Partial<ControlState> {
  const state: Record<string, unknown> = Object.create(null);
  const known = [...RECORD_COLLECTIONS, ...retiredCatalogs];
  const unknown = db.prepare(`SELECT collection FROM records WHERE collection NOT IN (${parameters(known)}) LIMIT 1`).get(...known);
  if (unknown) throw new Error(`unknown record collection ${unknown.collection as string}`);
  const statement = db.prepare('SELECT id, data FROM records WHERE collection = ? ORDER BY position');
  for (const name of RECORD_COLLECTIONS) {
    if (WORK_COLLECTIONS.has(name)) continue;
    const items: unknown[] = state[name] = [];
    for (const row of statement.iterate(name) as Iterable<LegacyRecord>) items.push(record(row, name));
  }
  for (const row of db.prepare("SELECT key, value FROM meta WHERE key GLOB 'state.*'").iterate() as Iterable<{ key: string; value: string }>) {
    const key = row.key.slice(6);
    if (isRecordCollection(key) || key === 'settings') throw new Error(`unexpected meta value ${row.key}`);
    state[key] = parsed(row.value, `meta value ${row.key}`);
  }
  return state as Partial<ControlState>;
}

const dataVersion = (db: DatabaseSync): number => Number(db.prepare('PRAGMA data_version').get()!.data_version);

/**
 * Checks the free disk space and copies the database (without its free pages) to `control.db.pre-v2`, and
 * `settings.json` to `settings.json.pre-v2`. The upgrade needs room for the copy, for the new tables next to the old
 * ones until the commit, and 64 MB to spare. Throws, and changes nothing, when the space is missing or the copy fails.
 */
export function backUpV1(db: DatabaseSync, path: string, settingsPath: string, freeDiskBytes: () => number, log: (message: string) => void): { path: string; version: number; settings: string | undefined } {
  const version = dataVersion(db);
  const settings = existsSync(settingsPath) ? readFileSync(settingsPath, 'utf8') : undefined;
  const page = (sql: string): number => Number(Object.values(db.prepare(sql).get() ?? {})[0] ?? 0);
  const live = (page('PRAGMA page_count') - page('PRAGMA freelist_count')) * page('PRAGMA page_size');
  const json = V1_TABLES.filter((table) => table !== 'meta' && tableExists(db, table)).reduce((sum, table) => sum + page(`SELECT COALESCE(SUM(length(CAST(data AS BLOB))), 0) FROM ${table}`), 0);
  const needed = live + Math.ceil(json * 1.5) + BACKUP_RESERVE;
  let free = Infinity;
  try { free = freeDiskBytes(); } catch { /* Unknown: a full disk fails the copy instead. */ }
  const target = `${path}${V1_BACKUP_SUFFIX}`;
  if (free < needed) throw new Error(`Upgrading ${basename(path)} to the new storage needs about ${megabytes(needed)} of free disk space for a backup and the new tables; ${megabytes(free)} is free. Nothing was changed; free some space and start AIWS again.`);
  const started = performance.now();
  try {
    backupDatabase(db, target);
    if (settings !== undefined) writeAtomically(`${settingsPath}${V1_BACKUP_SUFFIX}`, settings);
  } catch (error) {
    throw new Error(`Backing up ${basename(path)} before upgrading it to the new storage failed: ${(error as Error).message}. Nothing was changed.`);
  }
  log(`Backed up ${basename(path)} to ${target} (${megabytes(statSync(target).size)} in ${seconds(started)}) before upgrading it to the new storage. Older AIWS versions cannot open the upgraded database; to go back, restore this copy. Delete it once the app works as expected.`);
  return { path: target, version, settings };
}

/** A version 1 row's JSON; a damaged one stops the upgrade with its name. */
function parsed(json: string, what: string): unknown {
  try { return JSON.parse(json) as unknown; } catch (error) { throw new Error(`${what} is damaged: ${(error as Error).message}`); }
}

/** `orphans`: records whose project, task or run no longer exists, which no table can hold (named in the log). */
export interface MigrationReport { durationMs: number; records: Record<string, number>; events: number; messages: number; audit: number; orphans: number }

interface Upgrade {
  backup: ReturnType<typeof backUpV1>;
  upgrade(name: RecordCollection, items: Item[]): void;
  adoptLabels(): boolean;
  checkSource(): void;
}

/**
 * Writes the normalized version 1 state and the version 1 journal, audit log and meta values to the new tables, in one
 * transaction with the check that everything reads back as it was. `sealer` re-seals remembered run script parameters
 * one value at a time.
 */
export function migrateV1(db: DatabaseSync, state: ControlState, sealer: Sealer, log: (message: string) => void, options: Upgrade): MigrationReport {
  const started = performance.now();
  const report = transaction(db, () => {
    // VACUUM INTO needs its own transaction. Once the write lock is held, reject an intervening write to the source.
    if (dataVersion(db) !== options.backup.version) throw new Error('another connection changed the database during backup or upgrade');
    const values = new Set<string>(STORED_VALUE_NAMES);
    for (const key of Object.keys(state)) {
      if (!isRecordCollection(key) && key !== 'settings' && key !== 'schemaVersion' && !values.has(key)) throw new Error(`unknown meta value state.${key}`);
    }
    if (state.schemaVersion !== 1) throw new Error('unsupported meta value state.schemaVersion');
    // The v1 indexes and triggers share names with the new ones: drop them, and move the v1 tables aside.
    const owned = db.prepare(`SELECT type, name FROM sqlite_schema WHERE type IN ('index', 'trigger') AND sql IS NOT NULL AND tbl_name IN (${parameters(V1_TABLES)})`).all(...V1_TABLES) as Array<{ type: string; name: string }>;
    for (const item of owned) db.exec(`DROP ${item.type.toUpperCase()} "${item.name.replaceAll('"', '""')}"`);
    const present = V1_TABLES.filter((table) => tableExists(db, table));
    for (const table of present) db.exec(`ALTER TABLE ${table} RENAME TO ${aside(table)}`);
    db.exec(`${schemaSql()}\n${V1_GUARD_SQL}`);
    const tables = openRepositories(db), writer = new StateTables(tables);
    const writeCatalog = (): void => {
      writer.write(state, null);
      const [refused] = writer.refused;
      if (refused) throw new Error(`${refused[0]}: ${refused[1].message}`, { cause: refused[1] });
    };
    writeCatalog();
    const records = Object.fromEntries(RECORD_COLLECTIONS.map((name) => [name, state[name].length]));
    // Keep the payloads out of SQLite's sorter as well. This index disappears with v1_records.
    db.exec('CREATE INDEX v1_record_positions ON v1_records(collection, position)');
    const orphanNames: string[] = [];
    let orphans = 0;
    const orphan = (what: string): void => {
      if (orphanNames.length === BATCH) {
        log(`Found records whose project, task or run no longer exists: ${orphanNames.join(', ')}.`);
        orphanNames.length = 0;
      }
      orphanNames.push(what); orphans++;
    };
    for (const name of WORK_COLLECTIONS) records[name] = copyWork(db, name, writer, options.upgrade, orphan);
    if (options.adoptLabels()) writeCatalog();

    const rows = <T>(table: string, order: string): Iterable<T> => present.includes(table as typeof V1_TABLES[number]) ? db.prepare(`SELECT * FROM ${aside(table)} ORDER BY ${order}`).iterate() as Iterable<T> : [];
    // Each row is copied or the upgrade stops, naming it.
    const copy = <T>(what: string, table: string, target: Records<T>): number => {
      let count = 0;
      for (const row of rows<LegacyRecord & { seq: number }>(table, 'seq')) {
        const name = `${what} ${row.id}`;
        const value = record(row, what) as T;
        if (table === 'audit') (value as AuditRecord).seq = row.seq;
        try { target.insertNew(value, row.seq); count++; } catch (error) { throw new Error(`${name}: ${(error as Error).message}`, { cause: error }); }
      }
      // Keep the high-water mark even if the newest rows (or all rows) have already been pruned.
      const high = db.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(aside(table))?.seq;
      if (typeof high === 'number') {
        if (count) db.prepare('UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?').run(high, table);
        else db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(table, high);
      }
      return count;
    };
    const events = copy('event', 'events', tables.events.records);
    const messages = copy('message', 'messages', tables.messages.records);
    const audit = copy('audit record', 'audit', tables.audit.records);
    for (const row of rows<{ key: string; value: string }>('meta', 'key')) {
      try { convertMeta(tables, row.key, row.value, sealer); } catch (error) { throw new Error(`meta value ${row.key}: ${(error as Error).message}`, { cause: error }); }
    }

    // Everything reads back as the normalized v1 state, and as many journal entries as were copied are there.
    verifyCatalog(state, tables, writer.orphans);
    const counted = (table: string): number => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
    if (counted('events') !== events || counted('messages') !== messages || counted('audit') !== audit) throw new Error('the journal or the audit log was not copied completely');
    const violation = db.prepare('PRAGMA foreign_key_check').get();
    if (violation) throw new Error(`${String(violation.table)} references a record that does not exist`);

    for (const table of present) db.exec(`DROP TABLE ${aside(table)}`);
    const now = new Date().toISOString();
    tables.meta.set(SCHEMA_MIGRATED_META, now);
    tables.meta.set(SETTINGS_UPGRADE_META, '1');
    // The mandatory copy already holds all legacy chunks. Avoid a second full copy at startup.
    if (!tables.meta.get(REPLAY_BACKUP_AT_META)) {
      tables.meta.set(REPLAY_BACKUP_AT_META, now);
      tables.meta.set(REPLAY_BACKUP_FILE_META, basename(options.backup.path));
    }
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    for (const what of writer.orphans) orphan(what);
    options.checkSource();
    return { records, events, messages, audit, orphans, orphanNames };
  });
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); }
  catch (error) { log(`The upgrade committed. SQLite will retry the WAL checkpoint later (${(error as Error).message}).`); }
  const { orphanNames, ...summary } = report;
  const result: MigrationReport = { ...summary, durationMs: Math.round(performance.now() - started) };
  const counts = Object.entries(result.records).filter(([, count]) => count).map(([name, count]) => `${count} ${name}`).join(', ');
  log(`Upgraded the control database to the new storage in ${seconds(started)}: ${counts || 'no records'}, ${journalCounts(result)}.${result.orphans ? ` Left out because their project, task or run no longer exists: ${orphanNames.join(', ')}.` : ''}`);
  return result;
}
const journalCounts = (result: Pick<MigrationReport, 'events' | 'messages' | 'audit'>): string => `${result.events} events, ${result.messages} messages and ${result.audit} audit records`;

/** Moves one v1 meta value into its table; throws for one it cannot convert. */
function convertMeta(tables: Repositories, key: string, value: string, sealer: Sealer): void {
  // The state values were read with the records.
  if (key.startsWith('state.')) return;
  if (key === CONTROLLER_META || key === AUDIT_CUTOFF_META) { tables.meta.set(key, value); return; }
  if (key === 'replay-backup') {
    const backup = JSON.parse(value) as { at?: unknown; file?: unknown };
    tables.meta.set(REPLAY_BACKUP_AT_META, typeof backup.at === 'string' ? backup.at : new Date().toISOString());
    if (typeof backup.file === 'string') tables.meta.set(REPLAY_BACKUP_FILE_META, backup.file);
    return;
  }
  if (key === 'code-host-changes') {
    const stored = JSON.parse(value) as Partial<StoredChangeFeed>;
    tables.changeFeed.put({ scopes: {}, pending: [], ...stored }, { key: CHANGE_FEED });
    return;
  }
  if (key === 'code-host-claims') {
    const claims = Object.entries(JSON.parse(value) as Record<string, Partial<StoredClaim>>).map(([id, claim]): StoredClaim => {
      const split = id.indexOf('\n');
      if (split < 0 || typeof claim?.checkedAt !== 'string' || (claim.owner != null && typeof claim.owner !== 'string') || (claim.error !== undefined && typeof claim.error !== 'string')) throw new Error('invalid repository claim');
      return { projectId: id.slice(0, split), repository: id.slice(split + 1), owner: claim.owner ?? null, checkedAt: claim.checkedAt, ...(claim.error !== undefined ? { error: claim.error } : {}) };
    });
    tables.claims.replace(claims);
    return;
  }
  if (key === 'task-draft' || key.startsWith('task-draft:')) {
    const draft = JSON.parse(value) as Partial<TaskDraft>;
    if (typeof draft.title !== 'string' || typeof draft.description !== 'string') throw new Error('the draft has no title or description');
    tables.taskDrafts.put({ projectId: typeof draft.projectId === 'string' ? draft.projectId : null, title: draft.title, description: draft.description, updatedAt: typeof draft.updatedAt === 'string' ? draft.updatedAt : new Date().toISOString() }, { key: key.slice('task-draft:'.length) });
    return;
  }
  const script = /^run-script-args\.([^.]+)\.(.+)$/.exec(key);
  if (script) {
    let opened: string;
    try { opened = sealer.open(value); } catch (error) { throw new Error(`it cannot be opened with run-script-args.key of the data directory (${(error as Error).message})`); }
    const entries = JSON.parse(opened) as unknown;
    if (!Array.isArray(entries)) throw new Error('the remembered parameters are not a list');
    if (!entries.every(isRunScriptEntry)) throw new Error('invalid remembered script parameters');
    tables.runScriptHistory.write(script[1]!, script[2]!, entries, sealer);
    return;
  }
  throw new Error('no version of AIWS wrote this value, so the upgrade does not know where it belongs');
}

/** Convert at most BATCH records or 4 Mi characters of source at a time, except for one larger record. */
function copyWork(db: DatabaseSync, name: RecordCollection, writer: StateTables, upgrade: Upgrade['upgrade'], orphan: (what: string) => void): number {
  const target = writer.collections[name];
  const table = target.aggregate.root.name;
  let count = 0, position = 0, size = 0;
  const batch: Item[] = [];
  const flush = (): void => {
    if (!batch.length) return;
    // Built-in migrations see each work record once and never reprocess the catalogs.
    upgrade(name, batch);
    const start = position, stored: Item[] = [];
    for (const value of batch) {
      const what = `${name} ${value.id}`;
      if (writer.missingParent(target, value)) { orphan(what); continue; }
      try { target.insertNew(value, position++); }
      catch (error) { throw new Error(`${what}: ${(error as Error).message}`, { cause: error }); }
      stored.push(value);
    }
    // A range also checks stored order independently of the v1 keys. Its statement shape is fixed across batches.
    const rows = target.query({ where: 'position >= ? AND position < ?', params: [start, position] });
    if (rows.some((row, index) => row.order !== start + index)) throw new Error(`${name}: positions were not copied in order`);
    verifyRecords(name, stored, rows.map(({ value }) => value));
    batch.length = 0; size = 0;
  };
  db.exec(`CREATE INDEX v1_verify_position ON ${table}(position)`);
  const source = db.prepare('SELECT id, data FROM v1_records WHERE collection = ? ORDER BY position');
  for (const row of source.iterate(name) as Iterable<LegacyRecord>) {
    if (batch.length >= BATCH || size + row.data.length > 4 * MB) flush();
    batch.push(record(row, name)); size += row.data.length; count++;
  }
  flush();
  db.exec('DROP INDEX v1_verify_position');
  if (target.count('', []) !== position) throw new Error(`${name}: the records were not copied completely`);
  return count;
}

/** Work records came straight from JSON. Only the normalized catalog can have extra undefined fields. */
function verifyRecords(name: RecordCollection, want: Item[], got: Item[]): void {
  if (want.length !== got.length) throw new Error(`${name}: ${want.length} records were written, ${got.length} read back`);
  for (let index = 0; index < want.length; index++) {
    const item = WORK_COLLECTIONS.has(name) ? want[index]! : JSON.parse(JSON.stringify(want[index])) as Item;
    if ('terminalOutput' in item) delete item.terminalOutput;
    const path = difference(item, got[index]);
    if (path !== undefined) throw new Error(`${name} ${item.id} reads back differently at ${path || 'the record'}`);
  }
}

/** The small catalogs and top-level values. Work records have already been verified batch by batch. */
function verifyCatalog(expected: ControlState, tables: Repositories, orphans: ReadonlySet<string>): void {
  const read = new StateTables(tables).read(false, Object.fromEntries([...WORK_COLLECTIONS].map((name) => [name, []])));
  for (const name of RECORD_COLLECTIONS) {
    if (WORK_COLLECTIONS.has(name)) continue;
    const want = (expected[name] ?? []).filter((item) => !orphans.has(`${name} ${item.id}`));
    verifyRecords(name, want, read[name] ?? []);
  }
  const source = expected as unknown as Record<string, unknown>;
  for (const name of STORED_VALUE_NAMES) {
    const empty = (value: unknown): boolean => value === undefined || value === null || (typeof value === 'object' && Object.keys(value).length === 0);
    const want = empty(source[name]) ? undefined : JSON.parse(JSON.stringify(source[name])) as unknown, got = empty(read[name]) ? undefined : read[name];
    const path = difference(want, got);
    if (path !== undefined) throw new Error(`${name} reads back differently at ${path || 'the value'}`);
  }
}
/** The path of the first difference between two JSON-like values; undefined when they are equal. */
function difference(a: unknown, b: unknown, path = ''): string | undefined {
  if (isDeepStrictEqual(a, b)) return undefined;
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) { const found = difference((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], `${path}.${key}`); if (found !== undefined) return found; }
  }
  return path;
}

const seconds = (started: number): string => `${((performance.now() - started) / 1000).toFixed(1)} s`;

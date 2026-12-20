/**
 * The one-way upgrade of a control database from schema version 1 (one JSON document per record in `records`, JSON
 * values in `meta`, `events`, `messages` and `audit`; `PRAGMA user_version` 0) to the relational tables of schema.ts.
 *
 * The store runs it once at startup, before the service listens:
 *
 * 1. `backUpV1` checks that the disk has room for a copy of the database and the new tables, then copies the database
 *    to `control.db.pre-v2` (and `settings.json` to `settings.json.pre-v2`). Without the copy nothing is changed and
 *    the service does not start.
 * 2. The store reads the records (`readV1State`) and normalizes them with the code that loaded them before: the store's
 *    own normalization and the built-in plugins' upgrade of legacy fields. The tables store only normalized records.
 * 3. `migrateV1` writes the tables in one transaction: the v1 tables are renamed aside, the schema is created, the
 *    state is written through the same code a save uses, the journal, the audit log and the meta values are converted
 *    row by row, every record is read back and compared, and the v1 tables are dropped. Every row is converted or the
 *    upgrade fails as a whole: a value the tables cannot hold, a damaged row or a meta value no version wrote stops it
 *    with a message naming the row. A crash or a failed check leaves the v1 database exactly as it was; a commit leaves
 *    a complete version 2 database.
 */
import { chmodSync, copyFileSync, existsSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import type { AuditRecord } from '../audit-log.js';
import type { ControlEvent, ControlState, TaskMessage } from '../types.js';
import type { StoredChangeFeed } from '../service/code-host-changes.js';
import type { RunScriptEntry } from '../run-script-memory.js';
import type { TaskDraft } from '../task-draft.js';
import { RECORD_COLLECTIONS } from '../state-changes.js';
import { CHANGE_FEED } from './codecs/code-host.js';
import { transaction } from './records.js';
import { openRepositories, type Repositories } from './repositories.js';
import { AUDIT_CUTOFF_META, SCHEMA_VERSION, schemaSql, V1_GUARD_SQL } from './schema.js';
import { REPLAY_BACKUP_AT_META, REPLAY_BACKUP_FILE_META, CONTROLLER_META, SCHEMA_MIGRATED_META, type Sealer, type StoredClaim } from './service-tables.js';
import { StateTables, WORK_COLLECTIONS } from './state-tables.js';
import { BATCH } from './work-queries.js';

const MB = 1024 * 1024;
/** The copy of a version 1 database (and of settings.json) taken before the upgrade, next to the original. */
export const V1_BACKUP_SUFFIX = '.pre-v2';
/** The tables of version 1 whose names the new schema reuses; they are renamed aside, then dropped. */
const V1_TABLES = ['records', 'events', 'messages', 'audit', 'meta'] as const;
const aside = (table: string): string => `v1_${table}`;

const userVersion = (db: DatabaseSync): number => Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
const tableExists = (db: DatabaseSync, name: string): boolean => db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name) !== undefined;

/** Whether the database holds version 1 records. */
export function isV1Database(db: DatabaseSync): boolean { return userVersion(db) === 0 && tableExists(db, 'records'); }

/** The records and stored state values of a version 1 database, as its store read them (before normalizing). */
export function readV1State(db: DatabaseSync): Partial<ControlState> {
  const state: Record<string, unknown> = {};
  const statement = db.prepare('SELECT id, data FROM records WHERE collection = ? ORDER BY position');
  for (const name of RECORD_COLLECTIONS) {
    const items: unknown[] = state[name] = [];
    for (const row of statement.iterate(name) as Iterable<{ id: string; data: string }>) items.push(parsed(row.data, `${name} ${row.id}`));
  }
  for (const row of db.prepare("SELECT key, value FROM meta WHERE key LIKE 'state.%'").iterate() as Iterable<{ key: string; value: string }>) state[row.key.slice(6)] = parsed(row.value, `meta value ${row.key}`);
  return state as Partial<ControlState>;
}

/**
 * Checks the free disk space and copies the database (without its free pages) to `control.db.pre-v2`, and
 * `settings.json` to `settings.json.pre-v2`. The upgrade needs room for the copy, for the new tables next to the old
 * ones until the commit, and 64 MB to spare. Throws, and changes nothing, when the space is missing or the copy fails.
 */
export function backUpV1(db: DatabaseSync, path: string, settingsPath: string, freeDiskBytes: () => number, log: (message: string) => void): string {
  const page = (sql: string): number => Number(Object.values(db.prepare(sql).get() ?? {})[0] ?? 0);
  const live = (page('PRAGMA page_count') - page('PRAGMA freelist_count')) * page('PRAGMA page_size');
  const json = V1_TABLES.filter((table) => table !== 'meta' && tableExists(db, table)).reduce((sum, table) => sum + page(`SELECT COALESCE(SUM(length(CAST(data AS BLOB))), 0) FROM ${table}`), 0);
  const needed = live + Math.ceil(json * 1.5) + 64 * MB;
  let free = Infinity;
  try { free = freeDiskBytes(); } catch { /* Unknown: a full disk fails the copy instead. */ }
  const target = `${path}${V1_BACKUP_SUFFIX}`, temporary = `${target}.tmp`, partial = [temporary, `${temporary}-journal`];
  if (free < needed) throw new Error(`Upgrading ${basename(path)} to the new storage needs about ${megabytes(needed)} of free disk space for a backup and the new tables; ${megabytes(free)} is free. Nothing was changed; free some space and start AIWS again.`);
  const started = performance.now();
  try {
    for (const file of partial) rmSync(file, { force: true });
    db.prepare('VACUUM INTO ?').run(temporary);
    try { chmodSync(temporary, 0o600); } catch { /* A file system without POSIX modes. */ }
    renameSync(temporary, target);
    if (existsSync(settingsPath)) copyFileSync(settingsPath, `${settingsPath}${V1_BACKUP_SUFFIX}`);
  } catch (error) {
    try { for (const file of partial) rmSync(file, { force: true }); } catch { /* Removed at the next attempt. */ }
    throw new Error(`Backing up ${basename(path)} before upgrading it to the new storage failed: ${(error as Error).message}. Nothing was changed.`);
  }
  log(`Backed up ${basename(path)} to ${target} (${megabytes(statSync(target).size)} in ${seconds(started)}) before upgrading it to the new storage. Older AIWS versions cannot open the upgraded database; to go back, restore this copy. Delete it once the app works as expected.`);
  return target;
}

/** A version 1 row's JSON; a damaged one stops the upgrade with its name. */
function parsed(json: string, what: string): unknown {
  try { return JSON.parse(json) as unknown; } catch (error) { throw new Error(`${what} is damaged: ${(error as Error).message}`); }
}

/** `orphans`: records whose project, task or run no longer exists, which no table can hold (named in the log). */
export interface MigrationReport { durationMs: number; records: Record<string, number>; events: number; messages: number; audit: number; orphans: string[] }

/**
 * Writes the normalized version 1 state and the version 1 journal, audit log and meta values to the new tables, in one
 * transaction with the check that everything reads back as it was. `sealer` re-seals remembered run script parameters
 * one value at a time.
 */
export function migrateV1(db: DatabaseSync, state: ControlState, sealer: Sealer, log: (message: string) => void): MigrationReport {
  const started = performance.now();
  const report = transaction(db, () => {
    // The v1 indexes and triggers share names with the new ones: drop them, and move the v1 tables aside.
    const owned = db.prepare(`SELECT type, name FROM sqlite_schema WHERE type IN ('index', 'trigger') AND sql IS NOT NULL AND tbl_name IN (${V1_TABLES.map(() => '?').join(', ')})`).all(...V1_TABLES) as Array<{ type: string; name: string }>;
    for (const item of owned) db.exec(`DROP ${item.type.toUpperCase()} "${item.name}"`);
    const present = V1_TABLES.filter((table) => tableExists(db, table));
    for (const table of present) db.exec(`ALTER TABLE ${table} RENAME TO ${aside(table)}`);
    db.exec(`${schemaSql()}\n${V1_GUARD_SQL}`);
    const tables = openRepositories(db), writer = new StateTables(tables);
    writer.write(state, null);
    // Every record is converted or the upgrade fails, naming the first one the tables refused.
    const [refused] = writer.refused;
    if (refused) throw new Error(`${refused[0]}: ${refused[1].message}`, { cause: refused[1] });

    writer.forget(); // No further writes need the per-record digests.

    const rows = <T>(table: string, order: string): Iterable<T> => present.includes(table as typeof V1_TABLES[number]) ? db.prepare(`SELECT * FROM ${aside(table)} ORDER BY ${order}`).iterate() as Iterable<T> : [];
    // Each row is copied or the upgrade stops, naming it.
    const copy = <T extends { seq: number; data: string }>(what: string, table: string, put: (row: T, value: unknown) => void): number => {
      let count = 0;
      for (const row of rows<T>(table, 'seq')) {
        const name = `${what} ${(row as { id?: string }).id ?? row.seq}`;
        const value = parsed(row.data, name);
        try { put(row, value); count++; } catch (error) { throw new Error(`${name}: ${(error as Error).message}`, { cause: error }); }
      }
      return count;
    };
    const events = copy('event', 'events', (_row, value) => tables.events.records.put(value as ControlEvent));
    const messages = copy('message', 'messages', (_row, value) => tables.messages.records.put(value as TaskMessage));
    // Audit records keep their sequence numbers, which are the cursors of the audit log's pages.
    const audit = copy('audit record', 'audit', (row, value) => tables.audit.records.put({ ...value as AuditRecord, seq: row.seq }));
    for (const row of rows<{ key: string; value: string }>('meta', 'key')) {
      try { convertMeta(tables, row.key, row.value, sealer); } catch (error) { throw new Error(`meta value ${row.key}: ${(error as Error).message}`, { cause: error }); }
    }

    // Everything reads back as the normalized v1 state, and as many journal entries as were copied are there.
    verify(state, tables, writer.orphans);
    const counted = (table: string): number => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
    if (counted('events') !== events || counted('messages') !== messages || counted('audit') !== audit) throw new Error('the journal or the audit log was not copied completely');
    const violations = db.prepare('PRAGMA foreign_key_check').all();
    if (violations.length) throw new Error(`${violations.length} rows reference records that do not exist`);

    for (const table of present) db.exec(`DROP TABLE ${aside(table)}`);
    tables.meta.set(SCHEMA_MIGRATED_META, new Date().toISOString());
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    const records = Object.fromEntries(RECORD_COLLECTIONS.map((name) => [name, (state[name] as unknown[] | undefined)?.length ?? 0]));
    return { records, events, messages, audit, orphans: [...writer.orphans] };
  });
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const result: MigrationReport = { ...report, durationMs: Math.round(performance.now() - started) };
  const counts = Object.entries(result.records).filter(([, count]) => count).map(([name, count]) => `${count} ${name}`).join(', ');
  log(`Upgraded the control database to the new storage in ${seconds(started)}: ${counts || 'no records'}, ${journalCounts(result)}.${result.orphans.length ? ` Left out because their project, task or run no longer exists: ${result.orphans.join(', ')}.` : ''}`);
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
    const scopes = Object.fromEntries(Object.entries(stored.scopes ?? {}).filter(([, scope]) => scope && typeof scope.polledAt === 'number').map(([scope, item]) => [scope, { cursor: typeof item.cursor === 'string' ? item.cursor : null, polledAt: Math.trunc(item.polledAt) }]));
    tables.changeFeed.put({ scopes, pending: (stored.pending ?? []).filter((id): id is string => typeof id === 'string') }, { key: CHANGE_FEED });
    return;
  }
  if (key === 'code-host-claims') {
    const claims = Object.entries(JSON.parse(value) as Record<string, Partial<StoredClaim>>).flatMap(([id, claim]): StoredClaim[] => {
      const split = id.indexOf('\n');
      if (split < 0 || typeof claim?.checkedAt !== 'string') return [];
      return [{ projectId: id.slice(0, split), repository: id.slice(split + 1), owner: typeof claim.owner === 'string' ? claim.owner : null, checkedAt: claim.checkedAt, ...(typeof claim.error === 'string' ? { error: claim.error } : {}) }];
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
    tables.runScriptHistory.write(script[1]!, script[2]!, entries.filter((entry): entry is RunScriptEntry => typeof entry === 'string' || (Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry))), sealer);
    return;
  }
  throw new Error('no version of AIWS wrote this value, so the upgrade does not know where it belongs');
}

/** Compares the state read back from the tables with the normalized v1 state; throws at the first difference. */
function verify(expected: ControlState, tables: Repositories, orphans: ReadonlySet<string>): void {
  // Read the small catalogs and top-level values once. For work records keep only the ordered keys and one
  // batch of decoded rows alongside the normalized v1 state. The database's order must match v1 independently.
  const read = new StateTables(tables).read(false, Object.fromEntries([...WORK_COLLECTIONS].map((name) => [name, []])));
  for (const name of RECORD_COLLECTIONS) {
    const want = (expected[name] ?? []).filter((item) => !orphans.has(`${name} ${item.id}`));
    const keys = WORK_COLLECTIONS.has(name) ? tables[name].keys() : undefined;
    const catalog = read[name] ?? [], count = keys?.length ?? catalog.length;
    if (want.length !== count) throw new Error(`${name}: ${want.length} records were written, ${count} read back`);
    for (let start = 0; start < count; start += BATCH) {
      const end = Math.min(start + BATCH, count);
      const got = keys ? tables[name].getMany(keys.slice(start, end)) : catalog.slice(start, end);
      for (let index = start; index < end; index++) {
        // As v1 stored each record: undefined fields left out, and runs without their in-memory replay.
        const { terminalOutput: _output, ...item } = JSON.parse(JSON.stringify(want[index])) as Record<string, unknown>;
        const path = difference(item, got[index - start]);
        if (path !== undefined) throw new Error(`${name} ${item.id as string} reads back differently at ${path || 'the record'}`);
      }
    }
  }
  const source = expected as unknown as Record<string, unknown>;
  for (const name of ['generalWorkspace', 'workspaces', 'codeHostWatch', 'ignoredWorkItems', 'providerModels'] as const) {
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

const megabytes = (bytes: number): string => Number.isFinite(bytes) ? `${(bytes / MB).toFixed(1)} MB` : 'an unknown amount';
const seconds = (started: number): string => `${((performance.now() - started) / 1000).toFixed(1)} s`;

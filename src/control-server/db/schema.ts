/**
 * The relational schema of control.db (schema version 2): every table, index and trigger, built from the record
 * mappings in `codecs/*` and the few tables `service-tables.ts` defines by hand. All tables are STRICT; timestamps
 * are ISO-8601 text; nothing is JSON. A later controller in another language reads and writes these tables as they are.
 */
import type { DatabaseSync } from 'node:sqlite';
import { agents, skills, workflows } from './codecs/catalog.js';
import { changeFeed, codeHostWatch, ignoredWorkItems } from './codecs/code-host.js';
import { audit, events, messages } from './codecs/journal.js';
import { projects, workspaces } from './codecs/projects.js';
import { runs } from './codecs/runs.js';
import { providerCatalogs, taskDrafts } from './codecs/service.js';
import { tasks } from './codecs/tasks.js';
import { plannerMessages, questions, schedules } from './codecs/work.js';
import { indexSql, tableSql, type Aggregate } from './mapping.js';
import { transaction } from './records.js';
import { CLAIMS_SQL, META_SQL, RUN_SCRIPT_HISTORY_SQL } from './service-tables.js';

/** `PRAGMA user_version` of a database with this schema; a database of the JSON records has 0. */
export const SCHEMA_VERSION = 2;

/** Every mapped record type; their tables, in this order, make up most of the schema. */
export const AGGREGATES: ReadonlyArray<Aggregate<never>> = [
  workspaces, projects, agents, skills, workflows, tasks, runs, questions, plannerMessages, schedules,
  codeHostWatch, ignoredWorkItems, changeFeed, providerCatalogs, taskDrafts, events, messages, audit,
] as ReadonlyArray<Aggregate<unknown>> as ReadonlyArray<Aggregate<never>>;

/**
 * Settings of every connection: foreign keys on (deleting a record deletes its child rows and the records it owns),
 * WAL, a bounded page cache and no memory mapping. The WAL is cut back to 64 MB after a checkpoint.
 */
export const CONNECTION_PRAGMAS = 'PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA journal_size_limit = 67108864; PRAGMA cache_size = -8192; PRAGMA mmap_size = 0;';

/** Terminal replays: chunks a live run appends, and one compressed row once it has finished (see store.ts). */
export const TERMINAL_TABLES_SQL = `CREATE TABLE IF NOT EXISTS terminal_chunks (run_id TEXT NOT NULL, offset INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (run_id, offset)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS terminal_replays (run_id TEXT PRIMARY KEY, offset INTEGER NOT NULL, length INTEGER NOT NULL, encoding TEXT NOT NULL, data BLOB NOT NULL);`;

/**
 * The meta value holding the audit log's retention cutoff. The audit log (audit-log.ts owns its rules) is append-only:
 * its triggers refuse every update, and every delete of a record that is not older than this cutoff.
 */
export const AUDIT_CUTOFF_META = 'audit-cutoff';
const auditCutoff = `COALESCE((SELECT value FROM meta WHERE key = '${AUDIT_CUTOFF_META}'), '')`;
const AUDIT_TRIGGERS_SQL = `CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'Audit records cannot be changed.'); END;
CREATE TRIGGER audit_retention_only BEFORE DELETE ON audit WHEN OLD.at >= ${auditCutoff} BEGIN SELECT RAISE(ABORT, 'Audit records are deleted only by their retention.'); END;
CREATE TRIGGER audit_details_no_update BEFORE UPDATE ON audit_details BEGIN SELECT RAISE(ABORT, 'Audit records cannot be changed.'); END;
CREATE TRIGGER audit_details_retention_only BEFORE DELETE ON audit_details WHEN (SELECT at FROM audit WHERE id = OLD.audit_id) >= ${auditCutoff} BEGIN SELECT RAISE(ABORT, 'Audit records are deleted only by their retention.'); END;`;

/**
 * Makes versions of AIWS before schema version 2 refuse this database: they create their `records` table only if
 * none exists and then index it, which fails on a view. They stop instead of running on stale or empty data.
 */
export const V1_GUARD_SQL = 'CREATE VIEW records AS SELECT NULL AS collection, NULL AS id WHERE 0;';

/** Every CREATE statement of the schema, without the guard. */
export function schemaSql(): string {
  return [
    ...AGGREGATES.flatMap((item) => item.tables.map(tableSql)),
    META_SQL, CLAIMS_SQL, RUN_SCRIPT_HISTORY_SQL, TERMINAL_TABLES_SQL, AUDIT_TRIGGERS_SQL,
  ].join('\n');
}

/** Applies the connection settings; `auto_vacuum` only takes effect before the first table of a new database. */
export function configureConnection(db: DatabaseSync): void { db.exec(`PRAGMA auto_vacuum = INCREMENTAL; ${CONNECTION_PRAGMAS}`); }

/** Also install indexes added after a database was created, without rewriting version 2 rows. */
export function ensureIndexes(db: DatabaseSync): void {
  const statements = AGGREGATES.flatMap((item) => item.tables.flatMap(indexSql));
  const retired = ['tasks_project', 'tasks_board', 'tasks_stats', 'runs_session', 'runs_session_folded'];
  transaction(db, () => db.exec([...statements, ...retired.map((name) => `DROP INDEX IF EXISTS ${name};`)].join('\n')));
}

/** Creates the schema in an empty database, with the guard and the schema version, in one transaction. */
export function createSchema(db: DatabaseSync): void {
  configureConnection(db);
  transaction(db, () => db.exec(`${schemaSql()}\n${V1_GUARD_SQL}\nPRAGMA user_version = ${SCHEMA_VERSION};`));
}

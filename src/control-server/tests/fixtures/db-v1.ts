/**
 * Writes a control database the way AIWS versions before the relational schema did (schema version 1: one JSON
 * document per record), for the upgrade tests. The SQL is the schema those versions created, kept here as a fixture.
 */
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import type { AuditRecord } from '../../audit-log.js';
import type { ControlEvent, TaskMessage } from '../../types.js';

/** The schema every version 1 store ran at startup; run on an upgraded database it must fail. */
export const V1_SCHEMA_SQL = `
PRAGMA auto_vacuum = INCREMENTAL;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA journal_size_limit = 67108864;
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS records (collection TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL, parent_id TEXT, status TEXT, data TEXT NOT NULL, PRIMARY KEY (collection, id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS records_parent ON records (collection, parent_id);
CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, task_id TEXT, run_id TEXT, type TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS events_task ON events (task_id, seq);
CREATE INDEX IF NOT EXISTS events_run ON events (run_id, seq);
CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, task_id TEXT, run_id TEXT, created_at TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS messages_task ON messages (task_id, seq);
CREATE TABLE IF NOT EXISTS terminal_chunks (run_id TEXT NOT NULL, offset INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (run_id, offset)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS terminal_replays (run_id TEXT PRIMARY KEY, offset INTEGER NOT NULL, length INTEGER NOT NULL, encoding TEXT NOT NULL, data BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, at TEXT NOT NULL, category TEXT NOT NULL, type TEXT NOT NULL, source TEXT NOT NULL, actor_id TEXT, project_id TEXT, team_id TEXT, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS audit_at ON audit (at);
CREATE INDEX IF NOT EXISTS audit_category ON audit (category, seq);
CREATE INDEX IF NOT EXISTS audit_actor ON audit (actor_id, seq);
CREATE INDEX IF NOT EXISTS audit_project ON audit (project_id, seq);
CREATE INDEX IF NOT EXISTS audit_team ON audit (team_id, seq);
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'Audit records cannot be changed.'); END;
CREATE TRIGGER IF NOT EXISTS audit_retention_only BEFORE DELETE ON audit WHEN OLD.at >= COALESCE((SELECT value FROM meta WHERE key = 'audit-cutoff'), '') BEGIN SELECT RAISE(ABORT, 'Audit records are deleted only by their retention.'); END;
`;

export interface V1Data {
  /** Records by collection, in their order. */
  records: Record<string, Array<{ id: string } & Record<string, unknown>>>;
  /** Meta values as stored: `state.<key>` values are JSON. */
  meta?: Record<string, string>;
  events?: ControlEvent[]; messages?: TaskMessage[]; audit?: AuditRecord[];
  /** Terminal chunks by run id. */
  chunks?: Record<string, string>;
}

/** Writes `control.db` of version 1 into `directory`. */
export function writeV1Database(directory: string, data: V1Data): string {
  const path = join(directory, 'control.db'), db = new DatabaseSync(path);
  try {
    db.exec(V1_SCHEMA_SQL);
    const record = db.prepare('INSERT INTO records (collection, id, position, parent_id, status, data) VALUES (?, ?, ?, ?, ?, ?)');
    for (const [collection, items] of Object.entries(data.records)) items.forEach((item, position) => record.run(collection, item.id, position, null, null, JSON.stringify(item)));
    const meta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
    for (const [key, value] of Object.entries(data.meta ?? {})) meta.run(key, value);
    const event = db.prepare('INSERT INTO events (id, task_id, run_id, type, created_at, data) VALUES (?, ?, ?, ?, ?, ?)');
    for (const item of data.events ?? []) event.run(item.id, item.taskId, item.runId, item.type, item.createdAt, JSON.stringify(item));
    const message = db.prepare('INSERT INTO messages (id, task_id, run_id, created_at, data) VALUES (?, ?, ?, ?, ?)');
    for (const item of data.messages ?? []) message.run(item.id, item.taskId, item.runId, item.createdAt, JSON.stringify(item));
    const audit = db.prepare('INSERT INTO audit (seq, id, at, category, type, source, actor_id, project_id, team_id, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const item of data.audit ?? []) audit.run(item.seq, item.id, item.at, item.category, item.type, item.source, item.actor.userId ?? item.actor.tokenId ?? item.actor.runId ?? null, item.projectId ?? null, item.teamId ?? null, JSON.stringify(item));
    const chunk = db.prepare('INSERT INTO terminal_chunks (run_id, offset, data) VALUES (?, 0, ?)');
    for (const [runId, text] of Object.entries(data.chunks ?? {})) chunk.run(runId, text);
  } finally { db.close(); }
  return path;
}

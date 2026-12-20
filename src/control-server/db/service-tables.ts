/**
 * Small tables that are not records of the state: the meta values, repository claims and the remembered run script
 * parameters. Each table's definition sits with the only code that reads and writes it.
 */
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { ClaimRecord } from '../service/code-host-claims.js';
import type { RunScriptEntry } from '../run-script-memory.js';

/** Single values of the service (the controller id, the audit cutoff, the replay backup); never structured data. */
export const META_SQL = 'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT, WITHOUT ROWID;';
/** The meta values (besides the audit cutoff, see schema.ts): this controller's id (service/code-host-claims.ts) and when the database was upgraded to this schema (migrate-v1.ts). */
export const CONTROLLER_META = 'controller-id', SCHEMA_MIGRATED_META = 'schema-migrated-at';
/** Cleared once the file beside a just-upgraded database has also been updated. */
export const SETTINGS_UPGRADE_META = 'settings-upgrade-pending';
/** When the copy taken before stored terminal replays were first rewritten was made, and its file name (none for a database that needed none; see store.ts). */
export const REPLAY_BACKUP_AT_META = 'replay-backup-at', REPLAY_BACKUP_FILE_META = 'replay-backup-file';
export const CLAIMS_SQL = 'CREATE TABLE code_host_claims (project_id TEXT NOT NULL, repository TEXT NOT NULL, owner TEXT, checked_at TEXT NOT NULL, error TEXT, PRIMARY KEY (project_id, repository)) STRICT;';
/**
 * The last parameters of each run script, newest first. Every value is sealed on its own (SecretBox): an argument
 * line, or a named parameter's value with its type.
 */
export const RUN_SCRIPT_HISTORY_SQL = `CREATE TABLE run_script_history (project_id TEXT NOT NULL, script_id TEXT NOT NULL, position INTEGER NOT NULL, sealed_text TEXT, PRIMARY KEY (project_id, script_id, position)) STRICT;
CREATE TABLE run_script_history_fields (project_id TEXT NOT NULL, script_id TEXT NOT NULL, entry_position INTEGER NOT NULL, key TEXT NOT NULL, position INTEGER NOT NULL, type TEXT NOT NULL CHECK (type IN ('string', 'boolean')), sealed_value TEXT NOT NULL, PRIMARY KEY (project_id, script_id, entry_position, key), FOREIGN KEY (project_id, script_id, entry_position) REFERENCES run_script_history (project_id, script_id, position) ON DELETE CASCADE) STRICT;`;

class Statements {
  private readonly cache = new Map<string, StatementSync>();
  constructor(protected readonly db: DatabaseSync) {}
  protected statement(sql: string): StatementSync { let statement = this.cache.get(sql); if (!statement) this.cache.set(sql, statement = this.db.prepare(sql)); return statement; }
}

export class MetaValues extends Statements {
  get(key: string): string | undefined { return (this.statement('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value; }
  set(key: string, value: string): void { this.statement('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value); }
  delete(key: string): void { this.statement('DELETE FROM meta WHERE key = ?').run(key); }
}

/** A repository claim as this controller last read it (service/code-host-claims.ts), by project and repository. */
export interface StoredClaim extends ClaimRecord { projectId: string; repository: string }
export class Claims extends Statements {
  all(): StoredClaim[] {
    return (this.statement('SELECT project_id, repository, owner, checked_at, error FROM code_host_claims ORDER BY project_id, repository').all() as Array<{ project_id: string; repository: string; owner: string | null; checked_at: string; error: string | null }>)
      .map((row) => ({ projectId: row.project_id, repository: row.repository, owner: row.owner, checkedAt: row.checked_at, ...(row.error !== null ? { error: row.error } : {}) }));
  }
  /** Replaces every stored claim. */
  replace(claims: readonly StoredClaim[]): void {
    this.statement('DELETE FROM code_host_claims').run();
    for (const claim of claims) this.statement('INSERT INTO code_host_claims (project_id, repository, owner, checked_at, error) VALUES (?, ?, ?, ?, ?)').run(claim.projectId, claim.repository, claim.owner, claim.checkedAt, claim.error ?? null);
  }
}

/** Seals and opens one value (SecretBox, owned by run-script-memory.ts); the table never holds a plain value. */
export interface Sealer { seal(text: string): string; open(sealed: string): string }
export class RunScriptHistory extends Statements {
  read(projectId: string, scriptId: string, sealer: Sealer): RunScriptEntry[] {
    const entries = this.statement('SELECT position, sealed_text FROM run_script_history WHERE project_id = ? AND script_id = ? ORDER BY position').all(projectId, scriptId) as Array<{ position: number; sealed_text: string | null }>;
    const fields = this.statement('SELECT entry_position, key, type, sealed_value FROM run_script_history_fields WHERE project_id = ? AND script_id = ? ORDER BY entry_position, position').all(projectId, scriptId) as Array<{ entry_position: number; key: string; type: string; sealed_value: string }>;
    return entries.map((entry) => {
      if (entry.sealed_text !== null) return sealer.open(entry.sealed_text);
      const values: Record<string, string | boolean> = {};
      for (const field of fields) if (field.entry_position === entry.position) { const value = sealer.open(field.sealed_value); values[field.key] = field.type === 'boolean' ? value === 'true' : value; }
      return values;
    });
  }
  /** Replaces a script's history; an empty one removes it. */
  write(projectId: string, scriptId: string, entries: readonly RunScriptEntry[], sealer: Sealer): void {
    this.statement('DELETE FROM run_script_history_fields WHERE project_id = ? AND script_id = ?').run(projectId, scriptId);
    this.statement('DELETE FROM run_script_history WHERE project_id = ? AND script_id = ?').run(projectId, scriptId);
    entries.forEach((entry, position) => {
      this.statement('INSERT INTO run_script_history (project_id, script_id, position, sealed_text) VALUES (?, ?, ?, ?)').run(projectId, scriptId, position, typeof entry === 'string' ? sealer.seal(entry) : null);
      if (typeof entry !== 'string') Object.entries(entry).forEach(([key, value], at) => {
        this.statement('INSERT INTO run_script_history_fields (project_id, script_id, entry_position, key, position, type, sealed_value) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(projectId, scriptId, position, key, at, typeof value === 'boolean' ? 'boolean' : 'string', sealer.seal(String(value)));
      });
    });
  }
}

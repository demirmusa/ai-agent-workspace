/** Optional FTS5 candidate filter. The page query always checks the exact folded text. */
import type { DatabaseSync } from 'node:sqlite';
import { StatementCache } from './records.js';
import { BATCH } from './work-queries.js';

// The triggers and their row IDs exist only on this connection. Capture a whole edit to a
// task's tag list once. Savepoints and transaction rollbacks take these notes with them.
const changed = (id: string) => `INSERT INTO search_changes SELECT rowid FROM tasks WHERE id = ${id} ON CONFLICT DO NOTHING;`;
const triggers = {
  insert: 'AFTER INSERT ON main.tasks BEGIN INSERT INTO search_changes VALUES (NEW.rowid) ON CONFLICT DO NOTHING;',
  delete: 'AFTER DELETE ON main.tasks BEGIN INSERT INTO search_changes VALUES (OLD.rowid) ON CONFLICT DO NOTHING;',
  edit: `AFTER UPDATE OF id, title, description, wi_number ON main.tasks
    WHEN OLD.id IS NOT NEW.id OR OLD.title IS NOT NEW.title OR OLD.description IS NOT NEW.description OR OLD.wi_number IS NOT NEW.wi_number
    BEGIN INSERT INTO search_changes VALUES (NEW.rowid) ON CONFLICT DO NOTHING;`,
  add_tag: `AFTER INSERT ON main.task_tags BEGIN ${changed('NEW.task_id')}`,
  remove_tag: `AFTER DELETE ON main.task_tags BEGIN ${changed('OLD.task_id')}`,
  edit_tag: `AFTER UPDATE ON main.task_tags BEGIN ${changed('OLD.task_id')} ${changed('NEW.task_id')}`,
};

/** With detail=none each MATCH term must be exactly one trigram. Quote operators and punctuation. */
function trigrams(text: string): string {
  const chars = Array.from(text), terms = new Set<string>();
  for (let i = 2; i < chars.length; i++) terms.add('"' + chars.slice(i - 2, i + 1).join('').replaceAll('"', '""') + '"');
  return [...terms].join(' AND ');
}

export class TaskSearchIndex extends StatementCache {
  private next: NodeJS.Immediate | undefined;
  private stopped = false;
  private cursor: number | null = -Infinity;
  private version: string | undefined;

  constructor(db: DatabaseSync, private readonly text: string) {
    super(db);
    this.schedule();
  }

  close(): void {
    this.stopped = true;
    if (this.next) clearImmediate(this.next);
  }

  /** At most one outstanding callback. The last batch stops until another task commit. */
  schedule(): void {
    if (this.stopped || this.next) return;
    this.next = setImmediate(() => {
      this.next = undefined;
      if (this.db.isTransaction) return;
      try { this.build(); } catch (error) { this.disable(error); }
    });
  }

  private disable(error: unknown): void {
    this.close();
    this.db.exec(Object.keys(triggers).map((name) => `DROP TRIGGER IF EXISTS temp.search_${name};`).join('\n')
      + 'DROP TABLE IF EXISTS temp.search_changes; DROP TABLE IF EXISTS temp.task_search;');
    process.emitWarning(`AIWS task search will use SQL without the optional index: ${(error as Error).message}`);
  }

  /** A write on another connection bypasses TEMP triggers. A VACUUM can reassign row IDs. */
  private stamp(): string {
    return String(this.statement("SELECT data_version || ':' || schema_version AS value FROM pragma_data_version, pragma_schema_version").get()!.value);
  }

  private build(): void {
    if (this.version === undefined) {
      // Reindex a changed row atomically as its note is consumed. A standalone FTS5 DELETE can
      // leave last_insert_rowid() pointing at a 64-bit internal segment. SQLite restores the
      // caller's row ID when a trigger exits, so later node:sqlite writes still return safe IDs.
      this.db.exec(`CREATE VIRTUAL TABLE temp.task_search USING fts5(words, content='', contentless_delete=1,
        detail=none, tokenize='trigram case_sensitive 1');
        CREATE TEMP TABLE search_changes(id INTEGER PRIMARY KEY);
        CREATE TEMP TRIGGER search_refresh AFTER DELETE ON temp.search_changes BEGIN
          DELETE FROM task_search WHERE rowid = OLD.id;
          INSERT INTO task_search(rowid, words) SELECT rowid, ${this.text} FROM tasks WHERE rowid = OLD.id;
        END;
        ${Object.entries(triggers).map(([name, sql]) => `CREATE TEMP TRIGGER search_${name} ${sql} END;`).join('\n')}`);
      this.version = this.stamp();
    }
    if (this.cursor !== null) {
      const page = this.statement(`INSERT INTO temp.task_search(rowid, words)
        SELECT rowid, ${this.text} FROM tasks WHERE rowid > ? ORDER BY rowid LIMIT ?`).run(this.cursor, BATCH);
      this.cursor = page.changes === BATCH ? Number(page.lastInsertRowid) : null;
      if (this.cursor !== null) return this.schedule();
    }
    if (this.pending()) {
      this.statement('DELETE FROM search_changes WHERE id IN (SELECT id FROM search_changes ORDER BY id LIMIT ?)').run(BATCH);
      if (this.pending()) this.schedule();
    }
  }

  private pending(): boolean { return Boolean(this.statement('SELECT 1 FROM search_changes LIMIT 1').get()); }

  /** Short, broad, uncommitted or not-yet-indexed searches use the ordinary SQL query. */
  candidates(folded: string): number[] | undefined {
    if (this.stopped || this.db.isTransaction || folded.includes('\0')) return;
    if (this.cursor !== null) { this.schedule(); return; }
    const match = trigrams(folded);
    if (!match) return;
    try {
      const version = this.stamp();
      if (this.version !== version) {
        this.db.exec("INSERT INTO temp.task_search(task_search) VALUES ('delete-all')");
        this.version = version; this.cursor = -Infinity; this.schedule();
        return;
      }
      if (this.pending()) { this.schedule(); return; }
      const rows = this.statement('SELECT rowid FROM temp.task_search WHERE task_search MATCH ? LIMIT ?').all(match, BATCH + 1);
      if (rows.length <= BATCH) return rows.map((row) => Number(row.rowid));
    } catch (error) { this.disable(error); }
  }
}

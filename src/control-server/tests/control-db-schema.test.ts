import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { AGGREGATES, createSchema, ensureIndexes, schemaSql, SCHEMA_VERSION } from '../db/schema.js';
import { aggregate, integer, list, struct, text, union } from '../db/mapping.js';
import { WorkQueries } from '../db/work-queries.js';
import { PROJECT_TERMINALS, TASK_RUNS, UNFINISHED_RUN } from '../db/codecs/runs.js';
import { LIVE_TASK } from '../db/codecs/tasks.js';

const fresh = (): DatabaseSync => { const db = new DatabaseSync(':memory:'); createSchema(db); return db; };

describe('relational schema', () => {
  it('restores sparse startup indexes and avoids scanning backlog, ended runs and task history', () => {
    const db = fresh();
    try {
      db.exec('DROP INDEX tasks_scheduled; DROP INDEX runs_workspace; DROP INDEX tasks_pending_delivery');
      ensureIndexes(db);
      const plan = (table: string, where: string) => db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM ${table} WHERE ${where} ORDER BY position`)
        .all().map((row) => String(row.detail)).join('\n');
      expect(plan('tasks', LIVE_TASK)).toContain('tasks_scheduled');
      const queries = new WorkQueries(db);
      const prepared = vi.spyOn(db, 'prepare');
      queries.taskIds({ statuses: ['done'], awaitingDelivery: true });
      const delivery = db.prepare('EXPLAIN QUERY PLAN ' + prepared.mock.calls.at(-1)![0]).all('done', 'done').map(row => row.detail).join('\n');
      expect(delivery).toMatch(/SEARCH tasks USING (?:COVERING )?INDEX tasks_pending_delivery/);
      expect(delivery).toContain('SEARCH tasks USING INTEGER PRIMARY KEY');
      expect(plan('runs', PROJECT_TERMINALS)).toContain('runs_workspace');
      expect(plan('runs', `${TASK_RUNS} AND ${UNFINISHED_RUN}`)).toContain('runs_workspace');
    } finally { db.close(); }
  });

  it('stops matching after the first dependency page in creation order', () => {
    const db = fresh();
    try {
      db.exec('DROP INDEX tasks_dependency');
      ensureIndexes(db);
      const queries = new WorkQueries(db);
      db.exec(`PRAGMA foreign_keys = OFF;
        WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<200)
        INSERT INTO tasks(id, project_id, position, title, description, status, priority, provider, auto_start, created_at, updated_at)
        SELECT printf('t%03d',n), 'p', n, 'test', '', CASE WHEN n%2=1 THEN 'done' ELSE 'ready' END, 1, 'codex', 0, 'at', 'at' FROM seq`);
      let visits = 0;
      db.function('aiws_dependency', (_id, _title, _issue, _lower, _key, _number) => { visits++; return 1; });
      const rows = queries.dependencyWindow('p', 'test', null, null, ['t002'], 0, 3);
      expect(rows.map(row => row.id)).toEqual(['t004', 't006', 't008']);
      expect(visits).toBeGreaterThan(0);
      expect(visits).toBeLessThanOrEqual(4);
    } finally { db.close(); }
  });

  it('shares one covering index for task status counts and active board cursors', () => {
    const db = fresh();
    try {
      db.exec('DROP INDEX tasks_project_board; CREATE INDEX tasks_project ON tasks (project_id, status)');
      ensureIndexes(db);
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'tasks_project'").get()).toBeUndefined();
      const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM tasks WHERE project_id = ? AND status = ?
        AND archived_at IS NULL AND (updated_at, id) < (?, ?) ORDER BY updated_at DESC, id DESC LIMIT 50`).all('p', 'done', 'now', 'last');
      expect(plan).toEqual([expect.objectContaining({ detail: expect.stringContaining('SEARCH tasks USING COVERING INDEX tasks_project_board') })]);
    } finally { db.close(); }
  });

  it('installs missing page indexes on existing version 2 databases once', () => {
    const db = fresh();
    db.exec('DROP INDEX tasks_created');
    ensureIndexes(db);
    const version = db.prepare('PRAGMA schema_version').get();
    ensureIndexes(db);
    expect(db.prepare('PRAGMA schema_version').get()).toEqual(version);
    const plan = db.prepare('EXPLAIN QUERY PLAN SELECT id FROM tasks WHERE (created_at, id) < (?, ?) ORDER BY created_at DESC, id DESC LIMIT 50').all('now', 'last');
    expect(plan).toContainEqual(expect.objectContaining({ detail: expect.stringContaining('SEARCH tasks USING COVERING INDEX tasks_created') }));
    db.close();
  });

  it('replaces the provider-first run index and seeks by candidate session ID', () => {
    const db = fresh();
    db.exec('DROP INDEX runs_session_by_id; CREATE INDEX runs_session_folded ON runs(provider, lower(session_id)) WHERE session_id IS NOT NULL');
    ensureIndexes(db);
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'runs_session_folded'").get()).toBeUndefined();
    const plan = db.prepare('EXPLAIN QUERY PLAN SELECT id FROM runs WHERE terminal_kind IS NULL AND session_id IS NOT NULL AND lower(session_id) IN (?, ?)').all('a', 'b');
    expect(plan).toContainEqual(expect.objectContaining({ detail: expect.stringMatching(/SEARCH runs .*runs_session_by_id/) }));
    db.close();
  });

  it('creates STRICT tables, the version and the guard in an empty database', () => {
    const db = fresh();
    expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION);
    const tables = db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string; sql: string }>;
    // Terminal replays keep the schema they had before.
    const loose = tables.filter((table) => !/\)\s*STRICT(, WITHOUT ROWID)?$/.test(table.sql)).map((table) => table.name);
    expect(loose.sort()).toEqual(['terminal_chunks', 'terminal_replays']);
    expect(tables.length).toBeGreaterThan(80);
    expect(db.prepare("SELECT type FROM sqlite_schema WHERE name = 'records'").get()).toEqual({ type: 'view' });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    // No table holds a JSON document.
    expect(schemaSql()).not.toMatch(/json/i);
  });

  it('declares every mapped column with a type, so other languages read the tables with plain SQL', () => {
    const db = fresh();
    for (const table of AGGREGATES.flatMap((item) => item.tables)) {
      const columns = db.prepare(`PRAGMA table_info(${table.name})`).all() as Array<{ name: string; type: string }>;
      expect(columns.map((column) => column.name)).toEqual(table.columns.map((column) => column.name));
      for (const column of columns) expect(['TEXT', 'INTEGER', 'REAL']).toContain(column.type);
      expect(() => db.prepare(`SELECT * FROM ${table.name}`).all()).not.toThrow();
    }
  });

  it('checks a mapping against its interface when it compiles', () => {
    interface Sample { id: string; count?: number; note: string | null; tags: string[] }
    // @ts-expect-error A field without a mapping does not compile.
    void struct<Sample>({ id: text(), count: integer().optional(), note: text().nullable() });
    // @ts-expect-error An optional field must be mapped as optional.
    void struct<Sample>({ id: text(), count: integer(), note: text().nullable(), tags: list(text()) });
    // @ts-expect-error A field that may be null must be mapped as nullable.
    void struct<Sample>({ id: text(), count: integer().optional(), note: text(), tags: list(text()) });
    // @ts-expect-error A number is not mapped as text.
    void struct<Sample>({ id: text(), count: text().optional(), note: text().nullable(), tags: list(text()) });
    type Shape = { kind: 'dot'; at: number } | { kind: 'line'; from: number; to: number };
    // @ts-expect-error Every variant of a union needs its fields.
    void union<Shape, 'kind'>('kind', { dot: { at: integer() }, line: { from: integer() } });
    expect(() => aggregate<Sample>({ table: 'samples', owner: 'sample_id', prefix: 'sample', key: { field: 'id' }, order: 'position', fields: { id: text(), count: integer().optional(), note: text().nullable(), tags: list(text()) }, indexes: [{ name: 'samples_missing', columns: ['missing'] }] }))
      .toThrow(/no column missing/);
  });
});

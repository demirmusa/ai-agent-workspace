import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { AGGREGATES, createSchema, schemaSql, SCHEMA_VERSION } from '../db/schema.js';
import { aggregate, integer, list, struct, text, union } from '../db/mapping.js';
import { CONTROL_DATABASE_FILE, ControlStore } from '../store.js';

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
const fresh = (): DatabaseSync => { const db = new DatabaseSync(':memory:'); createSchema(db); return db; };

describe('relational schema', () => {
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

  it('makes a version before the relational schema refuse the database', () => {
    const directory = mkdtempSync(join(tmpdir(), 'aiws-db-schema-')); directories.push(directory);
    const db = new DatabaseSync(join(directory, CONTROL_DATABASE_FILE)); createSchema(db); db.close();
    // This version's store still writes JSON records; it must stop rather than run on the new tables.
    expect(() => new ControlStore(directory)).toThrow(/views may not be indexed/);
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

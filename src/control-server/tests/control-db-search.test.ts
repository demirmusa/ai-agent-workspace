import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RecordPages, searchFold, type TaskPageQuery } from '../db/record-pages.js';
import { openRepositories } from '../db/repositories.js';
import { createSchema } from '../db/schema.js';
import { BATCH } from '../db/work-queries.js';
import { ControlStore } from '../store.js';
import { minimalProject, minimalTask } from './fixtures/db-records.js';

const enable = () => vi.stubEnv('AIWS_CONTROL_TASK_SEARCH_INDEX', '1');
afterEach(() => vi.unstubAllEnvs());

async function ready(pages: RecordPages): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await setImmediate();
    if (pages.searchIndex!.candidates('absent') !== undefined) return;
  }
  throw new Error('The test index did not finish.');
}

describe('optional local task search index', () => {
  it('keeps exact search and writes available if SQLite lacks FTS5', async () => {
    enable();
    const db = new DatabaseSync(':memory:');
    createSchema(db);
    const tables = openRepositories(db), pages = new RecordPages(db, tables, () => undefined);
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    const setup = vi.spyOn(db, 'exec').mockImplementationOnce(() => { throw new Error('no such module: fts5'); });
    try {
      await setImmediate();
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('no such module: fts5'));
      expect(db.prepare("SELECT name FROM sqlite_temp_schema WHERE name LIKE 'search_%'").all()).toEqual([]);
      tables.projects.insertNew(minimalProject, 0);
      tables.tasks.insertNew({ ...minimalTask, title: 'İstanbul' }, 0);
      expect(pages.tasks({ q: 'istanbul' }).total).toBe(1);
      expect(pages.searchIndex!.candidates('absent')).toBeUndefined();
    } finally { setup.mockRestore(); warning.mockRestore(); pages.searchIndex?.close(); db.close(); }
  });

  it('narrows indexed lookups, keeps exact substring and page semantics and bypasses broad searches', async () => {
    const db = new DatabaseSync(':memory:');
    createSchema(db);
    const tables = openRepositories(db);
    tables.projects.insertNew(minimalProject, 0);
    tables.projects.insertNew({ ...minimalProject, id: 'hidden' }, 1);
    for (let i = 0; i <= BATCH; i++) tables.tasks.insertNew({ ...minimalTask, id: 't' + i, title: 'common' }, i);
    tables.tasks.insertNew({ ...minimalTask, id: 'task_a2b3c4', title: 'İstanbul IŞIK', description: 'iş_% "quote" 🌴🍏🌴', tags: ['Sürüm'] }, BATCH + 1);
    tables.tasks.insertNew({ ...minimalTask, id: 'near', title: 'abc bcd' }, BATCH + 2);
    tables.tasks.insertNew({ ...minimalTask, id: 'other', title: 'İstanbul', projectId: 'hidden' }, BATCH + 3);
    vi.stubEnv('AIWS_CONTROL_TASK_SEARCH_INDEX', undefined);
    const direct = new RecordPages(db, tables, () => undefined);
    expect(direct.searchIndex).toBeUndefined();
    enable();
    const pages = new RecordPages(db, tables, () => undefined);
    try {
      const compare = (query: TaskPageQuery) => expect(pages.tasks(query)).toEqual(direct.tasks(query));
      compare({ q: 'istanbul' });
      await setImmediate();
      db.exec("UPDATE tasks SET title='common changed while building' WHERE id='t1'");
      await ready(pages);
      const index = pages.searchIndex!;
      expect(index.candidates('common')).toBeUndefined();
      expect(index.candidates('iş')).toBeUndefined();
      expect(index.candidates('abcd')).toHaveLength(1);
      expect(pages.tasks({ q: 'abcd' }).total).toBe(0);
      for (const q of ['iş', 'İSTANBUL', 'IŞIK', 'iş_%', '"quote"', '🌴🍏🌴', 'sürüm', 'aiws-a2b3c4', 'changed while', 'common']) {
        compare({ q, order: 'updated', limit: 2 });
      }
      compare({ q: 'istanbul', projectIds: [minimalProject.id] });
      const first = pages.tasks({ q: 'istanbul', limit: 1 });
      expect(first.total).toBe(2);
      compare({ q: 'istanbul', cursor: first.nextCursor!, limit: 1 });
      let calls = 0;
      db.function('aiws_fold', { deterministic: true }, (text) => { calls++; return searchFold(String(text)); });
      expect(pages.tasks({ q: 'unmatched' }).total).toBe(0);
      expect(calls).toBe(0);
      expect(pages.tasks({ q: 'IŞIK' }).total).toBe(1);
      expect(calls).toBeLessThanOrEqual(2);
    } finally { pages.searchIndex?.close(); db.close(); }
  });

  it('refreshes after tag and issue edits, rollbacks, row reuse and writes on other connections', async () => {
    enable();
    const root = mkdtempSync(join(tmpdir(), 'aiws-search-')), store = new ControlStore(root);
    try {
      store.state.projects.push({ ...minimalProject });
      store.records.addTasks({ ...minimalTask, tags: ['Türkçe'] }); store.save();
      const pages = store.pages(), index = pages.searchIndex!;
      const count = (q: string) => pages.tasks({ q }).total;
      await ready(pages);
      const db = (store as unknown as { db: DatabaseSync }).db;
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'task_search%'").all()).toEqual([]);
      db.exec("BEGIN; UPDATE task_tags SET name='rollback'");
      expect(count('rollback')).toBe(1);
      db.exec('ROLLBACK');
      expect(index.candidates('rollback')).toEqual([]);
      expect(count('türkçe')).toBe(1);
      const task = store.records.task(minimalTask.id)!;
      task.tags = ['yeni', 'etiket']; task.title = 'Başlık';
      store.save();
      expect(count('yeni etiket')).toBe(1);
      await ready(pages);
      expect(index.candidates('türkçe')).toEqual([]);
      expect(count('başlık')).toBe(1);
      db.exec("UPDATE tasks SET wi_number = 12345");
      expect(count('#12345')).toBe(1);
      await ready(pages);
      expect(index.candidates('#12345')).toHaveLength(1);
      const external = new DatabaseSync(store.path);
      try {
        external.exec("UPDATE tasks SET description = 'external edit'");
        expect(count('external')).toBe(1);
        // The generation reset runs synchronously before the queued rebuild.
        expect(db.prepare("UPDATE projects SET name = 'reset'").run().changes).toBe(1);
        await ready(pages);
        expect(index.candidates('external')).toHaveLength(1);
      } finally { external.close(); }
      store.records.removeTasks(new Set([minimalTask.id])); store.save();
      await ready(pages);
      // FTS5 uses internal 64-bit row IDs. Deleting the last indexed row must not make the
      // next unrelated SQLite write throw while converting last_insert_rowid() to a number.
      expect(db.prepare("UPDATE projects SET name = 'verified'").run().changes).toBe(1);
      store.records.addTasks({ ...minimalTask, id: 'replacement', title: 'replacement' }); store.save();
      await ready(pages);
      expect(index.candidates('external')).toEqual([]);
      expect(count('replacement')).toBe(1);
      expect(count('#12345')).toBe(0);
    } finally { store.close(); rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
  });
});

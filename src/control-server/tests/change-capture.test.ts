import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ControlStore } from '../store.js';
import { DatabaseSync } from 'node:sqlite';
import { ChangeCapture, type CapturedChanges } from '../db/change-capture.js';
import { ProjectStatsQuery } from '../db/project-stats.js';
import type { TaskPageQuery } from '../db/record-pages.js';
import { createSchema } from '../db/schema.js';
import { openRepositories } from '../db/repositories.js';
import type { Project, Question, Run, Task } from '../types.js';

const roots: string[] = [], stores: ControlStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const at = '2026-01-01T00:00:00.000Z';
const project = (id: string): Project => ({ id, name: id, description: '', repositoryPath: `/repo/${id}`, connection: null, createdAt: at, updatedAt: at });
const task = (id: string, projectId = 'p1'): Task => ({ id, projectId, title: id, description: '', status: 'backlog', priority: 0, provider: 'codex', dependsOn: [], autoStart: false, currentRunId: null, createdAt: at, updatedAt: at });
const run = (id: string, taskId: string): Run => ({ id, taskId, provider: 'codex', status: 'running', startedAt: at, finishedAt: null, exitCode: null, executionMode: 'native', terminalMode: 'pty', pendingCommands: [], continuation: 0 });
const question = (id: string, runId: string, taskId: string): Question => ({ id, runId, taskId, text: id, kind: 'question', source: 'agent', answer: null, status: 'pending', createdAt: at, answeredAt: null });
const find = <T extends { id: string }>(items: T[], id: string): T => items.find((item) => item.id === id)!;
/** The captured changes as plain values. */
const plain = (changes: CapturedChanges): Record<string, Record<string, unknown>> => Object.fromEntries([...changes.records].map(([kind, ids]) => [kind, Object.fromEntries(ids)]));

describe('change capture', () => {
  it('rolls back label changes together with a failed record savepoint', () => {
    const db = new DatabaseSync(':memory:');
    try {
      createSchema(db);
      const tables = openRepositories(db);
      tables.projects.insertNew(project('p1'), 0);
      tables.tasks.insertNew({ ...task('t1'), tags: ['tag'] }, 0);
      const capture = new ChangeCapture(db), query = new ProjectStatsQuery(db), first = query.read();
      db.exec(`BEGIN; UPDATE tasks SET title = 'edited'; SAVEPOINT one;
        DELETE FROM task_tags; ROLLBACK TO one; RELEASE one; COMMIT;`);
      const kept = capture.take();
      expect(kept.of('tasks').size).toBe(1);
      expect(query.read(first).p1!.labels).toBe(first.p1!.labels);
      db.exec("BEGIN; DELETE FROM task_tags; UPDATE tasks SET status = 'done'; COMMIT;");
      expect(capture.take().of('tasks').size).toBe(1);
      expect(query.read(first).p1!.labels).toEqual({});
    } finally { db.close(); }
  });

  it('matches a fresh grouping after upserts, rollback, moves, timestamp regression and cascades', () => {
    const db = new DatabaseSync(':memory:');
    try {
      createSchema(db);
      const tables = openRepositories(db);
      tables.projects.insertNew(project('p1'), 0);
      tables.projects.insertNew(project('p2'), 1);
      const first = { ...task('a'), tags: ['__proto__', 'Ö', 'ö'], milestoneId: '__proto__' };
      tables.tasks.insertNew(first, 0);
      tables.runs.insertNew(run('r', 'a'), 0);
      const query = new ProjectStatsQuery(db);
      let snapshot = query.read();
      const check = () => {
        const published = JSON.stringify(snapshot);
        const next = query.read(snapshot);
        expect(JSON.stringify(snapshot)).toBe(published);
        expect(next).toEqual(query.read());
        snapshot = next;
      };
      const latest = '2026-03-01T01:00:00.000Z';
      db.exec('BEGIN');
      tables.tasks.put({ ...first, status: 'cancelled', updatedAt: latest, tags: ['lost'] });
      expect(query.read(snapshot)).toBe(snapshot);
      db.exec('ROLLBACK');
      check();
      expect(snapshot.p1!.labels['__proto__']).toBe(1);
      expect(snapshot.p1!.labels['ö']).toBe(1);
      tables.tasks.put({ ...task('b'), status: 'done', updatedAt: latest, milestoneId: '__proto__', tags: ['ö'] }, { position: 1 });
      check();
      expect(snapshot.p1!.latestUpdatedAt).toBe(latest);
      expect(snapshot.p1!.milestones['__proto__']).toEqual({ open: 1, closed: 1 });
      tables.tasks.put({ ...task('b'), archivedAt: at, sessionContinuation: true, milestoneId: 'other', tags: ['Ö'] }, { position: 1 });
      check();
      expect(snapshot.p1!.latestUpdatedAt).toBe(at);
      expect(snapshot.p1!.archived).toBe(1);
      const untouched = snapshot.p1!;
      tables.tasks.insertNew(task('c', 'p2'), 2);
      check();
      expect(snapshot.p1).toBe(untouched);
      tables.tasks.put({ ...first, status: 'done', archivedAt: at });
      tables.tasks.put({ ...first, status: 'cancelled', projectId: 'p2', tags: ['One', 'one'] });
      check();
      expect(snapshot.p2!.runningAgents).toBe(1);
      expect(snapshot.p2!.labels).toEqual({ one: 1 });
      db.exec("UPDATE task_tags SET name = 'New' WHERE task_id = 'a' AND position = 0");
      check();
      expect(snapshot.p2!.labels).toEqual({ new: 1, one: 1 });
      tables.tasks.delete('b');
      tables.tasks.insertNew({ ...first, id: 'b' }, 1);
      check();
      tables.projects.delete('p2');
      check();
      expect(snapshot.p2).toBeUndefined();
      tables.tasks.delete('b');
      check();
      expect(snapshot).toEqual({});
    } finally { db.close(); }
  });

  it('builds from existing rows on reopen and publishes only committed changes', () => {
    const root = mkdtempSync(join(tmpdir(), 'aiws-capture-')); roots.push(root);
    const store = new ControlStore(root); stores.push(store);
    store.state.projects.push(project('p1'));
    store.state.tasks.push({ ...task('a'), tags: ['Title', 'TITLE'], milestoneId: 'm' });
    store.save();
    const before = store.projectStats();
    store.close();
    const reopened = new ControlStore(root); stores.push(reopened);
    expect(reopened.projectStats()).toEqual(before);
    reopened.records.task('a')!.status = 'done';
    expect(reopened.projectStats()).toEqual(before);
    reopened.save();
    expect(reopened.projectStats().p1!.milestones.m).toEqual({ open: 0, closed: 1 });
    expect(before.p1!.milestones.m).toEqual({ open: 1, closed: 0 });
  });

  it('does not refold unrelated tags when one task changes', () => {
    const db = new DatabaseSync(':memory:');
    try {
      createSchema(db);
      const tables = openRepositories(db);
      tables.projects.insertNew(project('p1'), 0);
      for (let i = 0; i < 100; i++) tables.tasks.insertNew({ ...task('t' + i), tags: ['tag'] }, i);
      const query = new ProjectStatsQuery(db);
      const first = query.read();
      let calls = 0;
      db.function('aiws_label_key', { deterministic: true }, (tag) => { calls++; return tag; });
      db.exec("UPDATE tasks SET status = 'done' WHERE id = 't0'");
      const second = query.read(first);
      expect(calls).toBe(0);
      db.exec("UPDATE task_tags SET name = 'edited' WHERE task_id = 't0'");
      expect(query.read(second).p1!.labels).toEqual({ tag: 99, edited: 1 });
      expect(calls).toBe(2);
    } finally { db.close(); }
  });

  it('counts a label only once if its task spans cold-read batch boundaries', () => {
    const db = new DatabaseSync(':memory:');
    try {
      createSchema(db);
      const tables = openRepositories(db);
      tables.projects.insertNew(project('p1'), 0);
      tables.tasks.insertNew({ ...task('a'), tags: ['tag'] }, 0);
      const tags = Array.from({ length: 5000 }, (_, i) => i % 2 ? 'Tag' : 'TAG');
      tables.tasks.insertNew({ ...task('b'), tags: [...tags, 'other'] }, 1);
      tables.tasks.insertNew({ ...task('c'), tags: ['tag', 'other'] }, 2);
      tables.tasks.insertNew({ ...task('d'), tags: ['tag'], archivedAt: at }, 3);
      const query = new ProjectStatsQuery(db);
      expect(query.read().p1!.labels).toEqual({ tag: 3, other: 2 });
    } finally { db.close(); }
  });

  it('uses committed board totals only for matching filters and retains private session counts', () => {
    const root = mkdtempSync(join(tmpdir(), 'aiws-capture-')); roots.push(root);
    const store = new ControlStore(root); stores.push(store);
    store.state.projects.push(project('p1'), project('p2'));
    store.state.tasks.push(task('a'), { ...task('b'), sessionContinuation: true }, { ...task('c'), archivedAt: at },
      { ...task('d'), archivedAt: at, sessionContinuation: true }, { ...task('e', 'p2'), status: 'done' });
    store.save();
    const page = (query: TaskPageQuery) => store.pages().tasks({ limit: 1, ...query });
    const board = { projectIds: ['p1', 'p1'], statuses: ['backlog', 'backlog'] };
    const filters = [board, { ...board, sessionContinuation: false }, { archived: true }, { archived: true, sessionContinuation: false },
      {}, { projectIds: [] }, { statuses: [] }, { projectIds: ['p2', 'p1'], statuses: ['done', 'backlog'] }];
    const totals = () => filters.map((query) => page(query).total);
    const expected = totals();
    expect(expected).toEqual([2, 1, 2, 1, 3, 0, 0, 3]);
    store.projectStats();
    const count = store.read((tables) => vi.spyOn(tables.tasks, 'count'))!;
    expect(totals()).toEqual(expected);
    expect(page({ ...board, cursor: page(board).nextCursor! }).total).toBe(2);
    store.state.runs.push(run('r', 'a')); store.save(); store.projectStats();
    expect(totals()).toEqual(expected);
    store.records.task('b')!.projectId = 'p2';
    delete store.records.task('d')!.archivedAt;
    store.save();
    expect(totals()).toEqual([2, 1, 1, 1, 4, 0, 0, 4]);
    store.records.removeTasks(new Set(['b', 'd'])); store.save();
    expect(totals()).toEqual([1, 1, 1, 1, 2, 0, 0, 2]);
    expect(count).not.toHaveBeenCalled();
    expect(page({ statuses: ['done'], archived: true }).total).toBe(0);
    expect(page({ sessionContinuation: true }).total).toBe(0);
    expect(page({ archived: 'all' }).total).toBe(3);
    expect(page({ q: 'e' }).total).toBe(1);
    expect(page({ ids: ['e'] }).total).toBe(1);
    expect(page({ milestoneId: 'm' }).total).toBe(0);
    expect(page({ updatedSince: '2026-02-01T00:00:00Z' }).total).toBe(0);
    expect(count).toHaveBeenCalledTimes(7);
    count.mockRestore();
  });

  it('reuses label counts only until a tag, archive flag, task owner or tagged task changes', () => {
    const root = mkdtempSync(join(tmpdir(), 'aiws-capture-')); roots.push(root);
    const store = new ControlStore(root); stores.push(store);
    store.state.projects.push(project('p1'), project('p2'));
    store.state.tasks.push({ ...task('t1'), tags: ['one'] }, task('t2'), task('t3', 'p2'));
    store.save();
    const labels = (projectId = 'p1') => store.projectStats()[projectId]!.labels;
    const first = labels();
    const change = (fields: Partial<Task>) => { Object.assign(store.records.task('t1')!, fields); store.save(); };
    change({ title: 'New', status: 'done', updatedAt: '2026-03-01T00:00:00.000Z' });
    expect(labels()).toBe(first);
    expect(store.projectStats().p1!.statuses.done).toBe(1);
    change({ tags: ['two', 'TWO'] });
    change({ title: 'Next' });
    expect(labels()).toEqual({ two: 1 });
    expect(first).toEqual({ one: 1 });
    change({ archivedAt: at });
    expect(labels()).toEqual({});
    delete store.records.task('t1')!.archivedAt; store.save();
    expect(labels()).toEqual({ two: 1 });
    change({ projectId: 'p2' });
    expect(labels()).toEqual({});
    expect(labels('p2')).toEqual({ two: 1 });
    store.records.removeTasks(new Set(['t1'])); store.save();
    expect(labels('p2')).toEqual({});
  });

  it('reports the records each commit wrote, with what they were before, and nothing for a write that changed nothing', () => {
    const root = mkdtempSync(join(tmpdir(), 'aiws-capture-')); roots.push(root);
    const store = new ControlStore(root); stores.push(store);
    const commits: Array<Record<string, Record<string, unknown>>> = [];
    store.onCommit((changes) => commits.push(plain(changes)));
    const state = store.state;
    state.projects.push(project('p1'), project('p2')); state.tasks.push(task('t1'), task('t2'), task('t3', 'p2')); state.runs.push(run('r1', 't1')); state.questions.push(question('q1', 'r1', 't1'));
    store.save();
    expect(commits.pop()).toMatchObject({ projects: { p1: { op: 'insert' }, p2: { op: 'insert' } }, tasks: { t1: { op: 'insert' }, t3: { op: 'insert' } }, runs: { r1: { op: 'insert' } }, questions: { q1: { op: 'insert' } } });

    store.save();
    expect(commits).toEqual([]);

    const t1 = store.records.task('t1')!; t1.status = 'ready'; t1.updatedAt = '2026-01-02T00:00:00.000Z'; store.records.run('r1')!.status = 'completed';
    store.save();
    expect(commits.pop()).toEqual({ tasks: { t1: { op: 'update', oldStatus: 'backlog', oldUpdatedAt: at, oldProjectId: 'p1' } }, runs: { r1: { op: 'update', oldStatus: 'running', oldTaskId: 't1' } } });

    // A change in a child table (the task's tags) is the task's change; a reorder moves the records.
    store.records.task('t2')!.tags = ['a', 'b'];
    state.projects.reverse();
    store.save();
    expect(commits.pop()).toMatchObject({ tasks: { t2: { op: 'update', oldStatus: 'backlog' } }, projects: { p1: { op: 'update', moved: true }, p2: { op: 'update', moved: true } } });

    // Deleting a project takes its task with it; a deleted question is reported once.
    state.projects.splice(state.projects.findIndex((item) => item.id === 'p2'), 1); store.records.removeTasks(new Set(['t3'])); store.records.removeTasks(new Set([store.records.questions()[0]!.taskId]));
    store.save();
    const deleted = commits.pop()!;
    expect(deleted.projects!.p2).toMatchObject({ op: 'delete' });
    expect(deleted.tasks!.t3).toMatchObject({ op: 'delete' });
    expect(deleted.questions).toEqual({ q1: { op: 'delete', oldTaskId: 't1' } });
    expect(commits).toEqual([]);
  });
});

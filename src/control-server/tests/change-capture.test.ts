import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ControlStore } from '../store.js';
import { DatabaseSync } from 'node:sqlite';
import { ChangeCapture, type CapturedChanges } from '../db/change-capture.js';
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
  it('rolls back the label invalidation together with a failed record savepoint', () => {
    const db = new DatabaseSync(':memory:');
    try {
      createSchema(db);
      const tables = openRepositories(db);
      tables.projects.insertNew(project('p1'), 0);
      tables.tasks.insertNew({ ...task('t1'), tags: ['tag'] }, 0);
      const capture = new ChangeCapture(db);
      db.exec(`BEGIN; UPDATE tasks SET title = 'edited'; SAVEPOINT one;
        DELETE FROM task_tags; ROLLBACK TO one; RELEASE one; COMMIT;`);
      const kept = capture.take();
      expect(kept.of('tasks').size).toBe(1);
      expect(kept.labelsChanged).toBe(false);
      db.exec("BEGIN; DELETE FROM task_tags; UPDATE tasks SET status = 'done'; COMMIT;");
      expect(capture.take().labelsChanged).toBe(true);
    } finally { db.close(); }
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

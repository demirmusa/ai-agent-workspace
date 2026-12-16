import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { StatePatches } from '../http/state-patches.js';
import { ControlStore } from '../store.js';
import { DirtyRecords, onMissedChange, StateChanges, SWEEP_SLICES, type MissedChangeError, type StateChange } from '../state-changes.js';
import type { ControlState, Project, Question, Run, Task } from '../types.js';

const roots: string[] = [], stores: ControlStore[] = [];
const open = (): ControlStore => { const root = mkdtempSync(join(tmpdir(), 'aiws-changes-')); roots.push(root); const store = new ControlStore(root); stores.push(store); return store; };
afterEach(() => {
  onMissedChange(); vi.useRealTimers(); vi.unstubAllEnvs();
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
/** Turns the check off, so the marked path runs alone and is compared with the full one by the test. */
const marksOnly = (): void => { vi.stubEnv('VITEST', ''); vi.stubEnv('AIWS_DEBUG_STATE_DIFF', ''); };

const at = '2026-01-01T00:00:00.000Z';
const project = (id: string): Project => ({ id, name: id, description: '', repositoryPath: `/repo/${id}`, connection: null, createdAt: at, updatedAt: at });
const task = (id: string, projectId = 'p1'): Task => ({ id, projectId, title: id, description: '', status: 'backlog', priority: 0, provider: 'codex', dependsOn: [], createdAt: at, updatedAt: at } as unknown as Task);
const run = (id: string, taskId: string): Run => ({ id, taskId, provider: 'codex', status: 'running', startedAt: at, executionMode: 'native', terminalMode: 'pty', pendingCommands: [], continuation: 0 } as Run);
const question = (id: string, runId: string, taskId: string): Question => ({ id, runId, taskId, text: id, kind: 'question', source: 'agent', answer: null, status: 'pending', createdAt: at, answeredAt: null });
type Collections = Pick<ControlState, 'projects' | 'tasks' | 'runs' | 'questions'> & { settings?: Record<string, unknown> };
const fixture = (): Collections => ({
  projects: [project('p1'), project('p2')],
  tasks: [task('t1'), task('t2'), task('t3', 'p2')],
  runs: [run('r1', 't1'), run('r2', 't2'), run('r3', 't1')],
  questions: [question('q1', 'r1', 't1'), question('q2', 'r2', 't2')],
});
const find = <T extends { id: string }>(items: T[], id: string): T => items.find((item) => item.id === id)!;

/** Creates, updates, reorders and deletes across tasks, runs, questions and projects, each with the change its code would name. */
const script: Array<[string, (state: Collections) => StateChange | undefined]> = [
  ['create a task and a run', (state) => { state.tasks.push(task('t4')); state.runs.push(run('r4', 't4')); return {}; }],
  ['rename a task', (state) => { find(state.tasks, 't2').title = 'Renamed'; return { tasks: ['t2'] }; }],
  ['change a run and a question through their task', (state) => { find(state.runs, 'r3').status = 'waiting'; find(state.questions, 'q1').status = 'answered'; find(state.tasks, 't1').status = 'waiting'; return { tasks: [find(state.tasks, 't1')] }; }],
  ['change a run by its id', (state) => { find(state.runs, 'r2').status = 'completed'; return { runs: ['r2'] }; }],
  ['reorder tasks', (state) => { state.tasks.unshift(state.tasks.splice(2, 1)[0]!); return {}; }],
  ['move and change a task at once', (state) => { const moved = state.tasks.pop()!; moved.title = 'Moved'; state.tasks.splice(1, 0, moved); return { tasks: [moved] }; }],
  ['delete a run and a question', (state) => { state.runs = state.runs.filter((item) => item.id !== 'r1'); state.questions.splice(0, 1); return {}; }],
  ['rename a project', (state) => { find(state.projects, 'p2').name = 'Second'; return { projects: ['p2'] }; }],
  ['delete a project and its task', (state) => { state.projects = state.projects.filter((item) => item.id !== 'p2'); state.tasks = state.tasks.filter((item) => item.projectId !== 'p2'); return {}; }],
  ['ask and answer a question', (state) => { state.questions.push(question('q3', 'r4', 't4')); find(state.questions, 'q2').status = 'cancelled'; return { questions: ['q2'] }; }],
  ['change only a top-level value', (state) => { state.settings = { theme: 'dark' }; return {}; }],
  ['change several records without naming them', (state) => { find(state.tasks, 't4').title = 'Unnamed'; find(state.runs, 'r4').status = 'completed'; find(state.projects, 'p1').name = 'First'; return undefined; }],
  ['nothing', () => ({})],
  ['clear a collection', (state) => { state.questions = []; return {}; }],
];

describe('dirty records', () => {
  it('marks listed records, a task with its runs and questions, and everything without a change', () => {
    const dirty = new DirtyRecords();
    dirty.add({ tasks: ['t1'], projects: [{ id: 'p1' }] });
    expect([dirty.has('tasks', 't1'), dirty.has('projects', 'p1'), dirty.has('runs', 'r1', 't1'), dirty.has('questions', 'q1', 't1')]).toEqual([true, true, true, true]);
    expect([dirty.has('tasks', 't2'), dirty.has('runs', 'r2', 't2'), dirty.has('projects', 'p2'), dirty.has('schedules', 't1', 't1'), dirty.all]).toEqual([false, false, false, false, false]);
    dirty.add(); expect([dirty.all, dirty.has('tasks', 't2')]).toEqual([true, true]);
    const full = new DirtyRecords(); full.add({ full: true }); expect(full.all).toBe(true);
  });

  it('gives every consumer its own set, which starts with everything', () => {
    const changes = new StateChanges(), first = changes.consumer();
    expect(first.take().all).toBe(true);
    const second = changes.consumer();
    changes.mark({ runs: ['r1'] });
    expect(first.take().has('runs', 'r1')).toBe(true); expect(first.take().has('runs', 'r1')).toBe(false);
    const taken = second.take(); expect([taken.all, taken.has('runs', 'r9')]).toEqual([true, true]);
  });
});

describe('marked state patches', () => {
  it('equal the full comparison over a scripted sequence of mutations', () => {
    marksOnly();
    const state = fixture(), changes = new StateChanges(), consumer = changes.consumer(), marked = new StatePatches(), full = new StatePatches();
    const view = (): Record<string, unknown> => ({ ...state });
    expect(marked.next(view(), consumer.take())).toEqual(full.next(view()));
    for (const [name, mutate] of script) {
      changes.mark(mutate(state));
      expect(marked.next(view(), consumer.take()), name).toEqual(full.next(view()));
    }
  });

  it('reports a record changed without a mark and still sends it', () => {
    const missed: MissedChangeError[] = []; onMissedChange((error) => missed.push(error));
    const state = fixture(), patches = new StatePatches(), dirty = (change: StateChange) => { const value = new DirtyRecords(); value.add(change); return value; };
    patches.next({ ...state });
    find(state.tasks, 't2').title = 'Unmarked'; find(state.runs, 'r1').status = 'completed';
    expect(patches.next({ ...state }, dirty({ runs: ['r1'] }))).toEqual({ patch: { collections: { tasks: { upsert: [find(state.tasks, 't2')] }, runs: { upsert: [find(state.runs, 'r1')] } } } });
    expect(missed.map((error) => [error.where, error.collection, error.id])).toEqual([['broadcast', 'tasks', 't2']]);
    expect(patches.next({ ...state }, dirty({}))).toEqual({ patch: {} });
  });

  it('finds an unmarked change by its sweep within one round of slices', () => {
    marksOnly();
    const state = fixture(), patches = new StatePatches();
    patches.next({ ...state });
    find(state.tasks, 't3').title = 'Unmarked';
    let passes = 0, patch: unknown;
    do { passes++; patch = patches.next({ ...state }, new DirtyRecords()); } while (JSON.stringify(patch) === '{"patch":{}}' && passes < SWEEP_SLICES * 2);
    expect(passes).toBeLessThanOrEqual(SWEEP_SLICES);
    expect(patch).toEqual({ patch: { collections: { tasks: { upsert: [find(state.tasks, 't3')] } } } });
  });
});

describe('marked saves', () => {
  const persisted = (store: ControlStore): unknown => { const stored = store.readPersisted(); return [stored.projects, stored.tasks, stored.runs, stored.questions]; };
  const memory = (store: ControlStore): unknown => JSON.parse(JSON.stringify([store.state.projects, store.state.tasks, store.state.runs, store.state.questions]));
  const load = (store: ControlStore): Collections => { const value = fixture(); Object.assign(store.state, value); store.save(); return store.state as unknown as Collections; };

  it('write the same rows as a full save over a scripted sequence of mutations', () => {
    marksOnly(); vi.useFakeTimers();
    const marked = open(), full = open(), markedState = load(marked), fullState = load(full);
    for (const [name, mutate] of script) {
      marked.scheduleSave(mutate(markedState)); vi.advanceTimersByTime(200);
      mutate(fullState); full.save();
      expect(persisted(marked), name).toEqual(memory(marked));
      expect(persisted(marked), name).toEqual(persisted(full));
    }
  });

  it('report a record changed without a mark and still write it', () => {
    vi.useFakeTimers();
    const missed: MissedChangeError[] = []; onMissedChange((error) => missed.push(error));
    const store = open(), state = load(store);
    find(state.runs, 'r2').status = 'failed'; find(state.questions, 'q2').text = 'Marked';
    store.scheduleSave({ questions: ['q2'] }); vi.advanceTimersByTime(200);
    expect(missed.map((error) => [error.where, error.collection, error.id])).toEqual([['save', 'runs', 'r2']]);
    expect(persisted(store)).toEqual(memory(store));
  });

  it('pick up an unmarked change by their sweep, and an explicit save compares everything', () => {
    marksOnly(); vi.useFakeTimers();
    const store = open(), state = load(store);
    find(state.tasks, 't1').title = 'Swept';
    let saves = 0;
    while (find(store.readPersisted().tasks, 't1').title !== 'Swept' && saves < SWEEP_SLICES * 2) { saves++; store.scheduleSave({}); vi.advanceTimersByTime(200); }
    expect(saves).toBeLessThanOrEqual(SWEEP_SLICES);
    find(state.tasks, 't2').title = 'Saved'; store.save();
    expect(persisted(store)).toEqual(memory(store));
  });

  it('save a run whose terminal stream grew without a change call', () => {
    marksOnly(); vi.useFakeTimers();
    const store = open(), state = load(store);
    store.appendTerminal(find(state.runs, 'r1'), 'output');
    store.scheduleSave({}); vi.advanceTimersByTime(200);
    expect(find(store.readPersisted().runs, 'r1').terminalLength).toBe(6);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { StatePatches, type StatePatch } from '../http/state-patches.js';
import { ControlService } from '../service.js';
import { ControlStore } from '../store.js';
import { DirtyRecords, onMissedChange, StateChanges, SWEEP_SLICES, type MissedChangeError, type StateChange } from '../state-changes.js';
import type { BroadcastChanges } from '../db/change-capture.js';
import type { ControlState, Project, Question, Run, Task } from '../types.js';
import { everyRecord } from './helpers/work-records.js';

const roots: string[] = [], stores: ControlStore[] = [], services: ControlService[] = [];
const open = (): ControlStore => { const root = mkdtempSync(join(tmpdir(), 'aiws-changes-')); roots.push(root); const store = new ControlStore(root); stores.push(store); return store; };
afterEach(async () => {
  onMissedChange(); vi.useRealTimers(); vi.unstubAllEnvs();
  for (const service of services.splice(0)) await service.close();
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
/** Turns the check off, so the marked path runs alone and is compared with the full one by the test. */
const marksOnly = (): void => { vi.stubEnv('VITEST', ''); vi.stubEnv('AIWS_DEBUG_STATE_DIFF', ''); };

const at = '2026-01-01T00:00:00.000Z';
const project = (id: string): Project => ({ id, name: id, description: '', repositoryPath: `/repo/${id}`, connection: null, createdAt: at, updatedAt: at });
const task = (id: string, projectId = 'p1'): Task => ({ id, projectId, title: id, description: '', status: 'backlog', priority: 0, provider: 'codex', dependsOn: [], autoStart: false, currentRunId: null, createdAt: at, updatedAt: at });
const run = (id: string, taskId: string): Run => ({ id, taskId, provider: 'codex', status: 'running', startedAt: at, finishedAt: null, exitCode: null, executionMode: 'native', terminalMode: 'pty', pendingCommands: [], continuation: 0 });
const question = (id: string, runId: string, taskId: string): Question => ({ id, runId, taskId, text: id, kind: 'question', source: 'agent', answer: null, status: 'pending', createdAt: at, answeredAt: null });
type Collections = Pick<ControlState, 'projects' | 'tasks' | 'runs' | 'questions'> & { settings?: Record<string, unknown> };
const fixture = (): Collections => ({
  projects: [project('p1'), project('p2')],
  tasks: [task('t1'), task('t2'), task('t3', 'p2')],
  runs: [run('r1', 't1'), run('r2', 't2'), run('r3', 't1')],
  questions: [question('q1', 'r1', 't1'), question('q2', 'r2', 't2')],
});
const find = <T extends { id: string }>(items: T[], id: string): T => items.find((item) => item.id === id)!;

/**
 * Creates, updates, reorders and deletes across tasks, runs, questions and projects, each with the change its code would
 * name. Tasks, runs and questions keep their stored places and are deleted only through `removeTasks`.
 */
const script: Array<[string, (state: Collections, store: ControlStore) => StateChange]> = [
  ['create a task and a run', (state) => { state.tasks.push(task('t4')); state.runs.push(run('r4', 't4')); return {}; }],
  ['rename a task', (state) => { find(state.tasks, 't2').title = 'Renamed'; return { tasks: ['t2'] }; }],
  ['change a run and a question through their task', (state) => { find(state.runs, 'r3').status = 'waiting'; find(state.questions, 'q1').status = 'answered'; find(state.tasks, 't1').status = 'waiting'; return { tasks: [find(state.tasks, 't1')] }; }],
  ['change a run by its id', (state) => { find(state.runs, 'r2').status = 'completed'; return { runs: ['r2'] }; }],
  ['reorder tasks', (state) => { state.tasks.unshift(state.tasks.splice(2, 1)[0]!); return {}; }],
  ['move and change a task at once', (state) => { const moved = state.tasks.pop()!; moved.title = 'Moved'; state.tasks.splice(1, 0, moved); return { tasks: [moved] }; }],
  ['delete a task with its run and question', (_state, store) => { store.records.removeTasks(new Set(['t1'])); return {}; }],
  ['rename a project', (state) => { find(state.projects, 'p2').name = 'Second'; return { projects: ['p2'] }; }],
  ['delete a project and its task', (state, store) => { store.records.removeTasks(new Set(state.tasks.filter((item) => item.projectId === 'p2').map((item) => item.id))); state.projects = state.projects.filter((item) => item.id !== 'p2'); return {}; }],
  ['ask and answer a question', (state) => { state.questions.push(question('q3', 'r4', 't4')); find(state.questions, 'q2').status = 'cancelled'; return { questions: ['q2'] }; }],
  ['change only a top-level value', (state) => { state.settings = { theme: 'dark' }; return {}; }],
  ['change several records with a full change', (state) => { find(state.tasks, 't4').title = 'Unnamed'; find(state.runs, 'r4').status = 'completed'; find(state.projects, 'p1').name = 'First'; return { full: true }; }],
  ['nothing', () => ({})],
  ['delete every task', (state, store) => { store.records.removeTasks(new Set(state.tasks.map((item) => item.id))); return {}; }],
];

describe('dirty records', () => {
  it('marks listed records, a task with its runs and questions, and everything with full', () => {
    const dirty = new DirtyRecords();
    dirty.add({ tasks: ['t1'], projects: [{ id: 'p1' }] });
    expect([dirty.has('tasks', 't1'), dirty.has('projects', 'p1'), dirty.has('runs', 'r1', 't1'), dirty.has('questions', 'q1', 't1')]).toEqual([true, true, true, true]);
    expect([dirty.has('tasks', 't2'), dirty.has('runs', 'r2', 't2'), dirty.has('projects', 'p2'), dirty.has('schedules', 't1', 't1'), dirty.all]).toEqual([false, false, false, false, false]);
    dirty.add({ full: true }); expect([dirty.all, dirty.has('tasks', 't2')]).toEqual([true, true]);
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

describe('marked saves', () => {
  const persisted = (store: ControlStore): unknown => { const stored = store.readPersisted(); return [stored.projects, stored.tasks, stored.runs, stored.questions]; };
  /** The records in memory, the work collections in their stored places (the array order is not their place). */
  const memory = (store: ControlStore): unknown => {
    const placed = <T extends { id: string }>(items: T[], stored: T[]): T[] => { const at = new Map(stored.map((item, index) => [item.id, index])); return [...items].sort((a, b) => (at.get(a.id) ?? Infinity) - (at.get(b.id) ?? Infinity)); };
    const stored = store.readPersisted(), state = view(store);
    return JSON.parse(JSON.stringify([state.projects, placed(state.tasks, stored.tasks), placed(state.runs, stored.runs), placed(state.questions, stored.questions)]));
  };
  /**
   * The store's collections as the script edits them: reading tasks, runs or questions reads every one into memory first
   * (memory holds only the working set), in collection order.
   */
  const view = (store: ControlStore): Collections => {
    const state = store.state as unknown as Collections;
    // The array in memory, holding every record in collection order.
    const all = <T>(memory: T[], records: T[]): T[] => { memory.splice(0, memory.length, ...records); return memory; };
    return {
      get projects() { return state.projects; }, set projects(value) { state.projects = value; },
      get tasks() { return all(store.state.tasks, store.records.tasks()); }, get runs() { return all(store.state.runs, store.records.runs()); }, get questions() { return all(store.state.questions, store.records.questions()); },
      get settings() { return state.settings; }, set settings(value) { state.settings = value; },
    } as Collections;
  };
  const load = (store: ControlStore): Collections => { const value = fixture(); Object.assign(store.state, value); store.save(); return view(store); };

  it('write the same rows as a full save over a scripted sequence of mutations', () => {
    marksOnly(); vi.useFakeTimers();
    const marked = open(), full = open(), markedState = load(marked), fullState = load(full);
    for (const [name, mutate] of script) {
      marked.scheduleSave(mutate(markedState, marked)); vi.advanceTimersByTime(200);
      mutate(fullState, full); full.save();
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

  it('store an edit to a record that left memory while something still held it', () => {
    vi.useFakeTimers();
    const missed: MissedChangeError[] = []; onMissedChange((error) => missed.push(error));
    const store = open(); load(store);
    const held = store.records.task('t3')!;
    vi.advanceTimersByTime(60_000);
    expect(store.records.peek('tasks', 't3')).toBeUndefined();
    held.title = 'Held';
    store.scheduleSave({}); vi.advanceTimersByTime(200);
    expect(missed.map((error) => [error.where, error.collection, error.id])).toEqual([['save', 'tasks', 't3']]);
    expect(store.records.peek('tasks', 't3')).toBe(held);
    vi.advanceTimersByTime(200);
    expect(find(store.readPersisted().tasks, 't3').title).toBe('Held');
  });

  it('reads only the latest runs, preserving ties, insertion order and unsaved usage over SQL totals', () => {
    const store = open();
    const ended = (id: string, fields: Partial<Run> = {}): Run => ({
      ...run(id, 'active'), status: 'completed', finishedAt: at,
      usage: { inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 1, costUsd: 1, recordedAt: at }, ...fields,
    });
    store.state.projects.push(project('p1'));
    store.state.tasks.push({ ...task('active'), status: 'review' });
    store.state.runs = [ended('first'), ended('tie', { startedAt: '2026-01-01T02:00:00.000+02:00' }),
      ended('command', { provider: 'command', startedAt: '2026-01-02T00:00:00.000Z' }),
      ...Array.from({ length: 510 }, (_, i) => ended('old' + i, { startedAt: '2025-01-01T00:00:00.000Z' }))];
    store.state.runs[1]!.usage!.inputTokens = Number.MAX_SAFE_INTEGER;
    store.save(); store.close(); stores.splice(stores.indexOf(store), 1);
    const reopened = new ControlStore(store.directory); stores.push(reopened);
    expect(reopened.state.runs.map((item) => item.id)).toEqual(['first', 'command']);
    expect(reopened.records.latestRun('active')?.id).toBe('old509');
    expect(reopened.state.runs).toHaveLength(3);
    const usage = reopened.records.run('first')!.usage!;
    usage.costUsd = null; usage.totalTokens = 4;
    const total = { runs: 513, costUsd: 512, costComplete: false, totalTokens: 516 };
    expect(reopened.records.runUsage(['active', 'active']).get('active')).toMatchObject(total);
    usage.totalTokens++;
    expect(reopened.records.runUsage(['active']).get('active')?.totalTokens).toBe(517);
    usage.totalTokens--;
    expect(reopened.records.runUsage(['active']).get('active')).toMatchObject(total);
    expect(reopened.records.runUsage().get('active')!.inputTokens).toBeGreaterThan(Number.MAX_SAFE_INTEGER);
    expect(reopened.records.runs({ taskId: 'active' })).toHaveLength(513);
    expect(reopened.records.runUsage(['active']).get('active')).toMatchObject(total);
    expect(reopened.records.runUsage().get('active')).toMatchObject(total);
    reopened.markChanged({ runs: ['first'] });
  });

  it('leave the runs of removed tasks out of usage and session ids before the save deletes them', () => {
    vi.useFakeTimers();
    const store = open(), state = load(store);
    const ended: Run = { ...run('r5', 't3'), status: 'completed', finishedAt: at, sessionId: 'SESSION-5', usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 2, costUsd: null, recordedAt: at } };
    state.runs.push(ended); store.save(); vi.advanceTimersByTime(60_000);
    expect(store.records.peek('runs', 'r5')).toBeUndefined();
    expect(store.records.runUsage(['t3']).get('t3')).toMatchObject({ runs: 1, totalTokens: 2 });
    expect(store.records.runSessionIds(['session-5']).has('session-5')).toBe(true);
    store.records.removeTasks(new Set(['t3']));
    expect(store.records.runUsage(['t3']).size).toBe(0);
    expect(store.records.runSessionIds(['session-5']).has('session-5')).toBe(false);
  });

  it('looks up only candidate session IDs and matching continuations, including pending edits', () => {
    const store = open();
    store.state.projects.push(project('p1'));
    const resume = { provider: 'codex' as const, sessionId: 'SESSION-A', sourceId: 'source', initialMessage: '' };
    store.state.tasks.push({ ...task('a'), historyResume: resume }, { ...task('b'), historyResume: { ...resume, provider: 'claude' } });
    store.state.runs.push(...['a', 'b'].map((id) => ({ ...run('r' + id, id), status: 'completed' as const, finishedAt: at, sessionId: 'SESSION-' + id })));
    store.save(); store.close(); stores.splice(stores.indexOf(store), 1);
    const reopened = new ControlStore(store.directory); stores.push(reopened);
    const records = reopened.records;
    expect(records.runSessionIds([])).toEqual(new Set());
    expect(records.runSessionIds(['sEsSiOn-a', 'session-A', 'missing'])).toEqual(new Set(['session-a']));
    expect(reopened.state.runs).toHaveLength(0);
    const resumedSession = { provider: resume.provider, sessionId: 'session-a' };
    expect(records.tasks({ resumedSession }).map((item) => item.id)).toEqual(['a']);
    expect(reopened.state.tasks).toHaveLength(1);
    const a = records.task('a')!, current = records.run('ra')!;
    current.sessionId = 'New-Id';
    a.historyResume!.sessionId = current.sessionId;
    reopened.markChanged({ tasks: [a] });
    expect(records.tasks({ resumedSession })).toHaveLength(0);
    expect(records.tasks({ resumedSession: { ...resumedSession, sessionId: 'new-id' } })).toEqual([a]);
    expect(records.runSessionIds(['session-a', 'NEW-ID', 'session-b'])).toEqual(new Set(['new-id', 'session-b']));
    delete current.sessionId;
    expect(records.runSessionIds(['session-a', 'new-id'])).toEqual(new Set());
  });

  it('probes exact continuation IDs without loading other providers or case variants and honors pending edits and removals', () => {
    const store = open();
    store.state.projects.push(project('p1'));
    const resume = { provider: 'opencode' as const, sessionId: 'opaque-İD', sourceId: '', initialMessage: '', recorded: true };
    store.state.tasks.push({ ...task('match'), historyResume: resume },
      { ...task('other-case'), historyResume: { ...resume, sessionId: 'opaque-İd' } },
      { ...task('other-provider'), historyResume: { ...resume, provider: 'claude' } });
    store.save(); store.close(); stores.splice(stores.indexOf(store), 1);
    const reopened = new ControlStore(store.directory); stores.push(reopened);
    const { records } = reopened;
    const find = (sessionId: string) => records.tasks({ resumedSession: { provider: resume.provider, sessionId, exact: true } });
    expect(find(resume.sessionId).map(entry => entry.id)).toEqual(['match']);
    expect(reopened.state.tasks).toHaveLength(1);
    const current = records.task('match')!;
    current.historyResume!.sessionId = 'changed';
    reopened.markChanged({ tasks: [current] });
    expect(find(resume.sessionId)).toEqual([]);
    expect(find('changed')).toEqual([current]);
    records.removeTasks(new Set(['match']));
    expect(find(resume.sessionId)).toEqual([]);
    expect(find('changed')).toEqual([]);
  });

  it('forgets empty polling results after commits and still finds changes before a save', () => {
    marksOnly(); vi.useFakeTimers();
    const store = open(), waiting = () => store.records.tasks({ awaitingSlot: true }).map((item) => item.id);
    store.state.projects.push(project('p1'));
    expect(waiting()).toEqual([]);
    const item = task('slot');
    item.queuedContinuation = { instruction: 'go', confirmationRequired: false, queuedAt: at, awaitingSlot: true };
    store.records.addTasks(item);
    expect(waiting()).toEqual(['slot']);
    vi.advanceTimersByTime(1);
    store.save(); vi.advanceTimersByTime(60_000);
    expect(store.records.peek('tasks', 'slot')).toBeUndefined();
    expect(waiting()).toEqual(['slot']);
    delete item.queuedContinuation;
    store.scheduleSave({ tasks: [item] }); vi.advanceTimersByTime(60_000);
    expect(waiting()).toEqual([]);
  });

  it('stops at the first visible task id and never caches an unsaved edit as an empty table', () => {
    const store = open();
    store.state.projects.push(project('p1'));
    store.state.tasks.push(...['a', 'b'].map((id) => ({ ...task(id), workItem: { number: 42 } })));
    store.save();
    marksOnly();
    const any = () => store.records.anyTask({ projectId: 'p1', workItemNumber: 42 });
    expect(any()).toBe(true);
    expect(store.state.tasks).toHaveLength(0);
    delete store.records.task('a')!.workItem;
    expect(any()).toBe(true);
    expect(store.state.tasks).toHaveLength(1);
    store.records.removeTasks(new Set(['b']));
    expect(any()).toBe(false);
    store.records.task('a')!.workItem = { number: 42 };
    expect(any()).toBe(true);
  });

  it('pages dependency candidates without restoring task graphs and overlays pending edits', () => {
    const store = open();
    store.state.projects.push(project('p1'));
    store.state.tasks.push(...Array.from({ length: 70 }, (_, i) => ({ ...task('task_' + (1000 + i)), title: 'Örnek ' + i })));
    store.state.tasks[2]!.workItem = { number: 77 };
    store.save();
    const page = (offset: number) => store.records.dependencyPage('p1', 'örnek', null, 'task_1005', offset, 2);
    expect(page(60).rows.map((row) => row.id)).toEqual(['task_1061', 'task_1062', 'task_1063']);
    expect(store.records.dependencyPage('p1', '#77', 77, undefined, 0, 1).rows[0]?.number).toBe(77);
    expect(store.records.dependencyPage('p1', '103', 103, undefined, 0, 1).rows[0]?.id).toBe('task_1030');
    expect(store.state.tasks).toHaveLength(0);
    store.records.task('task_1000')!.status = 'done';
    store.records.task('task_1062')!.title = 'other';
    store.records.task('task_1063');
    store.records.removeTasks(new Set(['task_1002']));
    expect(page(59).rows.map((row) => row.id)).toEqual(['task_1063', 'task_1064', 'task_1065']);
    expect(page(66)).toEqual({ rows: [], pastEnd: false });
    expect(page(67)).toEqual({ rows: [], pastEnd: true });
  });

  it('checks project sync timestamps without reading history, including unsaved edits and removals', () => {
    const store = open();
    store.state.projects.push(project('p1'));
    store.state.tasks.push(...['a', 'b'].map((id) => ({ ...task(id), workItem: { number: 42, lastSyncedAt: at } })));
    store.save();
    const summary = () => store.records.syncSummary('p1');
    expect(summary()).toEqual({ count: 2, latest: at, unsynced: false });
    expect(store.state.tasks).toHaveLength(0);
    const edit = store.records.task('a')!;
    edit.updatedAt = '2026-02-01T00:00:00.000Z';
    expect(summary()).toEqual({ count: 2, latest: edit.updatedAt, unsynced: true });
    store.records.removeTasks(new Set(['a']));
    expect(summary()).toEqual({ count: 1, latest: at, unsynced: false });
    expect(store.state.tasks).toHaveLength(0);
  });

  it('find the tasks awaiting delivery in the database as in memory', () => {
    vi.useFakeTimers();
    const store = open();
    const worktree = (fields: Partial<NonNullable<Task['worktree']>> = {}): Task['worktree'] => ({ path: '/wt', branch: 'b', mainBranch: 'main', repositoryPath: '/repo/p1', ...fields });
    const cleaned = worktree({ mergedSha: 'abc', cleanedAt: at });
    const tasks: Array<[string, Partial<Task>, boolean]> = [
      ['nothing', { status: 'done' }, false],
      ['branch', { status: 'review', taskBranch: 'b' }, true],
      ['empty branch', { status: 'review', taskBranch: '' }, false],
      ['pull request', { status: 'done', pullRequest: { number: 4, url: 'u' } as Task['pullRequest'] }, true],
      ['pull request 0', { status: 'done', pullRequest: { number: 0, url: 'u' } as Task['pullRequest'] }, false],
      ['work item', { status: 'done', workItem: { number: 7, url: 'u' } as Task['workItem'] }, true],
      ['worktree', { status: 'completing', worktree: worktree() }, true],
      ['verified', { status: 'done', deliveryVerifiedAt: at, taskBranch: 'b' }, false],
      ['both targets', { status: 'done', taskBranch: 'b', worktree: worktree() }, true],
      ['both verified', { status: 'done', taskBranch: 'b', deliveryVerifiedAt: at, worktree: cleaned }, false],
      ['verified, not done', { status: 'review', deliveryVerifiedAt: at, worktree: cleaned }, true],
      ['verified and cleaned', { status: 'done', deliveryVerifiedAt: at, worktree: cleaned }, false],
      ['verified, not cleaned', { status: 'done', deliveryVerifiedAt: at, worktree: worktree({ mergedSha: 'abc' }) }, true],
      ['verified, cleanup failed', { status: 'done', deliveryVerifiedAt: at, worktree: { ...cleaned!, cleanupError: 'busy' } }, true],
    ];
    Object.assign(store.state, { projects: [project('p1')], tasks: tasks.map(([id, fields]) => ({ ...task(id), ...fields })), runs: [], questions: [] });
    store.save(); vi.advanceTimersByTime(60_000);
    expect(store.records.peek('tasks', 'pull request')).toBeUndefined();
    const expected = tasks.filter(([, , awaiting]) => awaiting).map(([id]) => id);
    expect(store.records.tasks({ awaitingDelivery: true }).map((item) => item.id)).toEqual(expected);
    const done = tasks.filter(([, fields, awaiting]) => awaiting && fields.status === 'done').map(([id]) => id);
    expect(store.records.tasks({ statuses: ['done'], awaitingDelivery: true }).map(item => item.id)).toEqual(done);
    expect(store.records.tasks({ statuses: [], awaitingDelivery: true })).toEqual([]);
  });

  it('find blocked tasks, tasks inheriting another provider and the latest continuation in the database as in memory', () => {
    vi.useFakeTimers();
    const store = open();
    const tasks: Array<[string, Partial<Task>, boolean, boolean]> = [
      ['inherits', { provider: 'codex' }, false, true],
      ['same provider', { provider: 'claude' }, false, false],
      ['blocked', { provider: 'codex', dependsOn: ['inherits'] }, true, true],
      ['agent', { provider: 'codex', agentId: 'agent_a' }, false, false],
      ['empty agent', { provider: 'codex', agentId: '' }, false, true],
      ['override', { provider: 'codex', providerOverride: 'codex' }, false, false],
      ['command', { provider: 'codex', command: { executable: 'x', args: [] } }, false, false],
      ['current run', { provider: 'codex', currentRunId: 'r1' }, false, false],
      ['queued', { provider: 'claude', queuedContinuation: { instruction: 'go', confirmationRequired: false, queuedAt: '2026-01-02T00:00:00.000Z' } }, false, false],
      ['holds slot', { provider: 'claude', status: 'review', queuedContinuation: { instruction: 'go', confirmationRequired: false, queuedAt: '2026-01-01T00:00:00.000Z', awaitingSlot: true } }, false, false],
    ];
    Object.assign(store.state, { projects: [project('p1')], tasks: tasks.map(([id, fields]) => ({ ...task(id), ...fields })), runs: [], questions: [] });
    store.save(); vi.advanceTimersByTime(60_000);
    expect(store.records.peek('tasks', 'inherits')).toBeUndefined();
    expect(store.records.tasks({ withDependencies: true }).map((item) => item.id)).toEqual(tasks.filter(([, , blocked]) => blocked).map(([id]) => id));
    expect(store.records.tasks({ projectId: 'p1', inheritsProviderOtherThan: 'claude' }).map((item) => item.id)).toEqual(tasks.filter(([, , , inherits]) => inherits).map(([id]) => id));
    expect(store.records.latestContinuationQueuedAt()).toBe(Date.parse('2026-01-02T00:00:00.000Z'));
    expect(store.records.tasks({ awaitingSlot: true }).map((item) => item.id)).toEqual(['holds slot']);
    // The blocked open tasks (kept outside the change check until tasks change).
    const priority = store.records.priorityTasks();
    expect(priority.map((item) => item.id)).toEqual(['blocked']);
    const unblocked = store.records.task('blocked')!; unblocked.dependsOn = []; store.markChanged({ tasks: [unblocked] });
    expect(store.records.priorityTasks()).toEqual([]);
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

describe('broadcasts and saves of the service', () => {
  type Client = Record<string, unknown>;
  const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  /** Applies a broadcast to a client's copy the way the interface does. */
  const apply = (client: Client | undefined, message: { state: Client } | { patch: StatePatch }): Client => {
    if ('state' in message) { const { events: _events, messages: _messages, ...rest } = message.state; return copy(rest); }
    const next = client!;
    for (const [key, value] of Object.entries(message.patch.values ?? {})) { if (value === null) delete next[key]; else next[key] = copy(value); }
    for (const [key, patch] of Object.entries(message.patch.collections ?? {})) {
      const records = new Map(((next[key] ?? []) as Array<{ id: string }>).map((record) => [record.id, record]));
      for (const record of patch.upsert ?? []) records.set((record as { id: string }).id, copy(record) as { id: string });
      for (const id of patch.remove ?? []) records.delete(id);
      next[key] = (patch.order ?? [...records.keys()]).map((id) => records.get(id));
    }
    return next;
  };
  const waitFor = async (predicate: () => boolean): Promise<void> => {
    const deadline = Date.now() + 10_000;
    while (!predicate()) { if (Date.now() > deadline) throw new Error('Timed out.'); await new Promise((resolve) => setTimeout(resolve, 25)); }
  };

  it('keep patches and saved rows equal to the full state through a scripted session', async () => {
    const missed: MissedChangeError[] = []; onMissedChange((error) => missed.push(error));
    const root = mkdtempSync(join(tmpdir(), 'aiws-changes-')); roots.push(root);
    const repository = join(root, 'repo'); mkdirSync(repository);
    const service = await ControlService.open({ dataDir: join(root, 'data') }); services.push(service);
    const patches = new StatePatches(); let client: Client | undefined, broadcasts = 0;
    service.on('change', (state: Client, _delta: unknown, changes: BroadcastChanges) => { client = apply(client, patches.next(state, changes)); broadcasts++; });
    const command = { executable: process.execPath, args: ['-e', 'let n=0;const t=setInterval(()=>{console.log("line "+n++);if(n>40){clearInterval(t);process.exit(0)}},25);process.stdin.resume()'] };
    // Each step is broadcast and saved on its own: a broadcast follows within 40 ms and a save after 150 ms.
    const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 200));
    service.updateSettings({ systemEnabled: false }); await settle();
    const project = service.createProject({ name: 'Marks', repositoryPath: repository }); await settle();
    service.updateProject(project.id, { name: 'Marked' }); await settle();
    const first = service.createTask({ projectId: project.id, title: 'First', provider: 'command', command, status: 'ready' });
    const second = service.createTask({ projectId: project.id, title: 'Second', provider: 'command', command, status: 'ready' });
    const third = service.createTask({ projectId: project.id, title: 'Third', status: 'backlog', tags: ['perf'] }); await settle();
    service.updateTask(third.id, { title: 'Third, renamed' }); await settle();
    service.reorderReadyTasks({ projectId: project.id, taskIds: [second.id, first.id] }); await settle();
    service.setTasksArchived({ taskIds: [third.id], archived: true }); await settle();
    service.postMessage(third.id, { text: 'A note.' }); await settle();
    service.deleteTask(second.id); await settle();
    service.updateSettings({ systemEnabled: true });
    const run = service.startTask(first.id); await settle();
    const question = service.ask(run.id, { text: 'Continue?' }); await settle();
    service.answer(question.id, { answer: 'Yes.' });
    await waitFor(() => service.run(run.id).status === 'completed'); await settle();
    expect(broadcasts).toBeGreaterThan(10);
    await service.store.flush();
    const { events: _events, messages: _messages, ...view } = service.publicState(true) as unknown as Client;
    expect(client).toEqual(copy(view));
    const stored = service.store.readPersisted(), records = everyRecord(service.store);
    expect(copy([stored.projects, stored.tasks, stored.runs, stored.questions])).toEqual(copy([service.store.state.projects, records.tasks, records.runs.map(({ terminalOutput: _output, ...item }) => item), records.questions]));
    expect(missed).toEqual([]);
  }, 20_000);
});

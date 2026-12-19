import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { ControlStore, databaseStatistics, emptyControlState } from '../store.js';
import type { ControlState, Project, ProjectTerminal, Run, Task } from '../types.js';
import * as fixtures from './fixtures/db-records.js';

const roots: string[] = []; const stores: ControlStore[] = [];
const directory = () => { const root = mkdtempSync(join(tmpdir(), 'aiws-store-')); roots.push(root); return root; };
const open = (root: string) => { const store = new ControlStore(root); stores.push(store); return store; };
const reopen = (store: ControlStore) => { store.close(); stores.splice(stores.indexOf(store), 1); return open(store.directory); };
const at = new Date().toISOString();
const task = (id: string): Task => ({ id, projectId: 'project_1', title: id, description: '', status: 'backlog', priority: 0, provider: 'codex', dependsOn: [], autoStart: false, currentRunId: null, createdAt: at, updatedAt: at });
/** The project the test tasks belong to: a task is stored only while its project is. */
const project = (root: string): Project => ({ id: 'project_1', name: 'Project', description: '', repositoryPath: root, connection: null, createdAt: at, updatedAt: at });
const run = (id: string, taskId: string): Run => ({ id, taskId, provider: 'codex', status: 'completed', startedAt: at, finishedAt: at, exitCode: 0, executionMode: 'native', terminalMode: 'pty', pendingCommands: [], continuation: 0 });
afterEach(() => { for (const store of stores.splice(0)) store.close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('SQLite control store', () => {
  it('defaults new and legacy settings to PR mode while preserving an explicit branch choice', () => {
    expect(emptyControlState().settings.taskMergeMode).toBe('pull-request');
    const root=directory();
    writeFileSync(join(root,'settings.json'),JSON.stringify({maxConcurrent:4}));
    let store=open(root);
    expect(store.state.settings.taskMergeMode).toBe('pull-request');
    store.state.settings.taskMergeMode='branch';store.save();store=reopen(store);
    expect(store.state.settings.taskMergeMode).toBe('branch');
  });

  it('imports a legacy state.json once, with replays from the state and from terminal.log files', () => {
    const root = directory(), legacy = emptyControlState();
    legacy.projects.push(project(root)); legacy.tasks.push(task('task_a'), task('task_b'));
    legacy.runs.push({ ...run('run_inline', 'task_a'), terminalOutput: 'inline replay' }, run('run_file', 'task_b'));
    legacy.events.push({ id: 'event_keep', runId: 'run_inline', taskId: 'task_a', type: 'stdout', message: 'kept', createdAt: at },
      { id: 'event_drop', runId: 'run_inline', taskId: 'task_a', type: 'terminal.output', message: 'duplicate', createdAt: at });
    writeFileSync(join(root, 'state.json'), JSON.stringify(legacy));
    mkdirSync(join(root, 'runs', 'run_file'), { recursive: true }); writeFileSync(join(root, 'runs', 'run_file', 'terminal.log'), 'file replay');
    let store = open(root);
    expect(existsSync(join(root, 'state.json'))).toBe(false); expect(existsSync(join(root, 'state.json.pre-sqlite'))).toBe(true);
    expect(existsSync(join(root, 'runs', 'run_file', 'terminal.log'))).toBe(false);
    store = reopen(store);
    expect(store.state.tasks.map((item) => item.id)).toEqual(['task_a', 'task_b']);
    expect(store.state.events.map((item) => item.id)).toEqual(['event_keep']);
    expect(store.terminalOutput(store.state.runs[0]!)).toBe('inline replay'); expect(store.terminalOutput(store.state.runs[1]!)).toBe('file replay');
    expect(store.readPersisted().runs.every((item) => !('terminalOutput' in item))).toBe(true);
  });

  it('removes retired provider environment settings while preserving provider preferences', () => {
    const root = directory(), legacy = emptyControlState();
    Object.assign(legacy.settings, { providerEnv: { codex: { OLD_ENV_SETTING: 'retired' } } });
    legacy.projects.push({ id: 'project_1', name: 'Existing', description: '', repositoryPath: root, connection: null, createdAt: at, updatedAt: at,
      providerSettings: { defaultProvider: 'claude', ...{ providerEnv: { claude: { OLD_ENV_SETTING: 'retired' } } } } });
    writeFileSync(join(root, 'state.json'), JSON.stringify(legacy));
    let store = open(root);
    expect(store.state.settings).not.toHaveProperty('providerEnv');
    expect(store.state.projects[0]?.providerSettings).toEqual({ defaultProvider: 'claude' });
    store = reopen(store);
    expect(JSON.stringify(store.readPersisted())).not.toContain('OLD_ENV_SETTING');
  });

  it('writes only changes, keeps order, appends terminal chunks and removes a deleted task with its journal and replay', () => {
    const root = directory(); let store = open(root);
    store.state.projects.push(project(root)); store.state.tasks.push(task('task_a'), task('task_b')); store.state.runs.push(run('run_b', 'task_b'));
    store.state.events.push({ id: 'event_b', runId: 'run_b', taskId: 'task_b', type: 'stdout', message: 'b', createdAt: at });
    store.appendTerminal(store.state.runs[0]!, 'hello '); store.appendTerminal(store.state.runs[0]!, 'world');
    store.save();
    expect(store.state.runs[0]!.terminalOutput).toBeUndefined();
    expect(store.terminalOutput(store.state.runs[0]!)).toBe('hello world');
    expect(store.state.runs[0]!.terminalOutput).toBeUndefined();
    store.state.tasks[0]!.title = 'renamed'; store.state.tasks.reverse(); store.save();
    store = reopen(store);
    expect(store.state.tasks.map((item) => item.title)).toEqual(['task_b', 'renamed']);
    expect(store.terminalOutput(store.state.runs[0]!)).toBe('hello world'); expect(store.state.runs[0]!.terminalLength).toBe(11);
    store.state.tasks = store.state.tasks.filter((item) => item.id !== 'task_b'); store.state.runs = []; store.state.events = []; store.save();
    store = reopen(store);
    const raw = store.persistedSnapshot();
    expect(store.state.tasks.map((item) => item.id)).toEqual(['task_a']); expect(raw).not.toContain('event_b'); expect(raw).not.toContain('hello');
  });

  it('keeps settings in a readable settings.json and the journal beyond the in-memory window', () => {
    const root = directory(); let store = open(root);
    store.state.settings.maxConcurrent = 7;
    for (let index = 0; index < 20_050; index++) store.state.events.push({ id: `event_${index}`, runId: null, taskId: null, type: 'info', message: 'x', createdAt: at });
    store.save();
    store = reopen(store);
    expect(JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8')).maxConcurrent).toBe(7);
    expect(store.state.settings.maxConcurrent).toBe(7);
    expect(store.state.events).toHaveLength(20_000); expect(store.state.events.at(-1)!.id).toBe('event_20049');
    expect(store.persistedSnapshot()).toContain('"event_0"');
  });

  it('reads database statistics without the lock and without writing, while the store has the database open', () => {
    const root = directory(); let store = open(root);
    store.state.projects.push(project(root)); store.state.tasks.push(task('task_a')); store.state.runs.push(run('run_a', 'task_a'), run('run_b', 'task_a'));
    store.state.terminals.push({ ...run('terminal_a', ''), projectId: 'project_1', terminalKind: 'shell', title: 'Shell' } as unknown as ProjectTerminal);
    store.appendTerminal(store.state.runs[0]!, 'héllo '); store.save(); store.appendTerminal(store.state.runs[0]!, 'world'); store.save();
    store.appendTerminal(store.state.runs[1]!, 'b'); store.appendTerminal(store.state.terminals[0]!, 'shell'); store.save();
    store.close(); stores.splice(stores.indexOf(store), 1);
    // A replay whose run is gone, as an older version could leave behind.
    const raw = new DatabaseSync(join(root, 'control.db')); raw.prepare("INSERT INTO terminal_chunks (run_id, offset, data) VALUES ('run_gone', 0, 'orphan')").run(); raw.close();
    store = open(root);
    const before = store.persistedSnapshot(), statistics = databaseStatistics(store.path);
    expect(store.persistedSnapshot()).toBe(before);
    expect(statistics).toMatchObject({ path: store.path, pageSize: expect.any(Number), freelistCount: expect.any(Number) });
    expect(statistics.fileBytes).toBeGreaterThan(0);
    expect(statistics.freeBytes).toBe(statistics.freelistCount * statistics.pageSize);
    expect(statistics.pageCount).toBeGreaterThan(0);
    expect(statistics.tables.map((table) => table.name)).toEqual(expect.arrayContaining(['audit', 'events', 'messages', 'meta', 'tasks', 'runs', 'terminal_chunks', 'terminal_replays']));
    expect(statistics.tables.map((table) => table.name)).not.toContain('records');
    expect(statistics.tables.find((table) => table.name === 'terminal_chunks')).toMatchObject({ rows: 5, bytes: expect.any(Number) });
    expect(statistics.tables.find((table) => table.name === 'events')!.indexBytes).toBeGreaterThan(0);
    expect(Object.fromEntries(statistics.collections.filter((collection) => collection.rows).map((collection) => [collection.name, collection.rows]))).toEqual({ projects: 1, runs: 2, tasks: 1, terminals: 1 });
    expect(statistics.collections.filter((collection) => collection.rows).every((collection) => collection.bytes > 0)).toBe(true);
    expect(statistics.autoVacuum).toBe('incremental');
    // Bytes count UTF-8: 'héllo world' is 12 bytes in 11 characters.
    expect(statistics.replays).toEqual({ count: 4, runs: 2, terminals: 1, orphaned: 1, chunks: 5, compressed: 0, bytes: 12 + 1 + 5 + 6, largest: { id: 'run_a', owner: 'runs', chunks: 2, bytes: 12 } });
    // Compacted replays count as stored bytes of their compressed row; the chunks without a run are gone.
    store.maintain(25, Date.now() + 120_000);
    const compacted = databaseStatistics(store.path).replays;
    expect(compacted).toMatchObject({ count: 3, runs: 2, terminals: 1, orphaned: 0, chunks: 0, compressed: 3, largest: { id: 'run_a', owner: 'runs', chunks: 0 } });
    expect(compacted.bytes).toBeGreaterThan(0);
  });
});

describe('control store on the relational tables', () => {
  /** Every record type, from the storage fixtures, in a consistent state (each task's project, each run's task exist) and as loading normalizes it. */
  const fill = (state: ControlState): void => {
    const copy = structuredClone;
    Object.assign(state, {
      projects: [copy(fixtures.fullProject), { ...copy(fixtures.minimalProject), labels: [], mainBranch: 'main', useWorktree: false }], tasks: [copy(fixtures.fullTask), copy(fixtures.minimalTask), copy(fixtures.emptyTask)],
      runs: [copy(fixtures.fullRun), copy(fixtures.liveRun)], terminals: [copy(fixtures.terminal)], questions: [copy(fixtures.question), copy(fixtures.pendingQuestion)],
      agents: [copy(fixtures.agent), copy(fixtures.minimalAgent)], skills: [copy(fixtures.skill)], workflows: [copy(fixtures.workflow), copy(fixtures.globalWorkflow)],
      plannerMessages: copy(fixtures.plannerMessages), schedules: copy(fixtures.schedules),
    });
  };
  const collections = (state: ControlState) => JSON.parse(JSON.stringify([state.projects, state.tasks, state.runs, state.terminals, state.questions, state.agents, state.skills, state.workflows, state.plannerMessages, state.schedules])) as unknown;
  /** Rows the store's connection inserted, updated or deleted since it opened. */
  const changes = (store: ControlStore): number => Number(((store as unknown as { db: DatabaseSync }).db.prepare('SELECT total_changes() AS n').get() as { n: number }).n);
  /** Rows of any table that name `id` in a column `column` (task_id, run_id, project_id). */
  const referencing = (path: string, column: string, id: string): string[] => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const tables = (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>).map((row) => row.name);
      return tables.filter((table) => (db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as Array<{ name: string }>).some((row) => row.name === column) && db.prepare(`SELECT 1 FROM "${table}" WHERE ${column} = ?`).get(id));
    } finally { db.close(); }
  };

  it('creates, updates, reorders and deletes records; their child rows go with them', () => {
    const root = directory(); let store = open(root);
    fill(store.state); store.save();
    const written = collections(store.state);
    store = reopen(store);
    expect(collections(store.state)).toEqual(written);
    expect(store.state.tasks[0]).toStrictEqual(fixtures.fullTask);

    const task = store.state.tasks[0]!;
    task.title = 'Yeni başlık'; task.tags = ['ai']; task.sessions!.pop(); delete task.pullRequest; store.state.tasks.reverse();
    store.scheduleSave({ tasks: [task] }); store.save();
    const updated = collections(store.state);
    store = reopen(store);
    expect(collections(store.state)).toEqual(updated);

    // The service removes a project with its tasks, runs, questions, terminals and schedules; the store deletes their
    // root rows and the foreign keys remove every child row (sessions, snapshots, steps, plugin data, …).
    expect(referencing(store.path, 'task_id', 'task_full').length).toBeGreaterThan(3);
    const state = store.state;
    state.projects = state.projects.filter((item) => item.id !== 'project_full');
    state.tasks = state.tasks.filter((item) => item.projectId !== 'project_full');
    state.runs = state.runs.filter((item) => item.taskId !== 'task_full'); state.questions = state.questions.filter((item) => item.taskId !== 'task_full');
    state.terminals = []; state.workflows = state.workflows.filter((item) => item.projectId !== 'project_full');
    state.plannerMessages = []; state.schedules = [];
    store.save();
    for (const [column, id] of [['task_id', 'task_full'], ['task_id', 'task_empty'], ['run_id', 'run_full'], ['run_id', 'shell_1'], ['project_id', 'project_full']]) expect(referencing(store.path, column!, id!), `${column} ${id}`).toEqual([]);
    const remaining = collections(store.state);
    store = reopen(store);
    expect(collections(store.state)).toEqual(remaining);
    expect(store.state.tasks.map((item) => item.id)).toEqual(['task_min']);
  });

  it('writes only the changed parts of a changed record', () => {
    let store = open(directory());
    fill(store.state); store.save();
    const written = (change: () => void): number => { const before = changes(store); change(); store.save(); return changes(store) - before; };
    expect(written(() => undefined)).toBe(0);
    // Read back, every record has the digest of the rows it was read from: a save writes nothing.
    store = reopen(store);
    expect(written(() => undefined)).toBe(0);
    const task = store.state.tasks[0]!;
    // A field of the task's own row: that row only.
    expect(written(() => { task.title = 'Değişti'; })).toBe(1);
    // A list: its rows are replaced (two deleted, three inserted); the task's row and its other child tables stay.
    expect(written(() => { task.tags = ['hata', 'ai', 'yeni']; })).toBe(5);
    // A record that only moved: its position.
    expect(written(() => { store.state.tasks.push(store.state.tasks.shift()!); })).toBe(3);
  });

  it('fails a save that the tables refuse, and keeps everything for the next one', () => {
    const store = open(directory());
    fill(store.state); store.save();
    const task = store.state.tasks[1]!, other = store.state.tasks[2]!;
    other.title = 'Kaydedilecek';
    (task as unknown as { priority: unknown }).priority = 'high';
    store.state.events.push({ id: 'event_new', runId: null, taskId: null, type: 'x', message: 'kept', createdAt: at });
    store.scheduleSave({ tasks: [task, other] });
    // The error names the record; the transaction is rolled back, so nothing of this save is stored, nor dropped.
    expect(() => store.save()).toThrow(/AIWS could not store tasks task_min: tasks\.priority: expected an integer/);
    const stored = (): Task[] => store.read((tables) => tables.tasks.all())!;
    expect(stored().find((item) => item.id === other.id)!.title).not.toBe('Kaydedilecek');
    expect(store.read((tables) => tables.events.records.get('event_new'))).toBeUndefined();
    // Fixed, the next save writes every change that waited.
    task.priority = 1; store.save();
    expect(stored().find((item) => item.id === other.id)!.title).toBe('Kaydedilecek');
    expect(stored().find((item) => item.id === task.id)!.priority).toBe(1);
    expect(store.read((tables) => tables.events.records.get('event_new'))?.message).toBe('kept');

    // A journal entry the tables refuse fails the save the same way.
    store.state.messages.push({ id: 'message_bad', taskId: task.id, runId: null, agentId: null, authorType: 'user', authorName: 'Ayşe', text: 5 as unknown as string, createdAt: at });
    store.scheduleSave();
    expect(() => store.save()).toThrow(/AIWS could not store journal entry message_bad: messages\.text: expected text/);
    store.state.messages.at(-1)!.text = 'beş'; store.save();
    expect(store.read((tables) => tables.messages.records.get('message_bad'))?.text).toBe('beş');
  });
});

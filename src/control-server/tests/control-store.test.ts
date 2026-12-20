import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { ControlStore, databaseStatistics, emptyControlState } from '../store.js';
import type { ControlState, Project, ProjectTerminal, Run, Task } from '../types.js';
import * as fixtures from './fixtures/db-records.js';
import { storedEvents, storedMessages } from './helpers/journal.js';
import { onMissedChange } from '../state-changes.js';
import { everyRecord } from './helpers/work-records.js';

const roots: string[] = []; const stores: ControlStore[] = [];
const directory = () => { const root = mkdtempSync(join(tmpdir(), 'aiws-store-')); roots.push(root); return root; };
const open = (root: string) => { const store = new ControlStore(root); stores.push(store); return store; };
const connection = (store: ControlStore) => (store as unknown as { db: DatabaseSync }).db;
const reopen = (store: ControlStore) => { store.close(); stores.splice(stores.indexOf(store), 1); return open(store.directory); };
const at = new Date().toISOString();
const task = (id: string): Task => ({ id, projectId: 'project_1', title: id, description: '', status: 'backlog', priority: 0, provider: 'codex', dependsOn: [], autoStart: false, currentRunId: null, createdAt: at, updatedAt: at });
/** The project the test tasks belong to: a task is stored only while its project is. */
const project = (root: string): Project => ({ id: 'project_1', name: 'Project', description: '', repositoryPath: root, connection: null, createdAt: at, updatedAt: at });
const run = (id: string, taskId: string): Run => ({ id, taskId, provider: 'codex', status: 'completed', startedAt: at, finishedAt: at, exitCode: 0, executionMode: 'native', terminalMode: 'pty', pendingCommands: [], continuation: 0 });
afterEach(() => { for (const store of stores.splice(0)) store.close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('SQLite control store', () => {
  it('retries a real SQLITE_BUSY at COMMIT without publishing rolled-back counters or losing journal entries', () => {
    const root = directory(), store = open(root);
    store.state.projects.push(project(root));
    store.records.addTasks({ ...task('a'), tags: ['before'] }); store.save();
    const before = store.projectStats(), db = connection(store);
    // A rollback-journal reader lets BEGIN IMMEDIATE and all writes finish, then blocks the exclusive commit.
    db.exec('PRAGMA journal_mode = DELETE; PRAGMA busy_timeout = 0; PRAGMA cache_spill = OFF');
    const reader = new DatabaseSync(store.path, { readOnly: true }), exec = vi.spyOn(db, 'exec');
    try {
      reader.exec('BEGIN; SELECT id FROM tasks');
      const item = store.records.task('a')!;
      item.status = 'done'; item.tags = ['after'];
      store.journal.appendEvent({ id: 'once', taskId: item.id, runId: null, type: 'info', message: 'retry', createdAt: at });
      expect(() => store.save()).toThrow(/locked/);
      expect(exec).toHaveBeenCalledWith('COMMIT');
      expect(db.isTransaction).toBe(false);
      expect(store.projectStats()).toBe(before);
      expect(reader.prepare('SELECT status FROM tasks').get()).toEqual({ status: 'backlog' });
      expect(reader.prepare('SELECT COUNT(*) AS n FROM events').get()).toEqual({ n: 0 });
      expect(store.journal.pending).toBe(true);
    } finally { exec.mockRestore(); reader.close(); }
    store.save();
    expect(store.projectStats().project_1).toMatchObject({ statuses: { done: 1 }, labels: { after: 1 }, open: 0 });
    expect(storedEvents(store).map((item) => item.id)).toEqual(['once']);
    const published = store.projectStats();
    expect(reopen(store).projectStats()).toEqual(published);
  });

  it('preserves the SQLite full-disk error and retries the whole save after capacity returns', () => {
    const root = directory(), store = open(root);
    store.state.projects.push(project(root)); store.records.addTasks(task('a')); store.records.addRun(run('r', 'a')); store.save();
    const before = store.projectStats(), db = connection(store);
    const { page_count } = db.prepare('PRAGMA page_count').get()!, { max_page_count } = db.prepare('PRAGMA max_page_count').get()!;
    const output = 'x'.repeat(200_000);
    db.exec(`PRAGMA max_page_count = ${page_count}`);
    try {
      store.state.projects[0]!.name = 'retry';
      store.records.task('a')!.status = 'done';
      store.appendTerminal(store.records.run('r')!, output);
      store.journal.appendEvent({ id: 'once', taskId: 'a', runId: 'r', type: 'info', message: 'retry', createdAt: at });
      expect(() => store.save()).toThrow(/disk is full/i);
      expect(db.isTransaction).toBe(false);
      expect(store.projectStats()).toBe(before);
      expect(db.prepare('SELECT name FROM projects').get()).toEqual({ name: 'Project' });
      expect(db.prepare('SELECT status FROM tasks').get()).toEqual({ status: 'backlog' });
    } finally { db.exec(`PRAGMA max_page_count = ${max_page_count}`); }
    store.save();
    const recovered = reopen(store);
    expect(recovered.state.projects[0]!.name).toBe('retry');
    expect(recovered.terminalOutput(recovered.records.run('r')!)).toBe(output);
    expect(storedEvents(recovered).map((item) => item.id)).toEqual(['once']);
    expect(recovered.projectStats().project_1!.statuses).toEqual({ done: 1 });
  });

  it('recovers committed WAL pages and discards the interrupted transaction after an abrupt process exit', () => {
    const root = directory(), store = open(root);
    store.state.projects.push(project(root));
    store.records.addTasks({ ...task('a'), tags: ['saved'] }); store.save(); store.close();
    const writer = spawnSync(process.execPath, ['-e', `
      const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
      db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA cache_size=10;" +
        "BEGIN IMMEDIATE; UPDATE tasks SET status='done'; COMMIT;" +
        "BEGIN IMMEDIATE; DELETE FROM task_tags; UPDATE tasks SET description=hex(zeroblob(1048576))");
      require('node:fs').writeSync(1, 'ready');
      process.kill(process.pid, 'SIGKILL');
    `, store.path], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    expect(writer.stdout, writer.stderr).toBe('ready');
    expect(existsSync(store.path + '-wal')).toBe(true);
    const recovered = open(root);
    expect(recovered.records.task('a')).toMatchObject({ status: 'done', description: '', tags: ['saved'] });
    expect(recovered.projectStats().project_1!.statuses).toEqual({ done: 1 });
    const db = connection(recovered);
    expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('limits journal summaries to visible tasks and refreshes them on writes, pruning and pending deletion', () => {
    const { journal } = open(directory());
    const append = (taskId: string, id: string) => journal.appendEvent({ id, taskId, runId: null, type: 'stdout', message: 'text', createdAt: at });
    for (let i = 0; i < 520; i++) append(String(i), 'e' + i);
    expect(journal.summariesFor(['1', 'unknown'])).toEqual(new Map([['1', { messages: 0, events: [expect.objectContaining({ id: 'e1' })] }]]));
    expect(journal.summariesFor(Array.from({ length: 520 }, (_, i) => String(i))).size).toBe(520);
    append('unknown', 'new');
    expect(journal.summariesFor(['unknown']).get('unknown')?.events[0]?.id).toBe('new');
    journal.appendMessage({ id: 'm', taskId: 'unknown', runId: null, agentId: null, authorType: 'user', authorName: 'user', text: 'Hello', createdAt: at });
    expect(journal.summariesFor(['unknown']).get('unknown')?.messages).toBe(1);
    expect(journal.pending).toBe(true);
    journal.flush();
    expect(journal.summariesFor(['unknown']).get('unknown')?.messages).toBe(1);
    journal.keepNewestEvents(1);
    expect(journal.summariesFor(['1']).size).toBe(0);
    journal.deleteTasks(new Set(['unknown']));
    expect(journal.summariesFor(['unknown']).size).toBe(0);
  });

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
    legacy.events = [{ id: 'event_keep', runId: 'run_inline', taskId: 'task_a', type: 'stdout', message: 'kept', createdAt: at },
      { id: 'event_drop', runId: 'run_inline', taskId: 'task_a', type: 'terminal.output', message: 'duplicate', createdAt: at }];
    writeFileSync(join(root, 'state.json'), JSON.stringify(legacy));
    mkdirSync(join(root, 'runs', 'run_file'), { recursive: true }); writeFileSync(join(root, 'runs', 'run_file', 'terminal.log'), 'file replay');
    let store = open(root);
    expect(existsSync(join(root, 'state.json'))).toBe(false); expect(existsSync(join(root, 'state.json.pre-sqlite'))).toBe(true);
    expect(existsSync(join(root, 'runs', 'run_file', 'terminal.log'))).toBe(false);
    store = reopen(store);
    expect(store.records.tasks().map((item) => item.id)).toEqual(['task_a', 'task_b']);
    expect(storedEvents(store).map((item) => item.id)).toEqual(['event_keep']);
    expect(store.terminalOutput(store.records.runs()[0]!)).toBe('inline replay'); expect(store.terminalOutput(store.records.runs()[1]!)).toBe('file replay');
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

  it('writes only changes, keeps stored places, appends terminal chunks and removes a deleted task with its journal and replay', () => {
    const root = directory(); let store = open(root);
    store.state.projects.push(project(root)); store.state.tasks.push(task('task_a'), task('task_b')); store.state.runs.push(run('run_b', 'task_b'));
    store.journal.appendEvent({ id: 'event_b', runId: 'run_b', taskId: 'task_b', type: 'stdout', message: 'b', createdAt: at });
    store.appendTerminal(store.state.runs[0]!, 'hello '); store.appendTerminal(store.state.runs[0]!, 'world');
    store.save();
    expect(store.records.run('run_b')!.terminalOutput).toBeUndefined();
    expect(store.terminalOutput(store.records.run('run_b')!)).toBe('hello world');
    expect(store.records.run('run_b')!.terminalOutput).toBeUndefined();
    // A task keeps the place it was stored at, whatever the order of the array; a new one is stored after the last.
    store.records.tasks()[0]!.title = 'renamed'; store.state.tasks.reverse(); store.save();
    store.records.addTasks(task('task_c')); store.save();
    store = reopen(store);
    expect(store.records.tasks().map((item) => item.title)).toEqual(['renamed', 'task_b', 'task_c']);
    expect(store.terminalOutput(store.records.run('run_b')!)).toBe('hello world'); expect(store.records.run('run_b')!.terminalLength).toBe(11);
    store.records.removeTasks(new Set(['task_b'])); store.journal.deleteTasks(new Set(['task_b'])); store.save();
    store = reopen(store);
    const raw = store.persistedSnapshot();
    expect(store.records.tasks().map((item) => item.id)).toEqual(['task_a', 'task_c']); expect(raw).not.toContain('event_b'); expect(raw).not.toContain('hello');
  });

  it('keeps settings in a readable settings.json and the journal on disk only, read a page at a time', () => {
    const root = directory(); let store = open(root);
    store.state.settings.maxConcurrent = 7;
    for (let index = 0; index < 20_050; index++) store.journal.appendEvent({ id: `event_${index}`, runId: null, taskId: index % 2 ? 'task_odd' : null, type: 'info', message: 'x', createdAt: at });
    store.journal.appendMessage({ id: 'message_1', taskId: 'task_odd', runId: null, agentId: null, authorType: 'user', authorName: 'You', text: 'merhaba', createdAt: at });
    // A read writes what waits first, so a page holds everything appended before it.
    expect(store.journal.events({ limit: 1 }).items.map((item) => item.id)).toEqual(['event_20049']);
    store.save();
    store = reopen(store);
    expect(JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8')).maxConcurrent).toBe(7);
    expect(store.state.settings.maxConcurrent).toBe(7);
    expect(store.state).not.toHaveProperty('events'); expect(store.state).not.toHaveProperty('messages');
    expect(storedEvents(store)).toHaveLength(20_050);
    // Pages of a task's events, newest first, each oldest first, through the cursor.
    const first = store.journal.events({ taskId: 'task_odd', limit: 3 }), second = store.journal.events({ taskId: 'task_odd', limit: 3, before: first.nextCursor! });
    expect(first.items.map((item) => item.id)).toEqual(['event_20045', 'event_20047', 'event_20049']);
    expect(second.items.map((item) => item.id)).toEqual(['event_20039', 'event_20041', 'event_20043']);
    // Seq goes on after a restart, and a task summary counts its messages and keeps its newest events.
    const epoch = store.journal.cursor().epoch;
    expect(store.journal.cursor()).toEqual({ epoch: expect.stringMatching(/^[0-9a-f]{32}$/), events: 20_050, messages: 1 });
    expect(store.journal.summariesFor(['task_odd']).get('task_odd')).toMatchObject({ messages: 1, events: [{ id: 'event_20045' }, { id: 'event_20047' }, { id: 'event_20049' }] });
    expect(store.journal.since({ epoch, events: 20_048, messages: 1 }, 10)).toEqual({ entries: { events: [expect.objectContaining({ id: 'event_20048' }), expect.objectContaining({ id: 'event_20049' })], messages: [] }, cursor: { epoch, events: 20_050, messages: 1 } });
    expect(store.journal.since({ epoch, events: 0, messages: 0 }, 10)).toBeNull();
    expect(store.journal.since({ epoch, events: 20_051, messages: 0 }, 10)).toBeNull();
    // A cursor of another process (before a restart) is never resumed: its seqs may name other entries now.
    expect(store.journal.since({ epoch: '0'.repeat(32), events: 20_048, messages: 1 }, 10)).toBeNull();
  });

  it('deletes a task only when removed, not when it leaves the array, and again after a save that rolled back', () => {
    const root = directory(); let store = open(root);
    store.state.projects.push(project(root)); store.records.addTasks(task('task_a'), task('task_b')); store.records.addRun(run('run_b', 'task_b')); store.save();
    // Leaving the array is no deletion: under the change check it is reported, and the rows stay.
    const missed: string[] = []; onMissedChange((error) => missed.push(`${error.collection} ${error.id}`));
    try { store.state.tasks = store.state.tasks.filter((item) => item.id !== 'task_a'); store.save(); } finally { onMissedChange(); }
    expect(missed).toEqual(['tasks task_a']);
    expect(store.readPersisted().tasks.map((item) => item.id)).toEqual(['task_a', 'task_b']);
    // A removal whose save fails is done by the next save.
    store.records.removeTasks(new Set(['task_b']));
    const failing = (store as unknown as { writeTerminal: () => void }).writeTerminal;
    (store as unknown as { writeTerminal: () => void }).writeTerminal = () => { throw new Error('disk full'); };
    expect(() => store.save()).toThrow('disk full');
    (store as unknown as { writeTerminal: () => void }).writeTerminal = failing;
    expect(store.readPersisted().runs.map((item) => item.id)).toEqual(['run_b']);
    store.save();
    expect(store.readPersisted().tasks.map((item) => item.id)).toEqual(['task_a']); expect(store.readPersisted().runs).toEqual([]);
    // A whole-held record deleted by a save that rolled back is deleted by the next save.
    store.state.projects.push({ ...project(root), id: 'project_gone' }); store.save();
    store.state.projects = store.state.projects.filter((item) => item.id !== 'project_gone');
    (store as unknown as { writeTerminal: () => void }).writeTerminal = () => { throw new Error('disk full'); };
    expect(() => store.save()).toThrow('disk full');
    (store as unknown as { writeTerminal: () => void }).writeTerminal = failing;
    store.save();
    expect(store.readPersisted().projects.map((item) => item.id)).toEqual(['project_1']);
    // After a restart a new task is stored after the last stored place, not at its index in the array.
    store = reopen(store); store.state.tasks.splice(0); store.records.addTasks(task('task_c'));
    onMissedChange(() => undefined);
    try { store.save(); } finally { onMissedChange(); }
    expect(store.readPersisted().tasks.map((item) => item.id)).toEqual(['task_a', 'task_c']);
  });

  it('keeps journal entries of a save that rolls back, and deletes a task\'s journal only with the save that deletes the task', () => {
    const root = directory(); const store = open(root);
    store.state.projects.push(project(root)); store.state.tasks.push(task('task_a'), task('task_b')); store.save();
    const event = (id: string, taskId: string) => ({ id, runId: null, taskId, type: 'info', message: 'x', createdAt: at });
    store.journal.appendEvent(event('event_a', 'task_a')); store.journal.appendEvent(event('event_b', 'task_b'));
    // The save fails after the journal was written into its transaction: the entries wait again.
    store.state.settings.maxConcurrent = 3;
    let calls = 0; const failingTerminal = (store as unknown as { writeTerminal: () => void }).writeTerminal;
    (store as unknown as { writeTerminal: () => void }).writeTerminal = () => { calls++; throw new Error('disk full'); };
    expect(() => store.save()).toThrow('disk full'); expect(calls).toBe(1);
    (store as unknown as { writeTerminal: () => void }).writeTerminal = failingTerminal;
    expect(store.journal.pending).toBe(true);
    store.save();
    expect(storedEvents(store).map((item) => item.id)).toEqual(['event_a', 'event_b']);
    // Deleting a task: its stored journal goes with the save that deletes the task row, not before.
    store.records.removeTasks(new Set(['task_b'])); store.journal.deleteTasks(new Set(['task_b']));
    const rows = () => connection(store).prepare('SELECT id FROM events ORDER BY seq').all().map((row) => row.id);
    // Reads leave them out at once; the rows stay until the save.
    expect(storedEvents(store).map((item) => item.id)).toEqual(['event_a']); expect(rows()).toEqual(['event_a', 'event_b']);
    expect(store.journal.deletesPending).toBe(true);
    store.save();
    expect(rows()).toEqual(['event_a']); expect(store.journal.deletesPending).toBe(false);
  });

  it('reads database statistics without the lock and without writing, while the store has the database open', () => {
    const root = directory(); let store = open(root);
    store.state.projects.push(project(root)); store.state.tasks.push(task('task_a')); store.state.runs.push(run('run_a', 'task_a'), run('run_b', 'task_a'));
    store.state.terminals.push({ ...run('terminal_a', ''), projectId: 'project_1', terminalKind: 'shell', title: 'Shell' } as unknown as ProjectTerminal);
    store.appendTerminal(store.records.run('run_a')!, 'héllo '); store.save(); store.appendTerminal(store.records.run('run_a')!, 'world'); store.save();
    store.appendTerminal(store.records.run('run_b')!, 'b'); store.appendTerminal(store.state.terminals[0]!, 'shell'); store.save();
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
  const collections = (store: ControlStore): unknown => { const { state } = store, work = everyRecord(store); return JSON.parse(JSON.stringify([state.projects, work.tasks, work.runs, state.terminals, work.questions, state.agents, state.skills, state.workflows, state.plannerMessages, state.schedules])) as unknown; };
  /** Rows the store's connection inserted, updated or deleted since it opened. */
  const changes = (store: ControlStore): number => Number(connection(store).prepare('SELECT total_changes() AS n').get()!.n);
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
    const written = collections(store);
    store = reopen(store);
    expect(collections(store)).toEqual(written);
    expect(store.records.tasks()[0]).toStrictEqual(fixtures.fullTask);

    const task = store.records.tasks()[0]!;
    task.title = 'Yeni başlık'; task.tags = ['ai']; task.sessions!.pop(); delete task.pullRequest; store.state.projects.reverse();
    store.scheduleSave({ tasks: [task] }); store.save();
    const updated = collections(store);
    store = reopen(store);
    expect(collections(store)).toEqual(updated);

    // The service removes a project with its tasks, runs, questions, terminals and schedules; the store deletes their
    // root rows and the foreign keys remove every child row (sessions, snapshots, steps, plugin data, …).
    expect(referencing(store.path, 'task_id', 'task_full').length).toBeGreaterThan(3);
    const state = store.state;
    state.projects = state.projects.filter((item) => item.id !== 'project_full');
    store.records.removeTasks(new Set(store.records.tasks({ projectId: 'project_full' }).map((item) => item.id)));
    state.terminals = []; state.workflows = state.workflows.filter((item) => item.projectId !== 'project_full');
    state.plannerMessages = []; state.schedules = [];
    store.save();
    for (const [column, id] of [['task_id', 'task_full'], ['task_id', 'task_empty'], ['run_id', 'run_full'], ['run_id', 'shell_1'], ['project_id', 'project_full']]) expect(referencing(store.path, column!, id!), `${column} ${id}`).toEqual([]);
    const remaining = collections(store);
    store = reopen(store);
    expect(collections(store)).toEqual(remaining);
    expect(store.records.tasks().map((item) => item.id)).toEqual(['task_min']);
  });

  it('writes only the changed parts of a changed record', () => {
    let store = open(directory());
    fill(store.state); store.save();
    // Rows of the database file only: the change capture's notes (temp triggers, db/change-capture.ts) are left out.
    const uncaptured = (value: ControlStore): ControlStore => { const db = (value as unknown as { db: DatabaseSync }).db; for (const { name } of db.prepare("SELECT name FROM sqlite_temp_master WHERE type = 'trigger'").all() as Array<{ name: string }>) db.exec(`DROP TRIGGER temp.${name}`); return value; };
    uncaptured(store);
    const written = (change: () => void): number => { const before = changes(store); change(); store.save(); return changes(store) - before; };
    expect(written(() => undefined)).toBe(0);
    // Read back, every record has the digest of the rows it was read from: a save writes nothing.
    store = uncaptured(reopen(store));
    expect(written(() => undefined)).toBe(0);
    const task = store.records.tasks()[0]!;
    // A field of the task's own row: that row only.
    expect(written(() => { task.title = 'Değişti'; })).toBe(1);
    // A list: its rows are replaced (two deleted, three inserted); the task's row and its other child tables stay.
    expect(written(() => { task.tags = ['hata', 'ai', 'yeni']; })).toBe(5);
    // A task that only moved in the array keeps its stored place: nothing is written. A project that moved: its position.
    expect(written(() => { store.records.tasks(); store.state.tasks.push(store.state.tasks.shift()!); })).toBe(0);
    expect(written(() => { store.state.projects.push(store.state.projects.shift()!); })).toBeGreaterThan(0);
  });

  it('leaves out only a record the tables refuse, reports it once, keeps it in memory and stores it once it can', () => {
    const store = open(directory()), warnings = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    try {
      fill(store.state); store.save();
      const [, task, other] = store.records.tasks() as [Task, Task, Task];
      other.title = 'Kaydedilecek';
      (task as unknown as { priority: unknown }).priority = 'high';
      store.journal.appendEvent({ id: 'event_new', runId: null, taskId: null, type: 'x', message: 'kept', createdAt: at });
      store.scheduleSave({ tasks: [task, other] });
      // The refused record is undone alone: everything else of the save is stored, and the record keeps its last stored version.
      store.save(); store.save();
      const stored = (): Task[] => store.read((tables) => tables.tasks.all())!;
      expect(stored().find((item) => item.id === other.id)!.title).toBe('Kaydedilecek');
      expect(stored().find((item) => item.id === task.id)!.priority).toBe(2);
      expect(store.read((tables) => tables.events.records.get('event_new'))?.message).toBe('kept');
      expect(warnings.mock.calls.map(([warning]) => String(warning))).toEqual([expect.stringMatching(/AIWS could not store tasks task_min, so it is kept in memory and stored again later: tasks\.priority: expected an integer/)]);
      // Fixed, the next save writes it, without a new mark.
      task.priority = 1; store.save();
      expect(stored().find((item) => item.id === task.id)!.priority).toBe(1);

      // A journal entry the tables refuse waits alone; the entries after it are stored, and it keeps its place.
      const bad = { id: 'message_bad', taskId: task.id, runId: null, agentId: null, authorType: 'user' as const, authorName: 'Ayşe', text: 5 as unknown as string, createdAt: at };
      store.journal.appendMessage(bad);
      store.journal.appendMessage({ ...bad, id: 'message_after', text: 'sonra' });
      store.save(); store.save();
      expect(storedMessages(store).map((item) => item.id)).toEqual(['message_after']);
      expect(warnings.mock.calls.filter(([warning]) => /message_bad/.test(String(warning)))).toHaveLength(1);
      bad.text = 'beş'; store.save();
      expect(storedMessages(store).map((item) => item.text)).toEqual(['beş', 'sonra']);
    } finally { warnings.mockRestore(); }
  });

  it('tries a refused record again after 1 s, then twice as long each time up to a minute, and stops once it is stored', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const store = open(directory()), warnings = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    try {
      fill(store.state); store.save();
      const task = store.records.tasks()[1]!;
      (task as unknown as { priority: unknown }).priority = 'high';
      const saves = vi.spyOn(store as unknown as { write: (marked: boolean) => void }, 'write');
      store.save();
      const attempts = (): number => saves.mock.calls.length - 1;
      for (const [wait, total] of [[999, 0], [1, 1], [2000, 2], [4000, 3], [8000, 4], [16_000, 5], [32_000, 6], [59_999, 6], [1, 7], [60_000, 8]] as const) {
        vi.advanceTimersByTime(wait); expect(attempts()).toBe(total);
      }
      expect(warnings).toHaveBeenCalledTimes(1);
      task.priority = 1; vi.advanceTimersByTime(60_000);
      expect(attempts()).toBe(9);
      expect(store.read((tables) => tables.tasks.get(task.id))!.priority).toBe(1);
      vi.advanceTimersByTime(10 * 60_000); expect(attempts()).toBe(9);
    } finally { warnings.mockRestore(); vi.useRealTimers(); }
  });
});

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILT_IN_PLUGINS } from '../../plugins/index.js';
import { SERVICE_LOCK_FILE, SERVICE_LOCK_STALE_MS } from '../../shared/core/control-endpoint.js';
import { ControlStore, storageMaintenance } from '../store.js';
import { RunScriptMemory, runScriptSealer } from '../run-script-memory.js';
import { TaskDraftMemory } from '../task-draft.js';
import { CHANGE_FEED } from '../db/codecs/code-host.js';
import { Records } from '../db/records.js';
import { BATCH } from '../db/work-queries.js';
import { SCHEMA_VERSION } from '../db/schema.js';
import { SETTINGS_UPGRADE_META } from '../db/service-tables.js';
import type { ControlState, Project, Task } from '../types.js';
import * as fixtures from './fixtures/db-records.js';
import { V1_SCHEMA_SQL, writeV1Database, type V1Data } from './fixtures/db-v1.js';
import { storedEvents, storedMessages } from './helpers/journal.js';
import { everyRecord } from './helpers/work-records.js';

const roots: string[] = [], stores: ControlStore[] = [];
const freeDiskBytes = storageMaintenance.freeDiskBytes;
afterEach(() => {
  storageMaintenance.freeDiskBytes = freeDiskBytes;
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const directory = (): string => { const root = mkdtempSync(join(tmpdir(), 'aiws-migrate-')); roots.push(root); return root; };
/** Opens the store the way the service does: with the built-in plugins' upgrade of legacy fields. */
const open = (root: string): ControlStore => {
  const store = new ControlStore(root, undefined, { upgrade: (state) => { for (const plugin of BUILT_IN_PLUGINS) plugin.migrate?.(state); } });
  stores.push(store); return store;
};
const close = (store: ControlStore): void => { store.close(); stores.splice(stores.indexOf(store), 1); };
const inspect = <T>(path: string, read: (db: DatabaseSync) => T): T => { const db = new DatabaseSync(path, { readOnly: true }); try { return read(db); } finally { db.close(); } };
const version = (path: string): number => inspect(path, (db) => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
/** Every row of every table, for checking that a failed upgrade changed nothing. */
const dump = (path: string): string => inspect(path, (db) => JSON.stringify((db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>)
  .map(({ name }) => [name, db.prepare("SELECT type FROM sqlite_schema WHERE name = ?").get(name), (db.prepare("SELECT type FROM sqlite_schema WHERE name = ?").get(name) as { type: string }).type === 'table' ? db.prepare(`SELECT * FROM "${name}"`).all() : null])));
const errors = (root: string): string => { const path = join(root, 'logs', 'errors.log'); return existsSync(path) ? readFileSync(path, 'utf8') : ''; };

/** A legacy project as older versions stored it: a `github` link, no `connection`, no labels. */
const { connection: _connection, ...unconnected } = fixtures.minimalProject;
const legacyProject = { ...unconnected, id: 'project_legacy', github: { owner: 'octo', repository: 'octo/örnek', number: 3 },
  // A provider override of that time: the providers it turned off, and switches on its custom providers.
  providerSettings: { disabledProviders: ['claude', 'agy'], customProviders: [{ id: 'p-on', name: 'On', executable: 'on', args: [], enabled: true }, { id: 'p-off', name: 'Off', executable: 'off', args: [], enabled: false }] } } as unknown as Project;
/** A legacy task: its issue under `github`, its comment instructions under `githubInstructions`, tags its project adopts as labels. */
const legacyTask = { ...fixtures.minimalTask, id: 'task_legacy', projectId: 'project_legacy', tags: ['hata'], github: { issueNumber: 7, issueUrl: 'https://example.test/i/7', issueId: 'I_7' }, githubInstructions: ['Düzelt'],
  // Plugin data of any depth, as older versions accepted it.
  pluginData: { 'aiws.example': { criteria: [{ text: 'Tests pass', done: false }], board: { columns: [{ id: 'c', cards: [[1, { deep: [null, -2.5, 2 ** 53 - 1] }]] }] } }, 'acme.keep': { on: true, list: [1, 'a'], empty: {}, none: [] } } } as unknown as Task;
/** Journal and audit entries whose data is nested, or not an object at all. */
const deepEvents = [
  { ...fixtures.events[0]!, id: 'event_deep', data: { projectId: 'project_full', result: { steps: [{ name: 'ölç', ok: true, times: [1.5, -3] }], meta: {} } } },
  { ...fixtures.events[0]!, id: 'event_list', data: [['a'], { b: null }] },
];
const deepAudit = { ...fixtures.auditRecords[0]!, id: 'audit_deep', data: { request: { headers: [{ name: 'x', values: ['1', '2'] }] }, changes: [{ field: 'name', from: null, to: { text: 'Yeni' } }] } };

/** A version 1 database with every record type, legacy fields and every meta value older versions wrote. */
function legacyData(root: string): V1Data {
  const sealer = runScriptSealer(root);
  return {
    records: {
      projects: [fixtures.fullProject, fixtures.azureProject, fixtures.minimalProject, legacyProject],
      agents: [{ id: 'agent_old', instructions: 'retired' }], workflows: [{ id: 'workflow_old' }],
      tasks: [{ ...fixtures.fullTask, agentId: 'agent_old', workflowId: 'workflow_old', workflowProgress: { stepIndex: 1 }, requestedActions: [] }, fixtures.minimalTask, fixtures.emptyTask, legacyTask],
      // A run whose task was deleted is left out with a note.
      runs: [{ ...fixtures.fullRun, executionSnapshot: { ...fixtures.fullRun.executionSnapshot, agent: { id: 'agent_old' }, directory: [] } }, fixtures.liveRun, { ...fixtures.liveRun, id: 'run_orphan', taskId: 'task_gone' }],
      terminals: [fixtures.terminal],
      questions: [fixtures.question, fixtures.pendingQuestion],
      skills: [fixtures.skill],
      plannerMessages: fixtures.plannerMessages, schedules: fixtures.schedules,
    } as unknown as V1Data['records'],
    meta: {
      'state.schemaVersion': '1',
      'state.generalWorkspace': JSON.stringify(fixtures.generalWorkspace),
      'state.workspaces': JSON.stringify([fixtures.workspace]),
      'state.githubWatch': JSON.stringify(fixtures.codeHostWatch),
      'state.ignoredGitHubIssues': JSON.stringify(fixtures.ignoredWorkItems),
      'state.providerModels': JSON.stringify(fixtures.providerModels),
      'controller-id': 'controller-a',
      'audit-cutoff': '2026-01-01T00:00:00.000Z',
      'replay-backup': JSON.stringify({ at: '2026-12-19T14:16:00.000Z', file: 'control.db.pre-compaction' }),
      'code-host-changes': JSON.stringify({ scopes: { 'github:octo': { cursor: 'etag-1', polledAt: 1_700_000_000_000 }, 'github:org': { cursor: null, polledAt: 5 } }, pending: ['project_full'] }),
      'code-host-claims': JSON.stringify({ 'project_full\nexample/örnek': { owner: 'controller-a', checkedAt: '2026-12-01T09:00:00.000Z' }, 'project_full\nold/repo': { owner: null, checkedAt: '2026-12-01T08:00:00.000Z', error: 'rate limited' } }),
      'task-draft': JSON.stringify({ projectId: null, title: 'Taslak', description: fixtures.TURKISH, updatedAt: '2026-12-01T09:00:00.000Z' }),
      'task-draft:user_1': JSON.stringify({ projectId: 'project_full', title: 'B', description: '', updatedAt: '2026-12-01T09:01:00.000Z' }),
      'run-script-args.project_full.script_1': sealer.seal(JSON.stringify(['--watch', { port: '8080', verbose: true }])),
    },
    events: [...fixtures.events, ...deepEvents], messages: fixtures.messages,
    audit: [...fixtures.auditRecords, deepAudit].map((record, index) => ({ ...record, seq: 10 + index })),
    chunks: { run_full: 'replay of run_full', shell_1: 'shell output' },
  };
}

describe('upgrade of a version 1 database', () => {
  it('can restore the pre-upgrade files to a clean directory with the original data key', () => {
    const source = directory(), target = directory();
    writeFileSync(join(source, 'settings.json'), JSON.stringify({ maxConcurrent: 3 }));
    writeV1Database(source, legacyData(source));
    const upgraded = open(source);
    const expected = { records: everyRecord(upgraded), events: storedEvents(upgraded), messages: storedMessages(upgraded),
      history: new RunScriptMemory(upgraded).history('project_full', 'script_1') };
    close(upgraded);
    for (const file of ['control.db', 'settings.json']) copyFileSync(join(source, file + '.pre-v2'), join(target, file));
    copyFileSync(join(source, 'run-script-args.key'), join(target, 'run-script-args.key'));
    expect(version(join(target, 'control.db'))).toBe(0);
    const restored = open(target);
    expect(version(restored.path)).toBe(SCHEMA_VERSION);
    expect(restored.state.settings.maxConcurrent).toBe(3);
    expect(everyRecord(restored)).toEqual(expected.records);
    expect(storedEvents(restored)).toEqual(expected.events);
    expect(storedMessages(restored)).toEqual(expected.messages);
    expect(new RunScriptMemory(restored).history('project_full', 'script_1')).toEqual(expected.history);
    expect(restored.terminalOutput(restored.records.run('run_full')!)).toBe('replay of run_full');
  });

  it('backs up, migrates normalized records and every meta value, and does it only once', () => {
    const root = directory();
    writeFileSync(join(root, 'settings.json'), JSON.stringify({ githubTrigger: '/bot', disabledProviders: ['claude'], maxConcurrent: 2 }));
    const v1 = writeV1Database(root, legacyData(root)), before = dump(v1);
    let store = open(root);

    // The backup is the database as it was, and settings.json as it was.
    expect(dump(join(root, 'control.db.pre-v2'))).toBe(before);
    expect(JSON.parse(readFileSync(join(root, 'settings.json.pre-v2'), 'utf8'))).toMatchObject({ githubTrigger: '/bot' });
    expect(version(store.path)).toBe(SCHEMA_VERSION);
    expect(errors(root)).toContain(join(root, 'control.db.pre-v2'));
    expect(errors(root)).toMatch(/Upgraded the control database .*Left out because their project, task or run no longer exists: runs run_orphan\./);

    // Every task, run and question, as memory holds only the working set.
    const state = { ...store.state, ...everyRecord(store) };
    expect(state.projects.map((project) => project.id)).toEqual(['project_full', 'project_azure', 'project_min', 'project_legacy']);
    // The legacy fields went through the same normalization the older version applied when it loaded them.
    const legacy = state.projects.find((project) => project.id === 'project_legacy')!;
    expect(legacy.connection).toEqual({ host: 'github', owner: 'octo', repository: 'octo/örnek', number: 3 });
    expect(legacy.labels?.map((label) => label.name)).toEqual(['hata']);
    expect(legacy).toMatchObject({ useWorktree: false, mainBranch: 'main' });
    expect(legacy.providerSettings).toEqual({ addedProviders: ['codex', 'opencode', 'copilot', 'p-on'], customProviders: [{ id: 'p-on', name: 'On', executable: 'on', args: [] }, { id: 'p-off', name: 'Off', executable: 'off', args: [] }] });
    expect(state.tasks.find((task) => task.id === 'task_legacy')).toMatchObject({ workItem: { number: 7, url: 'https://example.test/i/7', remoteId: 'I_7' }, remoteInstructions: ['Düzelt'] });
    expect(state.tasks.find((task) => task.id === 'task_legacy')).not.toHaveProperty('github');
    // Nothing is left out: plugin data, event data and audit details of any depth read back as they were written.
    expect(JSON.stringify(state.tasks.find((task) => task.id === 'task_legacy')!.pluginData)).toBe(JSON.stringify(legacyTask.pluginData));
    expect(state.codeHostWatch).toEqual(fixtures.codeHostWatch);
    expect(state.ignoredWorkItems).toEqual(fixtures.ignoredWorkItems);
    expect(state.settings).toMatchObject({ agentTrigger: '/bot', maxConcurrent: 2 });
    expect(JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8'))).not.toHaveProperty('githubTrigger');
    // Records without legacy fields read back exactly as they were.
    expect(state.tasks.find((task) => task.id === 'task_full')).toStrictEqual(fixtures.fullTask);
    expect(state.runs.map((run) => run.id)).toEqual(['run_full', 'run_live']);
    expect(state.runs[0]).toStrictEqual(fixtures.fullRun);
    expect(state.terminals).toEqual([fixtures.terminal]);
    expect(state.questions).toEqual([fixtures.question, fixtures.pendingQuestion]);
    expect(state.schedules).toEqual(fixtures.schedules);
    expect(state.plannerMessages).toEqual(fixtures.plannerMessages);
    expect(state.generalWorkspace).toEqual(fixtures.generalWorkspace);
    expect(state.workspaces).toEqual([fixtures.workspace]);
    expect(state.providerModels).toEqual(fixtures.providerModels);
    expect(storedEvents(store)).toStrictEqual([...fixtures.events, ...deepEvents]);
    expect(storedMessages(store)).toEqual(fixtures.messages);
    expect(store.readAudit({}, 10)).toEqual([...fixtures.auditRecords, deepAudit].map((record, index) => ({ ...record, seq: 10 + index })).reverse());
    expect(JSON.stringify(store.readAudit({}, 1)[0]!.data)).toBe(JSON.stringify(deepAudit.data));
    expect(store.terminalOutput(state.runs[0]!)).toBe('replay of run_full');

    // The meta values went into their tables.
    expect(store.getMeta('controller-id')).toBe('controller-a');
    expect(store.getMeta('replay-backup-file')).toBe('control.db.pre-compaction');
    expect(store.read((tables) => tables.changeFeed.get(CHANGE_FEED))).toEqual({ scopes: { 'github:octo': { cursor: 'etag-1', polledAt: 1_700_000_000_000 }, 'github:org': { cursor: null, polledAt: 5 } }, pending: ['project_full'] });
    expect(store.read((tables) => tables.claims.all())).toEqual([
      { projectId: 'project_full', repository: 'example/örnek', owner: 'controller-a', checkedAt: '2026-12-01T09:00:00.000Z' },
      { projectId: 'project_full', repository: 'old/repo', owner: null, checkedAt: '2026-12-01T08:00:00.000Z', error: 'rate limited' },
    ]);
    expect(new TaskDraftMemory(store).get()).toMatchObject({ title: 'Taslak', description: fixtures.TURKISH });
    expect(new TaskDraftMemory(store).get('user_1')).toMatchObject({ projectId: 'project_full', title: 'B' });
    expect(new RunScriptMemory(store).history('project_full', 'script_1')).toEqual(['--watch', { port: '8080', verbose: true }]);
    inspect(store.path, (db) => {
      expect(db.prepare('SELECT key FROM meta ORDER BY key').all().map((row) => (row as { key: string }).key)).toEqual(['audit-cutoff', 'controller-id', 'replay-backup-at', 'replay-backup-file', 'schema-migrated-at']);
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'v1_%'").all()).toEqual([]);
      expect(db.prepare("SELECT type FROM sqlite_schema WHERE name = 'records'").get()).toEqual({ type: 'view' });
      // No table holds JSON: the run script parameters are sealed one value at a time.
      expect(JSON.stringify(db.prepare('SELECT * FROM run_script_history_fields').all())).not.toContain('8080');
    });

    // A second start finds the new schema and upgrades nothing.
    const snapshot: ControlState = structuredClone({ ...store.state, ...everyRecord(store) }), backup = statSync(join(root, 'control.db.pre-v2')).mtimeMs, log = errors(root);
    close(store); store = open(root);
    expect(errors(root)).toBe(log);
    expect(statSync(join(root, 'control.db.pre-v2')).mtimeMs).toBe(backup);
    expect({ ...store.state, ...everyRecord(store), settings: undefined }).toEqual({ ...snapshot, settings: undefined });
  });

  it('verifies work records in stored order through the last partial batch, rolling back a late mismatch', () => {
    const root = directory(), data = legacyData(root);
    const tasks = Array.from({ length: BATCH + 1 }, (_, i) => ({ ...fixtures.minimalTask, id: `task_${BATCH - i}`, title: `Task ${i}` }));
    data.records.tasks!.push(...tasks);
    const path = writeV1Database(root, data), before = dump(path);
    // Simulate a codec dropping a field in the last batch, after every row was written successfully.
    const query = Records.prototype.query, sizes: number[] = [];
    const read = vi.spyOn(Records.prototype, 'query').mockImplementation(function (this: Records<unknown>, ...args) {
      const items = query.call(this, ...args);
      if (this.aggregate.name === 'tasks') sizes.push(items.length);
      const last = items.find(({ key }) => key === 'task_0');
      if (last) delete (last.value as Partial<Task>).title;
      return items;
    });
    try { expect(() => open(root)).toThrow(/tasks task_0 reads back differently at \.title/); }
    finally { read.mockRestore(); }
    expect(sizes).toEqual([BATCH, data.records.tasks!.length - BATCH]);
    expect(dump(path)).toBe(before);
    expect(open(root).read((tables) => tables.tasks.keys()).slice(-tasks.length)).toEqual(tasks.map(({ id }) => id));
  });

  it('bounds the upgrade of oversized tasks and adopts labels from later batches in source order', () => {
    const root = directory(), sizes: number[] = [];
    const tasks = ['Z', 'z', 'A'].map((tag, index) => ({
      ...fixtures.minimalTask, id: `task_${3 - index}`, tags: [tag], description: 'X'.repeat(3 * 1024 * 1024),
    }));
    writeV1Database(root, { records: { projects: [{ ...fixtures.minimalProject }], tasks } });
    const store = new ControlStore(root, undefined, { upgrade: (state) => { if (state.tasks.length) sizes.push(state.tasks.length); } });
    stores.push(store);
    expect(sizes).toEqual([1, 1, 1]);
    expect(store.state.projects[0]!.labels?.map((label) => label.name)).toEqual(['Z', 'A']);
    expect(store.state.tasks).toHaveLength(0);
    expect(store.read((tables) => tables.tasks.keys())).toEqual(tasks.map((task) => task.id));
  });

  it('keeps journal cursors through gaps, pruned tails and an empty table', () => {
    const root = directory(), data = legacyData(root), db = new DatabaseSync(writeV1Database(root, data));
    db.exec('DELETE FROM events WHERE seq <> 3; DELETE FROM messages');
    db.close();
    const store = open(root);
    expect(store.journal.cursor()).toMatchObject({ events: data.events!.length, messages: data.messages!.length });
    expect(store.read((tables) => tables.events.since(0, 20))).toEqual([{ seq: 3, entry: data.events![2] }]);
    expect(store.journal.appendMessage(data.messages![0]!)).toBe(data.messages!.length + 1);
  });

  it('uses the same backup for old terminal chunks and resumes a settings upgrade interrupted after commit', () => {
    const root = directory(), settings = join(root, 'settings.json');
    const original = JSON.stringify({ githubTrigger: '/continue', maxConcurrent: 7 });
    writeFileSync(settings, original);
    writeV1Database(root, { records: {}, chunks: { old: 'terminal output' } });
    const store = open(root);
    expect(store.getMeta('replay-backup-file')).toBe('control.db.pre-v2');
    expect(existsSync(join(root, 'control.db.pre-compaction'))).toBe(false);
    // At that point the old file is still in place and the new database holds the pending marker.
    store.setMeta(SETTINGS_UPGRADE_META, '1');
    close(store);
    writeFileSync(settings, original);
    const recovered = open(root);
    expect(recovered.getMeta(SETTINGS_UPGRADE_META)).toBeUndefined();
    expect(recovered.state.settings).toMatchObject({ agentTrigger: '/continue', maxConcurrent: 7 });
    expect(JSON.parse(readFileSync(settings, 'utf8'))).not.toHaveProperty('githubTrigger');
    expect(readFileSync(`${settings}.pre-v2`, 'utf8')).toBe(original);
  });

  it('refuses to replace records that changed on another connection after the backup', () => {
    const root = directory(), path = writeV1Database(root, { records: { projects: [{ ...fixtures.minimalProject }] } });
    const before = dump(path);
    expect(() => new ControlStore(root, undefined, { upgrade: () => {
      const db = new DatabaseSync(path);
      try { db.exec("UPDATE records SET data = json_set(data, '$.name', 'New')"); } finally { db.close(); }
    } })).toThrow(/another connection changed the database/);
    expect(version(path)).toBe(0);
    expect(dump(join(root, 'control.db.pre-v2'))).toBe(before);
    expect(open(root).state.projects[0]!.name).toBe('New');
  });

  it('protects a live startup through a synchronous upgrade longer than the heartbeat lease', () => {
    const root = directory(), lock = join(root, SERVICE_LOCK_FILE);
    writeV1Database(root, { records: {} });
    const upgrade = vi.fn().mockImplementationOnce(() => {
      const before = readFileSync(lock, 'utf8'), old = new Date(Date.now() - 2 * SERVICE_LOCK_STALE_MS);
      utimesSync(lock, old, old);
      expect(() => open(root)).toThrow(/already in use/);
      expect(readFileSync(lock, 'utf8')).toBe(before);
    });
    const store = new ControlStore(root, undefined, { upgrade });
    stores.push(store);
    expect(upgrade).toHaveBeenCalled();
    expect(version(store.path)).toBe(SCHEMA_VERSION);
  });

  it('rolls back if settings change while migrating and keeps the original backup', () => {
    const root = directory(), settings = join(root, 'settings.json');
    const path = writeV1Database(root, { records: {} }), before = dump(path);
    const original = JSON.stringify({ maxConcurrent: 1 }), edit = JSON.stringify({ maxConcurrent: 2 });
    writeFileSync(settings, original);
    expect(() => new ControlStore(root, undefined, { upgrade: () => writeFileSync(settings, edit) })).toThrow(/settings.json changed/);
    expect(dump(path)).toBe(before);
    expect(readFileSync(settings, 'utf8')).toBe(edit);
    expect(readFileSync(`${settings}.pre-v2`, 'utf8')).toBe(original);
  });

  it('leaves the version 1 database untouched when a record cannot be converted', () => {
    const root = directory(), data = legacyData(root);
    data.records.tasks!.push({ ...fixtures.minimalTask, id: 'task_bad', priority: 'high' } as unknown as Task & { id: string });
    const v1 = writeV1Database(root, data), before = dump(v1);
    expect(() => open(root)).toThrow(/stays as it was.*tasks\.priority: expected an integer/s);
    // The transaction rolled back the renamed tables, the new schema and every row written before the failure.
    expect(dump(v1)).toBe(before);
    expect(version(v1)).toBe(0);
    expect(existsSync(join(root, 'control.db.pre-v2'))).toBe(true);
    expect(errors(root)).toContain('stays as it was');
    // Fixed, the next start upgrades it.
    const db = new DatabaseSync(v1); db.prepare("DELETE FROM records WHERE id = 'task_bad'").run(); db.close();
    expect(open(root).records.tasks()).toHaveLength(4);
    expect(version(v1)).toBe(SCHEMA_VERSION);
  });

  it.each([
    ['a damaged journal row', "UPDATE events SET data = '{broken' WHERE id = 'event_2'", /event event_2 is damaged/],
    ['a journal entry the tables cannot hold', "UPDATE messages SET data = json_set(data, '$.text', 5) WHERE seq = 1", /message \S+: messages\.text: expected text/],
    ['a meta value no version wrote', "INSERT INTO meta (key, value) VALUES ('mystery', 'x')", /meta value mystery: no version of AIWS wrote this value/],
    ['an unknown collection', "UPDATE records SET collection = 'future' WHERE id = 'task_min'", /unknown record collection future/],
    ['an unknown state value', "INSERT INTO meta (key, value) VALUES ('state.future', 'true')", /unknown meta value state\.future/],
    ['a stale state value hiding the work records', "INSERT INTO meta (key, value) VALUES ('state.tasks', '[]')", /unexpected meta value state\.tasks/],
    ['an inconsistent id', "UPDATE records SET data = json_set(data, '$.id', 'task_gone') WHERE id = 'task_min'", /tasks task_min has a different id/],
    ['an invalid pending project', "UPDATE meta SET value = json_set(value, '$.pending[0]', 5) WHERE key = 'code-host-changes'", /meta value code-host-changes/],
    ['an invalid claim', "UPDATE meta SET value = '{\"bad\":{}}' WHERE key = 'code-host-claims'", /invalid repository claim/],
  ])('fails as a whole, and changes nothing, on %s', (_case, change, message) => {
    const root = directory(), v1 = writeV1Database(root, legacyData(root));
    const db = new DatabaseSync(v1); db.exec(change); db.close();
    const before = dump(v1);
    expect(() => open(root)).toThrow(message);
    expect(errors(root)).toMatch(message);
    expect(dump(v1)).toBe(before);
    expect(version(v1)).toBe(0);
  });

  it('refuses to start, and changes nothing, without the backup', () => {
    const root = directory(), v1 = writeV1Database(root, legacyData(root)), before = dump(v1);
    storageMaintenance.freeDiskBytes = () => 10 * 1024 * 1024;
    expect(() => open(root)).toThrow(/needs about .* of free disk space .* Nothing was changed/);
    expect(dump(v1)).toBe(before);
    expect(existsSync(join(root, 'control.db.pre-v2'))).toBe(false);

    // A copy that cannot be written stops the upgrade too.
    storageMaintenance.freeDiskBytes = freeDiskBytes;
    mkdirSync(join(root, 'control.db.pre-v2.tmp', 'blocked'), { recursive: true });
    expect(() => open(root)).toThrow(/Backing up control\.db .* failed.*Nothing was changed/s);
    expect(dump(v1)).toBe(before);
    expect(version(v1)).toBe(0);
  });

  it('makes a version before the relational schema refuse the upgraded database', () => {
    const root = directory();
    writeV1Database(root, legacyData(root));
    const store = open(root), path = store.path;
    close(store);
    const db = new DatabaseSync(path);
    try { expect(() => db.exec(V1_SCHEMA_SQL)).toThrow(/views may not be indexed/); } finally { db.close(); }
    // Nothing of the old schema was created.
    expect(version(path)).toBe(SCHEMA_VERSION);
    expect(inspect(path, (db) => db.prepare("SELECT type FROM sqlite_schema WHERE name = 'records'").get())).toEqual({ type: 'view' });
  });
});

import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { AGGREGATES, createSchema } from '../db/schema.js';
import { openRepositories, type Repositories } from '../db/repositories.js';
import { blankRow, encodeRecord, UnstorableValueError, type Aggregate, type MappedNode } from '../db/mapping.js';
import { Records, transaction } from '../db/records.js';
import { dashboard } from '../db/dashboard.js';
import { WorkQueries } from '../db/work-queries.js';
import { StateTables } from '../db/state-tables.js';
import { emptyControlState } from '../store.js';
import { runs as runMapping } from '../db/codecs/runs.js';
import { tasks as taskMapping } from '../db/codecs/tasks.js';
import { CHANGE_FEED } from '../db/codecs/code-host.js';
import type { Task } from '../types.js';
import * as fixtures from './fixtures/db-records.js';

function open(): { db: DatabaseSync; repos: Repositories } {
  const db = new DatabaseSync(':memory:'); createSchema(db);
  return { db, repos: openRepositories(db) };
}
/** Stores the synthetic records the way a save would: parents first, each collection in its order. */
function seed(repos: Repositories): void {
  repos.workspaces.put(fixtures.workspace);
  repos.generalWorkspace.put(fixtures.generalWorkspace);
  [fixtures.fullProject, fixtures.azureProject, fixtures.minimalProject].forEach((project, position) => repos.projects.put(project, { position }));
  [fixtures.agent, fixtures.minimalAgent].forEach((item, position) => repos.agents.put(item, { position }));
  repos.skills.put(fixtures.skill);
  [fixtures.workflow, fixtures.globalWorkflow].forEach((item, position) => repos.workflows.put(item, { position }));
  [fixtures.fullTask, fixtures.minimalTask, fixtures.emptyTask].forEach((task, position) => repos.tasks.put(task, { position }));
  [fixtures.fullRun, fixtures.liveRun].forEach((run, position) => repos.runs.put(run, { position }));
  repos.terminals.put(fixtures.terminal);
  [fixtures.question, fixtures.pendingQuestion].forEach((item, position) => repos.questions.put(item, { position }));
  fixtures.plannerMessages.forEach((item, position) => repos.plannerMessages.put(item, { position }));
  fixtures.schedules.forEach((item, position) => repos.schedules.put(item, { position }));
}
/** The parts of a digest (the root row, each child table subtree). */
const digestParts = (digest: string): string[] => digest.match(/[\s\S]{8}/g) ?? [];
const changes = (db: DatabaseSync): number => (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;

describe('relational records', () => {
  it('finds the last stored position only on the first insert, including rows outside the working set', () => {
    const { db, repos } = open();
    try {
      repos.projects.insertNew(fixtures.minimalProject, 0);
      repos.tasks.insertNew(fixtures.minimalTask, 500);
      const max = vi.spyOn(repos.tasks, 'maxPosition'), tables = new StateTables(repos);
      const state = { ...emptyControlState(), ...tables.read(true, { tasks: [], runs: [], questions: [] }) };
      expect(max).not.toHaveBeenCalled();
      state.tasks.push({ ...fixtures.minimalTask, id: 'first' }, { ...fixtures.minimalTask, id: 'second' });
      transaction(db, () => tables.write(state, null));
      expect(max).toHaveBeenCalledTimes(1);
      expect(tables.position('tasks', 'first')).toBe(501);
      expect(tables.position('tasks', 'second')).toBe(502);
    } finally { db.close(); }
  });

  it('aggregates the workspace dashboard by local date, including repeated DST hours and partial prices', () => {
    const { db, repos } = open();
    try {
      const { minimalProject, minimalTask, fullRun, liveRun, terminal } = fixtures;
      const taskId = minimalTask.id, projectId = minimalProject.id, now = Date.parse('2026-11-02T10:00:00Z');
      const updatedAt = '2026-11-02T04:30:00Z';
      repos.projects.put(minimalProject);
      repos.tasks.put({ ...minimalTask, status: 'done', updatedAt });
      repos.tasks.put({ ...minimalTask, id: 'archived', status: 'done', archivedAt: updatedAt, updatedAt });
      repos.tasks.put({ ...minimalTask, id: 'continuation', status: 'done', sessionContinuation: true, updatedAt });
      repos.runs.put({ ...fullRun, taskId, startedAt: '2026-11-01T01:30:00-04:00', finishedAt: '2026-11-01T05:30:10Z' });
      repos.runs.put({ ...liveRun, taskId, status: 'failed', startedAt: '2026-11-01T01:30:00-05:00', finishedAt: '2026-11-01T06:31:00Z' });
      repos.runs.put({ ...liveRun, id: 'last_day', taskId, startedAt: updatedAt, usage: { ...liveRun.usage!, totalTokens: 5 } });
      repos.runs.put({ ...liveRun, id: 'still_live', taskId, startedAt: '2026-08-01T00:00:00Z' });
      repos.runs.put({ ...fullRun, id: 'previous', taskId, startedAt: '2026-10-23T00:00:00Z' });
      repos.terminals.put({ ...terminal, startedAt: updatedAt, projectId });
      const page = dashboard(db, { days: 7, timeZone: 'America/New_York', projectIds: [projectId] }, [{ id: 'codex', name: 'Codex' }], now);
      expect(page.days).toHaveLength(7);
      expect(page.days[6]!.start - page.days[5]!.start).toBe(25 * 3600_000);
      expect(page.days[5]).toMatchObject({ total: 3, done: 1, failed: 1, running: 1 });
      expect(page.days[6]!.total).toBe(0);
      expect(page.heatmap[6]![1]).toBe(2);
      expect(page.heatmap[6]![23]).toBe(1);
      expect(page.total).toBe(3);
      expect(page.chartUsage).toEqual({ totalTokens: 51_205, costUsd: 0.4125, costComplete: false });
      expect(page.previous).toEqual({ total: 1, usage: { totalTokens: 51_200, costUsd: 0.4125, costComplete: true } });
      expect(page.recent).toEqual({ done: 3, usage: { totalTokens: 5, costUsd: null, costComplete: false } });
      expect(page.projects).toEqual([{ projectId, live: 2, done: 1, total: 3, usage: page.chartUsage, chartTotal: 3, chartTokens: 51_205 }]);
      expect(page.agents).toMatchObject([{ name: 'Codex', total: 3, live: 2, failed: 1 }, { name: fixtures.agent.name, total: 1, done: 1 }]);
      expect(page.providers.find((provider) => provider.provider === 'codex')?.total).toBe(2);
      expect(page.medianSeconds).toBe(60);
      expect(page.nextExpiry).toBe(Date.parse(updatedAt) + 86_400_001);
      expect(page.failing).toEqual({ name: 'Codex', provider: 'codex', total: 1 });
      expect(JSON.stringify(page)).not.toContain(fullRun.executionSnapshot!.context);
    } finally { db.close(); }
  });

  it('separates previous-period usage from chart rows across offsets, the rolling week and project scope', () => {
    const { db, repos } = open();
    try {
      const { minimalProject, minimalTask, liveRun } = fixtures;
      const now = Date.parse('2026-12-08T12:30:00Z');
      for (const projectId of ['visible', 'hidden']) {
        repos.projects.put({ ...minimalProject, id: projectId });
        repos.tasks.put({ ...minimalTask, id: projectId, projectId, status: 'done', updatedAt: '2026-12-07T23:00:00-02:00' });
        for (const [name, startedAt] of [
          ['before', '2026-11-25T00:00:00+01:00'], ['prior', '2026-11-25T00:00:00Z'],
          ['week', '2026-12-01T14:00:00Z'], ['chart', '2026-12-01T23:30:00-02:00'],
          ['future', '2026-12-08T10:00:00-04:00'],
        ] as const) {
          repos.runs.put({ ...liveRun, id: projectId + name, taskId: projectId, startedAt,
            status: name === 'prior' ? 'running' : 'completed', usage: { ...liveRun.usage!, totalTokens: 3 } });
        }
      }
      const result = dashboard(db, { days: 7, timeZone: 'UTC', projectIds: ['visible'] }, [], now);
      expect(result.previous).toMatchObject({ total: 2, usage: { totalTokens: 6 } });
      expect(result.days[0]).toMatchObject({ total: 1, done: 1, usage: { totalTokens: 3 } });
      expect(result.total).toBe(1);
      expect(result.recent).toEqual({ done: 1, usage: null });
      expect(result.projects).toMatchObject([{ projectId: 'visible', total: 2, done: 1, live: 1, chartTotal: 1, chartTokens: 3 }]);
      expect(result.agents).toMatchObject([{ total: 3, live: 1, done: 2 }]);
      expect(result.nextExpiry).toBe(Date.parse('2026-12-08T14:00:00Z') + 1);
    } finally { db.close(); }
  });

  it.each([
    ['+00:01', '2026-11-01T23:59:00Z', '2026-11-08T10:00:00Z'],
    ['America/Santiago', '2026-09-06T04:00:00Z', '2026-09-12T10:00:00Z'],
    ['Africa/Cairo', '2026-04-23T22:00:00Z', '2026-04-30T10:00:00Z'],
  ])('includes the first dashboard slot across unusual midnight boundaries in %s', (timeZone, startedAt, now) => {
    const { db, repos } = open();
    try {
      repos.projects.put(fixtures.minimalProject); repos.tasks.put(fixtures.minimalTask);
      repos.runs.put({ ...fixtures.liveRun, startedAt });
      const earlier = new Date(Date.parse(startedAt) - 1).toISOString();
      repos.runs.put({ ...fixtures.liveRun, id: 'prior', status: 'completed', startedAt: earlier, finishedAt: earlier });
      const page = dashboard(db, { days: 7, timeZone, projectIds: undefined }, [], Date.parse(now));
      expect(page.days[0]).toMatchObject({ start: Date.parse(startedAt), running: 1, total: 1 });
      expect(page.heatmap.flat().reduce((sum, count) => sum + count, 0)).toBe(1);
      expect(page.previous.total).toBe(1);
      expect(page.nextExpiry).toBe(Date.parse(earlier) + 7 * 86_400_000 + 1);
    } finally { db.close(); }
  });

  it('keeps a bounded usage page independent of working copies, writes and rollbacks', () => {
    const { db, repos } = open();
    try {
      transaction(db, () => seed(repos));
      const query = new WorkQueries(db), run = fixtures.fullRun, id = run.taskId!;
      const read = (skip: string[] = []) => query.runUsage([id], skip).get(id);
      const first = read()!, original = first.totalTokens;
      expect(original).toBeGreaterThan(0);
      first.totalTokens = 0;
      expect(read()!.totalTokens).toBe(original);
      db.exec('BEGIN; UPDATE runs SET u_total_tokens = 0;');
      expect(read()!.totalTokens).toBe(0);
      db.exec('ROLLBACK;');
      expect(read()!.totalTokens).toBe(original);
      expect(read([run.id])?.totalTokens ?? 0).toBe(0);
      expect(read()!.totalTokens).toBe(original);
      db.exec('UPDATE runs SET u_total_tokens = 0');
      query.changed('runs');
      expect(read()!.totalTokens).toBe(0);
    } finally { db.close(); }
  });

  it('reads only the matching owners and children of shared tables in caller order', () => {
    const { db, repos } = open();
    try {
      transaction(db, () => seed(repos));
      const { liveRun, terminal, fullRun, fullProject, generalWorkspace } = fixtures;
      const mixed = [liveRun.id, terminal.id, 'unknown', fullRun.id, liveRun.id];
      expect(repos.runs.getMany(mixed)).toStrictEqual([liveRun, fullRun, liveRun]);
      expect(repos.terminals.getMany(mixed)).toStrictEqual([terminal]);
      expect(repos.runs.get(terminal.id)).toBeUndefined();
      expect(repos.projects.getMany([generalWorkspace.id, fullProject.id])).toStrictEqual([fullProject]);
      expect(repos.runs.byKey([], true)).toEqual([]);
      const digests = (items: Array<{ key: string; digest?: string }>) => new Map(items.map((item) => [item.key, item.digest]));
      expect(digests(repos.runs.byKey(mixed, true))).toEqual(digests(repos.runs.query({}, { digests: true })));
    } finally { db.close(); }
  });

  it('keeps scalar row defaults independent across encodes and reads', () => {
    for (const aggregate of AGGREGATES) for (const table of aggregate.tables) {
      const first = blankRow(table), reference = blankRow(table);
      expect(first).not.toBe(reference);
      expect(Object.values(first).every((value) => value === null || value === 0)).toBe(true);
      for (const column of table.columns) first[column.name] = 'edited';
      expect(blankRow(table)).toEqual(reference);
    }
  });

  it('read back every record type exactly as written, absent and null kept apart', () => {
    const { db, repos } = open();
    transaction(db, () => seed(repos));
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(repos.projects.all()).toEqual([fixtures.fullProject, fixtures.azureProject, fixtures.minimalProject]);
    expect(repos.generalWorkspace.all()).toEqual([fixtures.generalWorkspace]);
    expect(repos.workspaces.all()).toEqual([fixtures.workspace]);
    expect(repos.agents.all()).toEqual([fixtures.agent, fixtures.minimalAgent]);
    expect(repos.skills.all()).toEqual([fixtures.skill]);
    expect(repos.workflows.all()).toEqual([fixtures.workflow, fixtures.globalWorkflow]);
    expect(repos.tasks.all()).toEqual([fixtures.fullTask, fixtures.minimalTask, fixtures.emptyTask]);
    expect(repos.runs.all()).toEqual([fixtures.fullRun, fixtures.liveRun]);
    expect(repos.terminals.all()).toEqual([fixtures.terminal]);
    expect(repos.questions.all()).toEqual([fixtures.question, fixtures.pendingQuestion]);
    expect(repos.plannerMessages.all()).toEqual(fixtures.plannerMessages);
    expect(repos.schedules.all()).toEqual(fixtures.schedules);
    // toEqual ignores undefined keys; the key sets must match too.
    const task = repos.tasks.get('task_min')!;
    expect(Object.keys(task).sort()).toEqual(Object.keys(fixtures.minimalTask).sort());
    expect('agentId' in task).toBe(false);
    expect(repos.tasks.get('task_full')!.agentId).toBeNull();
    expect(repos.tasks.get('task_empty')).toStrictEqual(fixtures.emptyTask);
    expect(repos.projects.get('project_full')).toStrictEqual(fixtures.fullProject);
    expect(repos.runs.get('run_live')).toStrictEqual(fixtures.liveRun);
    // A project terminal is stored without a task.
    expect(db.prepare("SELECT task_id, terminal_kind FROM runs WHERE id = 'shell_1'").get()).toEqual({ task_id: null, terminal_kind: 'script' });
  });

  it('stores keyed service data: code host watch, ignored work items, the change feed, provider catalogs, drafts and claims', () => {
    const { db, repos } = open();
    transaction(db, () => {
      Object.entries(fixtures.codeHostWatch).forEach(([key, value], position) => repos.codeHostWatch.put(value, { key, position }));
      Object.entries(fixtures.ignoredWorkItems).forEach(([key, numbers], position) => repos.ignoredWorkItems.put({ numbers }, { key, position }));
      Object.entries(fixtures.providerModels).forEach(([key, value], position) => repos.providerCatalogs.put(value, { key, position }));
      repos.changeFeed.put({ scopes: { 'github:org': { cursor: null, polledAt: 1_700_000_000_000 }, 'github:user': { cursor: 'etag-1', polledAt: 1 } }, pending: ['project_full'] }, { key: CHANGE_FEED });
      repos.taskDrafts.put({ projectId: null, title: 'Taslak', description: fixtures.TURKISH, updatedAt: '2026-12-01T09:00:00.000Z' }, { key: '' });
      repos.taskDrafts.put({ projectId: 'project_full', title: '', description: 'x', updatedAt: '2026-12-01T09:01:00.000Z' }, { key: 'user_1' });
      repos.claims.replace([{ projectId: 'project_full', repository: 'example/örnek', owner: 'controller-a', checkedAt: '2026-12-01T09:00:00.000Z' }, { projectId: 'project_full', repository: 'old/repo', owner: null, checkedAt: '2026-12-01T08:00:00.000Z', error: 'rate limited' }]);
    });
    expect(Object.fromEntries(repos.codeHostWatch.query().map((item) => [item.key, item.value]))).toStrictEqual(fixtures.codeHostWatch);
    expect(Object.fromEntries(repos.ignoredWorkItems.query().map((item) => [item.key, item.value.numbers]))).toStrictEqual(fixtures.ignoredWorkItems);
    expect(Object.fromEntries(repos.providerCatalogs.query().map((item) => [item.key, item.value]))).toStrictEqual(fixtures.providerModels);
    expect(repos.changeFeed.get(CHANGE_FEED)).toStrictEqual({ scopes: { 'github:org': { cursor: null, polledAt: 1_700_000_000_000 }, 'github:user': { cursor: 'etag-1', polledAt: 1 } }, pending: ['project_full'] });
    expect(repos.taskDrafts.get('')).toStrictEqual({ projectId: null, title: 'Taslak', description: fixtures.TURKISH, updatedAt: '2026-12-01T09:00:00.000Z' });
    expect(repos.taskDrafts.keys()).toEqual(['', 'user_1']);
    expect(repos.claims.all()).toEqual([
      { projectId: 'project_full', repository: 'example/örnek', owner: 'controller-a', checkedAt: '2026-12-01T09:00:00.000Z' },
      { projectId: 'project_full', repository: 'old/repo', owner: null, checkedAt: '2026-12-01T08:00:00.000Z', error: 'rate limited' },
    ]);
  });

  it('keeps run script parameters sealed one value at a time', () => {
    const { repos, db } = open();
    const sealer = { seal: (text: string) => `sealed:${Buffer.from(text).toString('base64')}`, open: (sealed: string) => Buffer.from(sealed.slice(7), 'base64').toString() };
    const history = ['--watch --port 3000', { port: '3000', verbose: true, quiet: false, name: 'Ömer' }, {}];
    repos.runScriptHistory.write('project_full', 'script_1', history, sealer);
    expect(repos.runScriptHistory.read('project_full', 'script_1', sealer)).toEqual(history);
    const stored = JSON.stringify(db.prepare('SELECT * FROM run_script_history_fields').all()) + JSON.stringify(db.prepare('SELECT * FROM run_script_history').all());
    expect(stored).not.toContain('3000');
    repos.runScriptHistory.write('project_full', 'script_1', [], sealer);
    expect(repos.runScriptHistory.read('project_full', 'script_1', sealer)).toEqual([]);
  });

  it('writes again only the parts of a record that changed since the digest of its last write', () => {
    const { db, repos } = open();
    transaction(db, () => seed(repos));
    const task = structuredClone(fixtures.fullTask);
    const digest = repos.tasks.put(task);
    const before = changes(db);
    expect(repos.tasks.put(task, {}, digest)).toEqual(digest);
    expect(changes(db)).toBe(before);
    // One more tag rewrites the tag rows (2 deleted, 3 inserted) and nothing else.
    task.tags = [...task.tags!, 'yeni'];
    const next = repos.tasks.put(task, {}, digest);
    expect(changes(db) - before).toBe(5);
    expect(digestParts(next).filter((part, index) => part !== digestParts(digest)[index])).toHaveLength(1);
    expect(repos.tasks.get(task.id)).toStrictEqual(task);
    expect(repos.tasks.digestOf(task)).toEqual(next);
  });

  it('deletes a record with its child rows, and a project with the records it owns', () => {
    const { db, repos } = open();
    transaction(db, () => seed(repos));
    const left = (id: string): number => taskMapping.tables.reduce((sum, table) => sum + (db.prepare(`SELECT COUNT(*) AS n FROM ${table.name} WHERE ${table === taskMapping.root ? 'id' : 'task_id'} = ?`).get(id) as { n: number }).n, 0);
    expect(left('task_full')).toBeGreaterThan(20);
    repos.tasks.delete('task_full');
    expect(left('task_full')).toBe(0);
    // Its run went with it (foreign key), with the run's snapshot rows; no child row is left without its parent.
    expect(repos.runs.get('run_full')).toBeUndefined();
    expect(db.prepare("SELECT COUNT(*) AS n FROM run_snapshot_skills_files WHERE run_id = 'run_full'").get()).toEqual({ n: 0 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    transaction(db, () => repos.projects.delete('project_full'));
    expect(repos.tasks.keys()).toEqual(['task_min']);
    expect(repos.terminals.all()).toEqual([]);
    expect(repos.schedules.all()).toEqual([]);
    expect(repos.plannerMessages.all()).toEqual([]);
    expect(repos.workflows.keys()).toEqual(['workflow_global']);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('pages the journals by seq, deletes a task’s entries and keeps only the newest', () => {
    const { db, repos } = open();
    transaction(db, () => { for (const event of fixtures.events) repos.events.append(event); for (const message of fixtures.messages) repos.messages.append(message); });
    expect(repos.events.records.all()).toStrictEqual(fixtures.events);
    expect(repos.messages.records.all()).toStrictEqual(fixtures.messages);
    const first = repos.events.page({ limit: 3 });
    expect(first.items.map((event) => event.id)).toEqual(['event_6', 'event_7', 'event_8']);
    const second = repos.events.page({ limit: 3, before: first.nextCursor! });
    expect(second.items.map((event) => event.id)).toEqual(['event_3', 'event_4', 'event_5']);
    expect(repos.events.page({ limit: 10, taskId: 'task_full' }).items.map((event) => event.id)).toEqual(['event_1', 'event_3', 'event_5']);
    expect(repos.messages.page({ limit: 10, runId: 'run_full' })).toEqual({ items: [fixtures.messages[0]], nextCursor: null });
    // A known key with another type, and keys no column is for, are kept as free-form rows.
    expect(db.prepare("SELECT project_id FROM events WHERE id = 'event_5'").get()).toEqual({ project_id: null });
    expect(db.prepare("SELECT COUNT(*) AS n FROM event_data_fields WHERE event_id = 'event_5'").get()).toEqual({ n: 10 });
    expect(repos.events.deleteTask('task_full')).toBe(3);
    expect(db.prepare("SELECT COUNT(*) AS n FROM event_data_fields WHERE event_id = 'event_5'").get()).toEqual({ n: 0 });
    expect(repos.events.keepNewest(2)).toBe(3);
    expect(repos.events.records.keys()).toEqual(['event_7', 'event_8']);
    // An entry written again keeps its place.
    repos.messages.append({ ...fixtures.messages[0]!, text: 'düzeltildi' });
    expect(repos.messages.records.all().map((message) => message.text)).toEqual(['düzeltildi', '', 'Başladı']);
  });

  it('resumes interrupted event retention across sequence gaps without losing recent rows or children', () => {
    const { db, repos } = open();
    try {
      db.exec(`WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n<20000)
        INSERT INTO events(seq,id,type,message,created_at) SELECT n*2, 'event'||n, 'sample', 'test', 'at' FROM s`);
      repos.events.append(fixtures.events[4]!);
      const last = repos.events.last();
      db.exec('BEGIN');
      expect(repos.events.keepNewest(0)).toBe(20001);
      db.exec('ROLLBACK');
      expect(repos.events.records.count('', [])).toBe(20001);
      db.exec(`CREATE TEMP TRIGGER refuse_retention BEFORE DELETE ON events WHEN OLD.seq = 30000
        BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
      expect(() => repos.events.keepNewest(2)).toThrow('interrupted');
      const left = repos.events.records.count('', []);
      expect(left).toBeLessThan(20001);
      expect(left).toBeGreaterThan(2);
      db.exec('DROP TRIGGER refuse_retention');
      expect(repos.events.keepNewest(2)).toBe(left - 2);
      expect(repos.events.records.keys()).toEqual(['event20000', fixtures.events[4]!.id]);
      expect(repos.events.records.get(fixtures.events[4]!.id)).toStrictEqual(fixtures.events[4]);
      expect(repos.events.keepNewest(2)).toBe(0);
      expect(repos.events.keepNewest(0)).toBe(2);
      expect(db.prepare('SELECT COUNT(*) AS n FROM event_data_fields').get()).toEqual({ n: 0 });
      expect(repos.events.last()).toBe(last);
    } finally { db.close(); }
  });

  it('keeps the audit log append-only and filters it', () => {
    const { db, repos } = open();
    const seqs = fixtures.auditRecords.map((record) => repos.audit.append(record));
    expect(seqs).toEqual([1, 2, 3, 4]);
    expect(repos.audit.query({}, 10)).toStrictEqual(fixtures.auditRecords.map((record, index) => ({ ...record, seq: seqs[index] })).reverse());
    expect(repos.audit.query({ actor: 'token_1' }, 10).map((record) => record.id)).toEqual(['audit_3']);
    expect(repos.audit.query({ actor: 'run_full' }, 10).map((record) => record.id)).toEqual(['audit_4']);
    expect(repos.audit.query({ text: 'İzleme' }, 10).map((record) => record.id)).toEqual(['audit_3']);
    expect(repos.audit.query({ text: 'görev' }, 10).map((record) => record.id)).toEqual(['audit_2']);
    expect(repos.audit.query({ type: 'auth', categories: ['auth', 'role'] }, 10).map((record) => record.id)).toEqual(['audit_1']);
    expect(repos.audit.query({ projectId: 'project_full', before: 3 }, 10).map((record) => record.id)).toEqual(['audit_2']);
    expect(() => db.exec("UPDATE audit SET message = 'x' WHERE id = 'audit_1'")).toThrow(/cannot be changed/);
    expect(() => db.exec("UPDATE audit_details SET text_value = 'x'")).toThrow(/cannot be changed/);
    expect(() => db.exec("DELETE FROM audit_details WHERE audit_id = 'audit_1'")).toThrow(/only by their retention/);
    expect(() => db.exec("DELETE FROM audit WHERE id = 'audit_1'")).toThrow(/only by their retention/);
    expect(repos.audit.prune(fixtures.auditRecords[2]!.at)).toBe(2);
    expect(repos.audit.query({}, 10).map((record) => record.id)).toEqual(['audit_4', 'audit_3']);
    expect(db.prepare("SELECT COUNT(*) AS n FROM audit_details WHERE audit_id = 'audit_1'").get()).toEqual({ n: 0 });
  });

  it('refuses values it cannot store instead of dropping them', () => {
    const { db, repos } = open();
    transaction(db, () => seed(repos));
    const task = (change: Record<string, unknown>): Task => ({ ...fixtures.minimalTask, ...change }) as Task;
    expect(() => repos.tasks.put(task({ github: { issueNumber: 1 } }))).toThrow(/tasks\.github: field has no mapping/);
    expect(() => repos.tasks.put(task({ priority: 'high' }))).toThrow(/tasks\.priority: expected an integer/);
    expect(() => repos.tasks.put(task({ priority: 1.5 }))).toThrow(UnstorableValueError);
    expect(() => repos.tasks.put(task({ title: undefined }))).toThrow(/tasks\.title: required field is missing/);
    expect(() => repos.tasks.put(task({ tags: null }))).toThrow(/tasks\.tags: field may not be null/);
    // A run's in-memory replay is never stored.
    const { terminalOutput: _output, ...stored } = { ...fixtures.liveRun, terminalOutput: 'çıktı' };
    repos.runs.put({ ...fixtures.liveRun, terminalOutput: 'çıktı' });
    expect(repos.runs.get('run_live')).toStrictEqual(stored);
  });

  it('stores free-form values of any depth as value trees and reads them back byte for byte', () => {
    const { db, repos } = open();
    transaction(db, () => seed(repos));
    // An object member named __proto__, as JSON.parse makes it.
    const keys = JSON.parse('{"": "empty key", "0": "numeric", "10": "ten", "a.b": "dotted", "__proto__": { "polluted": true }, "ı": "dotless"}') as Record<string, unknown>;
    let deep: unknown = 'bottom';
    for (let level = 0; level < 1000; level++) deep = level % 2 ? [deep] : { level, deep };
    const values: Record<string, unknown> = {
      scalars: { text: `değer ${fixtures.TURKISH} \u{1F600} "q" \\ \n\t`, empty: '', zero: 0, negative: -42, float: 0.1 + 0.2, max: Number.MAX_SAFE_INTEGER, min: Number.MIN_SAFE_INTEGER, huge: 1.7976931348623157e308, tiny: 5e-324, yes: true, no: false, nothing: null },
      containers: { emptyList: [], emptyMap: {}, listOfMaps: [{ a: 1 }, { b: [{ c: { d: [true, null] } }] }], mixed: [null, 'a', 1, [], {}, [[[]]]] },
      keys, deep,
    };
    const pluginData = Object.fromEntries(Object.entries(values).map(([name, value]) => [`acme.${name}`, { value }]));
    const task = { ...fixtures.minimalTask, id: 'task_tree', pluginData: { ...pluginData, 'acme.rows': { a: [1, { b: 'x' }] }, 'acme.none': {} } };
    repos.tasks.put(task, { position: 3 });
    // The record's fields come back in mapping order; free-form values in their own order.
    const { pluginData: read, ...fields } = repos.tasks.get('task_tree')!, { pluginData: written, ...expected } = task;
    expect(fields).toStrictEqual(expected);
    expect(JSON.stringify(read)).toBe(JSON.stringify(written));
    expect(Object.getPrototypeOf(repos.tasks.get('task_tree')!.pluginData!['acme.keys']!.value)).toBe(Object.prototype);
    // One row per value, array and object: node, parent, key or position, type, value.
    expect(db.prepare("SELECT node, parent, key, position, type, text_value, num_value FROM task_plugin_data_values WHERE task_id = 'task_tree' AND plugin_id = 'acme.rows' ORDER BY node").all().map((row) => ({ ...row }))).toEqual([
      { node: 0, parent: null, key: 'a', position: null, type: 'array', text_value: null, num_value: null },
      { node: 1, parent: 0, key: null, position: 0, type: 'number', text_value: null, num_value: 1 },
      { node: 2, parent: 0, key: null, position: 1, type: 'object', text_value: null, num_value: null },
      { node: 3, parent: 2, key: 'b', position: null, type: 'string', text_value: 'x', num_value: null },
    ]);
    // A read record has the digest its write had, so the next save writes nothing.
    const stored = repos.tasks.query({ where: "id = 'task_tree'" }, { digests: true })[0]!;
    expect(stored.digest).toBe(repos.tasks.digestOf(task, { position: 3 }));

    // What JSON would write: toJSON, undefined members left out, undefined and functions in a list as null, -0 as 0, NaN as null.
    const loose = { date: new Date(0), gone: undefined, fn: () => 1, list: [undefined, () => 1, -0, Number.NaN, Infinity], boxed: [new String('s'), new Number(2)] };
    repos.tasks.put({ ...task, pluginData: { 'acme.loose': loose } });
    expect(JSON.stringify(repos.tasks.get('task_tree')!.pluginData)).toBe(JSON.stringify({ 'acme.loose': loose }));

    // Event data of any shape, a connection's host fields, audit details.
    const events = [{ ...fixtures.events[0]!, id: 'event_tree', data: { projectId: { not: 'text' }, url: 'u', nested: values.containers } }, ...['text', [1, { a: [2] }], 42, false].map((data, index) => ({ ...fixtures.events[0]!, id: `event_tree_${index}`, data }))];
    for (const event of events) repos.events.append(event);
    // Known event data keys come first, in typed columns.
    for (const event of events) expect(repos.events.records.get(event.id)).toStrictEqual(event);
    const project = { ...fixtures.minimalProject, id: 'project_tree', connection: { host: 'acme', repository: 'a/b', board: { columns: [{ id: 1, done: [true] }] }, area: ['x', ['y']] } };
    repos.projects.put(project, { position: 5 });
    expect(repos.projects.get('project_tree')).toStrictEqual(project);
    const audit = { ...fixtures.auditRecords[0]!, id: 'audit_tree', data: { request: { headers: [{ name: 'x', values: ['1', '2'] }] }, deep: values.containers } };
    const seq = repos.audit.append(audit);
    expect(JSON.stringify(repos.audit.query({ type: audit.type }, 10).find((record) => record.id === 'audit_tree'))).toBe(JSON.stringify({ ...audit, seq }));
    repos.audit.append({ ...fixtures.auditRecords[1]!, id: 'audit_empty', data: {} });
    expect(repos.audit.query({}, 10).find((record) => record.id === 'audit_empty')!.data).toStrictEqual({});

    // What JSON could not write either.
    const cyclic: Record<string, unknown> = { list: [] }; (cyclic.list as unknown[]).push(cyclic);
    expect(() => repos.tasks.put({ ...task, pluginData: { 'acme.x': cyclic } })).toThrow(/tasks\.pluginData\.acme\.x\.list\[0\]: the value contains itself/);
    expect(() => repos.tasks.put({ ...task, pluginData: { 'acme.x': { n: 1n } } })).toThrow(/acme\.x\.n: a bigint is not a JSON value/);
  });

  it('keeps text exactly, with control characters and Turkish letters', () => {
    const { repos } = open();
    const text = `a\u0000b\u0001\r\n\t${fixtures.TURKISH}\u{1F600}`;
    repos.messages.append({ ...fixtures.messages[0]!, text });
    expect(repos.messages.records.all()[0]!.text).toBe(text);
  });

  it('round-trips random records of every mapping', () => {
    for (const mapping of AGGREGATES) {
      const db = new DatabaseSync(':memory:'); createSchema(db);
      // Random records reference nothing that exists.
      db.exec('PRAGMA foreign_keys = OFF');
      const random = seeded(mapping.name.length * 7919);
      const records = new Records<unknown>(db, mapping as Aggregate<unknown>);
      const written: Array<{ key: string; value: unknown }> = [], digests: string[] = [];
      for (let index = 0; index < 60; index++) {
        const value = sample(mapping.node, random) as Record<string, unknown>;
        const key = mapping.keyField ? `${mapping.name}_${index}` : `key_${index}`;
        if (mapping.keyField) value[mapping.keyField] = key;
        // A project terminal has no task and a task run no terminal kind.
        if (mapping === runMapping) value.taskId = value.terminalKind === undefined ? 'task_1' : '';
        digests.push(records.put(value, { key, position: index }));
        written.push({ key, value });
        expect(() => encodeRecord(mapping as Aggregate<unknown>, value, { key, position: index })).not.toThrow();
      }
      // Read in key order and put back in collection order; each with the digest of its write (a journal entry gets its seq on insert).
      if (mapping.order === 'position') expect(records.query({}, { digests: true }).map((item) => item.digest), mapping.name).toEqual(digests);
      const read = records.query().map(({ key, value }) => { const copy = { ...(value as Record<string, unknown>) }; if (mapping.name === 'audit') delete copy.seq; return { key, value: copy }; });
      expect(read, mapping.name).toStrictEqual(written);
    }
  });
});

/** A small seeded generator (mulberry32), so a failing sample can be reproduced. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const WORDS = ['', 'a', 'ışık', 'Ünlü', 'x y', '0', 'null', '{"json":1}', 'line\nnext'];
/** A random free-form object: scalars, and lists and objects nested a few levels deep. */
function freeForm(random: () => number, depth = 0): Record<string, unknown> {
  const scalar = (): unknown => [() => WORDS[Math.floor(random() * WORDS.length)], () => Math.round(random() * 1000) / 8 - 50, () => random() < 0.5, () => null][Math.floor(random() * 4)]!();
  const item = (): unknown => { const kind = random(); return depth > 3 || kind < 0.6 ? scalar() : kind < 0.8 ? Array.from({ length: Math.floor(random() * 3) }, () => kind < 0.7 ? scalar() : freeForm(random, depth + 1)) : freeForm(random, depth + 1); };
  const value: Record<string, unknown> = {};
  for (let index = Math.floor(random() * 4); index > 0; index--) value[`k${Math.floor(random() * 100)}`] = item();
  return value;
}
/** A random value that the mapping `node` describes. */
function sample(node: MappedNode, random: () => number): unknown {
  if (node.kind === 'seq') return undefined;
  if (node.optional && random() < 0.3) return undefined;
  if (node.nullable && random() < 0.3) return null;
  const count = (): number => Math.floor(random() * 4);
  switch (node.kind) {
    case 'scalar':
      if (node.type === 'text') return WORDS[Math.floor(random() * WORDS.length)]!;
      if (node.type === 'integer') return Math.floor(random() * 2_000_000) - 1_000_000;
      if (node.type === 'real') return random() * 1e6 - 5e5;
      return random() < 0.5;
    case 'struct': {
      const value: Record<string, unknown> = node.rest ? freeForm(random) : {};
      for (const [key] of node.fields) delete value[key];
      for (const [key, field] of node.fields) { const item = sample(field, random); if (item !== undefined) value[key] = item; }
      return value;
    }
    case 'union': {
      const variants = [...node.variants], [tag, fields] = variants[Math.floor(random() * variants.length)]!;
      const value: Record<string, unknown> = { [node.tag]: tag };
      for (const [key, field] of fields) { const item = sample(field, random); if (item !== undefined) value[key] = item; }
      return value;
    }
    case 'side': return sample(node.inner, random);
    case 'list': return Array.from({ length: count() }, () => sample(node.table.content!, random));
    case 'map': return Object.fromEntries(Array.from({ length: count() }, (_, index) => [`${WORDS[index % WORDS.length]}#${index}`, sample(node.table.content!, random)]));
    case 'freeForm': return freeForm(random);
  }
}

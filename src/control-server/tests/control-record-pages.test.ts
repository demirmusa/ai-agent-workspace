import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startControlServer, type RunningControlServer } from '../server.js';
import type { ControlState, Question, Run, Task } from '../types.js';
import { everyProvider } from './helpers/every-provider.js';
import { liveRun } from './fixtures/db-records.js';

const roots: string[] = []; const servers: RunningControlServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const TOKEN = 'record-pages-secret', headers = { Authorization: `Bearer ${TOKEN}` };
const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'aiws-record-pages-')); roots.push(root);
  const repository = join(root, 'repository'); mkdirSync(repository);
  const server = await startControlServer({ host: '127.0.0.1', port: 0, dataDir: everyProvider(join(root, 'data')), token: TOKEN }); servers.push(server);
  const project = server.service.createProject({ name: 'Pages', repositoryPath: repository });
  const get = async <T>(path: string): Promise<{ status: number; body: T }> => { const response = await fetch(`${server.url}/api${path}`, { headers }); return { status: response.status, body: await response.json() as T }; };
  /** A task with the given fields, written straight into the state and saved. */
  const task = (title: string, fields: Partial<Task> = {}): Task => {
    const created = server.service.createTask({ projectId: project.id, title }), item = server.service.store.records.tasks().find((entry) => entry.id === created.id)!;
    Object.assign(item, fields); server.service.store.markChanged({ tasks: [item] }); server.service.store.save();
    return item;
  };
  const run = (id: string, taskId: string, fields: Partial<Run> = {}): Run => {
    const item: Run = { id, taskId, provider: 'codex', status: 'completed', startedAt: at(0), finishedAt: at(1), exitCode: 0, executionMode: 'native', pendingCommands: [], continuation: 0, ...fields };
    server.service.store.state.runs.push(item); server.service.store.markChanged({ runs: [item] }); server.service.store.save();
    return item;
  };
  return { server, project, get, task, run };
}
interface Page<T> { items: T[]; nextCursor: string | null; total: number }

describe('record pages', () => {
  it('streams complete collections in one authorized snapshot across concurrent commits', async () => {
    const { server, project, task, get } = await setup();
    const example = task('before', { status: 'done' }), store = server.service.store;
    const copies = Array.from({ length: 125 }, (_, i) => ({ ...example, id: 'copy' + (i + 1) }));
    store.state.tasks.push(...copies);
    store.markChanged({ tasks: copies });
    store.save();
    const iterator = store.exportRecords([project.id]);
    expect(iterator.next().value).toEqual({ name: 'tasks' });
    const first = iterator.next().value!.items!;
    expect(first.length).toBeLessThan(126);
    const last = server.service.task('copy125');
    last.title = 'after';
    store.markChanged({ tasks: [last] });
    store.save();
    const rest = Array.from(iterator).flatMap(part => part.items ?? []);
    expect(rest.at(-1)).toMatchObject({ id: 'copy125', title: 'before' });
    const all = (await get<ControlState>('/state?all=true&journal=0')).body;
    expect(all.tasks).toHaveLength(126);
    expect(all.tasks.at(-1)).toMatchObject({ id: 'copy125', title: 'after' });
    expect(all).not.toHaveProperty('events');
    expect(Array.from(store.exportRecords([])).filter(part => part.items)).toEqual([]);
    const abandoned = store.exportRecords();
    abandoned.next(); abandoned.next(); abandoned.return();
    expect(store.pages().tasks({ limit: 1 }).total).toBe(126);
  });

  it('returns dashboard aggregates without hydrating history and validates the calendar', async () => {
    const { server, task, project, get } = await setup();
    const owner = task('Dashboard', { status: 'done' });
    server.service.store.update((tables) => tables.runs.insertNew({ ...liveRun, taskId: owner.id, status: 'completed', startedAt: new Date(Date.now() - 60_000).toISOString(), finishedAt: new Date().toISOString() }, 0));
    const path = `/dashboard?days=30&projectId=${project.id}&timeZone=Europe%2FIstanbul`;
    const page = await get<{ days: unknown[]; total: number }>(path);
    expect(page.status).toBe(200);
    expect(page.body.days).toHaveLength(30);
    expect(page.body.total).toBe(1);
    expect((await get('/dashboard?projectId=other')).body).toMatchObject({ total: 0, agents: [], projects: [], chartUsage: null });
    expect((await get('/dashboard?projectId=')).body).toMatchObject({ total: 0, nextExpiry: null, projects: [], chartUsage: null });
    expect((await get('/dashboard?days=365')).status).toBe(400);
    expect((await get('/dashboard?timeZone=Unknown/Unknown')).status).toBe(400);
    expect(server.service.store.state.runs).toHaveLength(0);
  });

  it('counts Unicode labels once per task and updates run-only counts without mutating old statistics', async () => {
    const { server, project, task, run } = await setup();
    const item = task('Labels', { tags: ['Üye', 'üYE', '__proto__', 'constructor'] });
    const stats = () => server.service.store.projectStats()[project.id]!;
    const before = stats();
    expect(before.labels).toEqual({ 'üye': 1, ['__proto__']: 1, constructor: 1 });
    const running = run('r1', item.id, { status: 'running', finishedAt: null });
    const during = stats();
    expect([before.runningAgents, during.runningAgents]).toEqual([0, 1]);
    expect(before.labels).toBe(during.labels);
    running.status = 'completed'; running.finishedAt = at(5);
    server.service.store.markChanged({ runs: [running] }); server.service.store.save();
    expect([during.runningAgents, stats().runningAgents]).toEqual([1, 0]);
  });

  it('reads the recent finished task list by end time with one run per visible task', async () => {
    const { task, run, get, project } = await setup();
    const first = task('First', { status: 'done' }), next = task('Next', { status: 'done' }), old = task('Old', { status: 'done' });
    run('ended-before', old.id, { startedAt: at(0), finishedAt: at(1) });
    run('last-started', first.id, { startedAt: at(8), finishedAt: at(9) });
    run('last-ended', first.id, { startedAt: at(2), finishedAt: at(10) });
    run('next', next.id, { startedAt: at(6), finishedAt: at(7) });
    run('still-active', next.id, { status: 'running', startedAt: at(8), finishedAt: null });
    const path = `/runs?finishedSince=${at(2)}&recentTasks=8`;
    const page = (await get<Page<Run>>(`${path}&projectId=${project.id}`)).body;
    expect(page.total).toBe(2);
    expect(page.items.map((item) => item.id)).toEqual(['last-ended', 'next']);
    expect((await get<Page<Run>>(`${path}&projectId=other`)).body.total).toBe(0);
    const subset = (await get<Page<Run>>(`${path}&limit=1`)).body;
    expect((await get<Page<Run>>(`${path}&cursor=${subset.nextCursor}`)).body.items.map((item) => item.id)).toEqual(['next']);
    for (const query of ['recentTasks=8', 'recentTasks=0', 'recentTasks=201', 'recentTasks=bad']) {
      expect((await get(`/runs?${query}${query.endsWith('=8') ? '' : `&finishedSince=${at(0)}`}`)).status, query).toBe(400);
    }
  });

  it('limits board runs by task, keeps the latest agent and applies project and time filters', async () => {
    const { task, run, get, project } = await setup();
    const first = task('One', { status: 'done' }), second = task('Two', { status: 'done' });
    run('earlier', first.id, { startedAt: at(1), finishedAt: at(2) });
    run('agent', first.id, { startedAt: at(2), finishedAt: at(5) });
    run('tied-agent', first.id, { startedAt: at(2), finishedAt: at(5) });
    run('command', first.id, { provider: 'command', startedAt: at(6), finishedAt: at(7) });
    run('second', second.id, { startedAt: at(3), finishedAt: at(4) });
    const path = `/runs?latest=1&taskId=${first.id},${second.id}`;
    const page = (await get<Page<Run>>(`${path}&limit=2`)).body;
    expect(page.total).toBe(3);
    expect(page.items.map((item) => item.id)).toEqual(['command', 'second']);
    expect((await get<Page<Run>>(`${path}&cursor=${page.nextCursor}`)).body.items.map((item) => item.id)).toEqual(['agent']);
    expect((await get<Page<Run>>(`${path}&projectId=other`)).body.total).toBe(0);
    expect((await get<Page<Run>>(`${path}&projectId=${project.id}`)).body.total).toBe(3);
    expect((await get<Page<Run>>(`${path}&projectId=`)).body.total).toBe(0);
    expect((await get<Page<Run>>(`/runs?taskId=${first.id}`)).body.total).toBe(4);
    expect((await get<Page<Run>>(`/runs?taskId=${first.id}&startedThrough=${at(2)}&finishedSince=${at(3)}`)).body.total).toBe(2);
    for (const query of ['latest=1', 'latest=maybe', 'startedThrough=bad', `latest=1&taskId=${'t,'.repeat(201)}`]) {
      expect((await get(`/runs?${query}`)).status, query).toBe(400);
    }
  });

  it('serves the live state, every record with ?all=1, and the rest a page at a time', async () => {
    const { server, project, get, task, run } = await setup();
    const backlog = task('Waiting idea'), ready = task('Ready work', { status: 'ready' }), done = task('Finished', { status: 'done' });
    const archived = task('Old review', { status: 'review', archivedAt: at(5) });
    run('run_done_1', done.id, { startedAt: at(1) }); run('run_done_2', done.id, { startedAt: at(2) });
    run('run_ready_old', ready.id, { startedAt: at(1) }); run('run_ready_new', ready.id, { startedAt: at(3) });
    run('run_live', done.id, { status: 'running', startedAt: at(4), finishedAt: null, exitCode: null });
    const question: Question = { id: 'question_done', runId: 'run_done_1', taskId: done.id, text: 'Why?', answer: 'Because', status: 'answered', createdAt: at(2), answeredAt: at(3) };
    server.service.store.state.questions.push(question); server.service.store.markChanged({ questions: [question] }); server.service.store.save();

    // Live: active tasks, live runs and their tasks, and the latest run of each active task; no answered question.
    const live = (await get<ControlState>('/state')).body;
    expect(live.tasks.map((item) => item.id).sort()).toEqual([done.id, ready.id].sort());
    expect(live.runs.map((item) => item.id).sort()).toEqual(['run_live', 'run_ready_new']);
    expect(live.questions).toEqual([]);
    expect(live.projectStats![project.id]).toMatchObject({ statuses: { backlog: 1, ready: 1, done: 1 }, archived: 1 });
    const all = (await get<ControlState>('/state?all=1')).body;
    expect(all.tasks.map((item) => item.id).sort()).toEqual([backlog.id, ready.id, done.id, archived.id].sort());
    expect(all.runs).toHaveLength(5); expect(all.questions).toEqual([question]);

    // Pages read the database: statuses, the archive, runs of a task, questions of a status.
    const paged = (await get<Page<Task>>(`/tasks?status=backlog,done&projectId=${project.id}`)).body;
    expect(paged.items.map((item) => item.id).sort()).toEqual([backlog.id, done.id].sort()); expect(paged).toMatchObject({ nextCursor: null, total: 2 });
    expect((await get<Page<Task>>('/tasks?archived=1')).body.items.map((item) => item.id)).toEqual([archived.id]);
    expect((await get<Page<Task>>('/tasks?archived=all&limit=10')).body.total).toBe(4);
    expect((await get<Page<Run>>(`/runs?taskId=${done.id}`)).body.items.map((item) => item.id)).toEqual(['run_live', 'run_done_2', 'run_done_1']);
    expect((await get<Page<Run>>(`/runs?finishedSince=${at(1)}&status=completed`)).body.total).toBe(4);
    expect((await get<Page<Question>>('/questions?status=answered')).body.items).toEqual([question]);
    expect((await get<Question>(`/questions/${question.id}`)).body).toEqual(question);
    // A task carries its runs' usage summed, whichever of its runs the page holds.
    const usage = (tokens: number) => ({ inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: tokens, costUsd: null, recordedAt: at(2) });
    run('run_usage_1', done.id, { startedAt: at(1), usage: usage(100) }); run('run_usage_2', done.id, { startedAt: at(2), usage: usage(50) });
    expect((await get<Page<Task>>(`/tasks?id=${done.id}`)).body.items[0]!.runUsage).toMatchObject({ totalTokens: 150, runs: 2, costUsd: null, costComplete: false });
    // Without parameters, the first page of the tasks that are not archived.
    expect((await get<Page<Task>>('/tasks')).body).toMatchObject({ nextCursor: null, total: 3 });
    for (const bad of ['limit=0', 'limit=201', 'limit=x', 'cursor=abc', 'archived=maybe', 'updatedSince=never']) expect((await get(`/tasks?${bad}`)).status, bad).toBe(400);
  });

  it('keeps scheduled backlog tasks and the latest task of each schedule live, and counts milestones and labels of every task', async () => {
    const { server, project, get, task } = await setup();
    const scheduled = task('Later', { scheduledAt: at(50) }), plain = task('Idea', { tags: ['Bug', 'ui'] });
    task('Shipped', { status: 'done', tags: ['bug'], milestoneId: 'm1' });
    task('Open milestone work', { milestoneId: 'm1' }); task('Archived bug', { tags: ['bug'], archivedAt: at(5) });
    const live = (await get<ControlState>('/state')).body, ids = live.tasks.map((item) => item.id);
    expect(ids).toContain(scheduled.id); expect(ids).not.toContain(plain.id);
    // A schedule's latest task stays live after it is done, so the schedules tab shows how it went.
    const schedule = server.service.schedules.create({ projectId: project.id, recurrence: { kind: 'daily', times: ['09:00'] }, task: { title: 'Nightly' } });
    const opened = server.service.schedules.runNow(schedule.id), item = server.service.store.records.tasks().find((entry) => entry.id === opened.id)!;
    Object.assign(item, { status: 'done' }); server.service.store.markChanged({ tasks: [item] }); server.service.store.save();
    expect((await get<ControlState>('/state')).body.tasks.map((entry) => entry.id)).toContain(opened.id);
    expect(live.projectStats![project.id]).toMatchObject({ milestones: { m1: { open: 1, closed: 1 } }, labels: { bug: 2, ui: 1 } });
  });

  it('pages newest created first after the last record of the previous page, ties broken by id, without repeats or gaps', async () => {
    const { server, get, task } = await setup();
    const items = Array.from({ length: 23 }, (_, index) => task(`Task ${index}`, { status: 'done', createdAt: at(Math.floor(index / 4)), updatedAt: at(30 - index) }));
    const newest = (key: 'createdAt' | 'updatedAt') => [...items].sort((a, b) => b[key].localeCompare(a[key]) || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0)).map((item) => item.id);
    const read = async (query: string, during?: (pages: number) => void) => {
      const seen: string[] = []; let cursor: string | null = null, pages = 0;
      do {
        const { body }: { body: Page<Task> } = await get<Page<Task>>(`/tasks?status=done&limit=5${query}${cursor ? `&cursor=${cursor}` : ''}`);
        expect(body.total).toBe(23); seen.push(...body.items.map((item) => item.id)); cursor = body.nextCursor; pages++; during?.(pages);
      } while (cursor);
      expect(pages).toBe(5); return seen;
    };
    expect(await read('')).toEqual(newest('createdAt'));
    expect(await read('&order=updated')).toEqual(newest('updatedAt'));
    // The creation order never changes: a task updated while a loop pages is still read exactly once.
    const oldest = items[0]!;
    const update = (pages: number) => { if (pages !== 2) return; Object.assign(oldest, { updatedAt: at(59) }); server.service.store.markChanged({ tasks: [oldest] }); server.service.store.save(); };
    expect(await read('', update)).toEqual(newest('createdAt'));
    // A cursor continues the order of the page that returned it only.
    const first = (await get<Page<Task>>('/tasks?status=done&limit=5')).body;
    expect((await get(`/tasks?status=done&limit=5&order=updated&cursor=${first.nextCursor}`)).status).toBe(400);
    expect((await get('/tasks?status=done&order=sideways')).status).toBe(400);
  });

  it('searches as the interface does: Turkish case folding, task keys, work item numbers and labels', async () => {
    const { get, task } = await setup();
    const turkish = task('IŞIK ayarı', { status: 'done' }), tagged = task('Plain', { status: 'done', tags: ['Güvenlik'] });
    const issue = task('Issue work', { status: 'done', workItem: { number: 4242 } }), percent = task('100% done', { status: 'done' });
    const ids = async (q: string) => (await get<Page<Task>>(`/tasks?status=done&q=${encodeURIComponent(q)}`)).body.items.map((item) => item.id);
    expect(await ids('ışık')).toEqual([turkish.id]); expect(await ids('işik')).toEqual([turkish.id]); expect(await ids('İŞİK')).toEqual([turkish.id]);
    expect(await ids('güvenlik')).toEqual([tagged.id]);
    expect(await ids('#4242')).toEqual([issue.id]);
    expect(await ids(`AIWS-${tagged.id.replace(/^[a-z]+[_-]/i, '').slice(0, 6).toUpperCase()}`)).toEqual([tagged.id]);
    expect(await ids('0%')).toEqual([percent.id]); expect(await ids('_')).toEqual([]);
  });

});

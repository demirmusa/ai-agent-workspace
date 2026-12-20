import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startControlServer, type RunningControlServer } from '../server.js';
import type { ControlEvent, ControlState, Task, TaskMessage } from '../types.js';
import { everyProvider } from './helpers/every-provider.js';

const roots: string[] = []; const servers: RunningControlServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const TOKEN = 'journal-test-secret', headers = { Authorization: `Bearer ${TOKEN}` };
async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'aiws-journal-api-')); roots.push(root);
  const repository = join(root, 'repository'); mkdirSync(repository);
  const server = await startControlServer({ host: '127.0.0.1', port: 0, dataDir: everyProvider(join(root, 'data')), token: TOKEN }); servers.push(server);
  const project = server.service.createProject({ name: 'Journal', repositoryPath: repository });
  const task = server.service.createTask({ projectId: project.id, title: 'Busy task' });
  const get = async <T>(path: string): Promise<{ status: number; body: T }> => { const response = await fetch(`${server.url}/api${path}`, { headers }); return { status: response.status, body: await response.json() as T }; };
  return { server, project, task, get };
}
const at = (index: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, index)).toISOString();
const event = (id: string, taskId: string | null, extra: Partial<ControlEvent> = {}): ControlEvent => ({ id, runId: null, taskId, type: 'stdout', message: id, createdAt: at(0), ...extra });
const message = (id: string, taskId: string): TaskMessage => ({ id, taskId, runId: null, agentId: null, authorType: 'agent', authorName: 'Agent', text: id, createdAt: at(0) });

/** Reads server-sent events: each message's `id` and parsed data. */
function sse(response: Response) {
  const reader = response.body!.getReader(), decoder = new TextDecoder(); let buffer = '';
  return async function next(): Promise<{ id?: string; data: Record<string, any> }> {
    for (;;) {
      const split = buffer.indexOf('\n\n');
      if (split >= 0) {
        const frame = buffer.slice(0, split); buffer = buffer.slice(split + 2);
        const lines = frame.split('\n'), data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n'), id = lines.find((line) => line.startsWith('id:'))?.slice(3).trim();
        if (data) return { ...(id ? { id } : {}), data: JSON.parse(data) };
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error('The stream ended');
      buffer += decoder.decode(value, { stream: true });
    }
  };
}

describe('journal API', () => {
  it('reads only complete stdout chunks in the agent graph budget and hides deleted tasks', async () => {
    const { server, task } = await setup(), journal = server.service.store.journal;
    for (const id of ['first', 'second', 'last']) journal.appendEvent(event(id, task.id, { runId: 'r' }));
    journal.appendEvent(event('notice', task.id, { runId: 'r', type: 'command' }));
    journal.appendEvent(event('other', task.id, { runId: 'other' }));
    expect(journal.runOutput('r', 10).map((row) => row.message)).toEqual(['second', 'last']);
    expect(journal.runOutput('r', 9)).toEqual([{ message: 'last', createdAt: at(0) }]);
    journal.deleteTasks(new Set([task.id]));
    expect(journal.runOutput('r', 10)).toEqual([]);
  });

  it('finds the exact system note for a completion in the same task and run', async () => {
    const { server, project, task, get } = await setup(), journal = server.service.store.journal;
    const other = server.service.createTask({ projectId: project.id, title: 'Other' });
    journal.appendEvent(event('completed', task.id, { type: 'completed', runId: 'one', message: 'Result' }));
    for (const [id, taskId, runId, text] of [
      ['summary', task.id, 'one', 'Result'], ['later', task.id, 'one', 'Unrelated'], ['different', task.id, 'two', 'Result'], ['other', other.id, 'one', 'Result'],
    ] as const) journal.appendMessage({ ...message(id, taskId), authorType: 'system', runId, text });
    const notes = async (id: string) => (await get<{ items: TaskMessage[] }>(`/tasks/${id}/messages?completionId=completed&limit=1`)).body.items;
    expect((await notes(task.id)).map((item) => item.id)).toEqual(['summary']);
    expect(await notes(other.id)).toEqual([]);
  });

  it('pages a task’s, a run’s and a project’s journal from the database and answers the whole list without paging', async () => {
    const { server, project, task, get } = await setup(), journal = server.service.store.journal;
    const other = server.service.createTask({ projectId: project.id, title: 'Quiet task' });
    const run = { id: 'run_busy', taskId: task.id, provider: 'codex', status: 'completed', startedAt: at(0), finishedAt: at(1), exitCode: 0, executionMode: 'native', terminalMode: 'stream', pendingCommands: [], continuation: 0 };
    server.service.store.state.runs.push(run as never); server.service.store.scheduleSave({ runs: [run.id] });
    for (let index = 0; index < 450; index++) journal.appendEvent(event(`event_${index}`, index % 3 ? task.id : other.id, index % 2 ? { runId: run.id } : {}));
    for (const index of [1, 2]) journal.appendEvent(event(`sync_${index}`, null, { type: 'github.sync', data: { projectId: project.id } }));
    for (let index = 0; index < 5; index++) journal.appendMessage(message(`message_${index}`, task.id));

    // Without paging parameters: the list itself, oldest first.
    const all = (await get<ControlEvent[]>(`/tasks/${task.id}/events`)).body, expected = Array.from({ length: 450 }, (_, index) => index).filter((index) => index % 3).map((index) => `event_${index}`);
    expect(all.map((item) => item.id)).toEqual(expected);
    expect((await get<TaskMessage[]>(`/tasks/${task.id}/messages`)).body.map((item) => item.id)).toEqual(['message_0', 'message_1', 'message_2', 'message_3', 'message_4']);
    expect((await get<ControlEvent[]>(`/runs/${run.id}/events`)).body).toHaveLength(225);

    // Pages: the newest first, each oldest first, until no cursor is left; together exactly the list.
    const pages: ControlEvent[][] = []; let cursor: string | undefined;
    do {
      const { body } = await get<{ items: ControlEvent[]; nextCursor?: string }>(`/tasks/${task.id}/events?limit=120${cursor ? `&cursor=${cursor}` : ''}`);
      pages.push(body.items); cursor = body.nextCursor;
    } while (cursor);
    expect(pages.map((page) => page.length)).toEqual([120, 120, 60]);
    expect(pages.reverse().flat()).toEqual(all);
    const older = (await get<{ items: TaskMessage[] }>(`/tasks/${task.id}/messages?beforeId=message_4&limit=2`)).body;
    expect(older.items.map((item) => item.id)).toEqual(['message_2', 'message_3']);
    // A live client can resume before a held id only inside its own task.
    expect((await get<{ items: ControlEvent[] }>(`/tasks/${task.id}/events?beforeId=event_447`)).body.items).toEqual([]);
    expect((await get<{ items: ControlEvent[] }>(`/tasks/${task.id}/events?beforeId=event_449&limit=2`)).body.items).toEqual(all.slice(-3, -1));
    expect((await get<{ items: TaskMessage[] }>(`/tasks/${task.id}/messages?authorType=agent&limit=1`)).body.items.map((item) => item.id)).toEqual(['message_4']);
    expect((await get<{ items: TaskMessage[] }>(`/tasks/${task.id}/messages?authorType=user&limit=1`)).body.items).toEqual([]);
    expect((await get<{ items: TaskMessage[] }>(`/tasks/${task.id}/messages?runId=other&limit=1`)).body.items).toEqual([]);
    expect((await get<{ items: ControlEvent[] }>(`/tasks/${task.id}/events?type=completed&limit=1`)).body.items).toEqual([]);
    expect((await get(`/tasks/${task.id}/messages?authorType=bad`)).status).toBe(400);
    expect((await get<{ items: unknown[] }>(`/tasks/${task.id}/messages?cursor=999999`)).body.items).toHaveLength(5);
    expect((await get<{ items: ControlEvent[] }>(`/projects/${project.id}/events?type=github.sync,github.error&limit=1`)).body).toEqual({ items: [expect.objectContaining({ id: 'sync_2' })], nextCursor: expect.any(String) });
    for (const query of ['limit=0', 'limit=1001', 'limit=x', 'cursor=abc', 'beforeId=', 'beforeId=any&cursor=2']) expect((await get(`/tasks/${task.id}/events?${query}`)).status).toBe(400);

    // The state carries the newest page of each journal and each task's summary (with ?all=1 every task's), and so does a page of tasks.
    const state = (await get<ControlState & { tasks: Array<Task & { journal?: { messages: number; events: ControlEvent[] } }> }>('/state?all=1')).body;
    expect((await get<{ items: Array<Task & { journal?: { messages: number } }> }>(`/tasks?id=${task.id}`)).body.items[0]!.journal!.messages).toBe(5);
    expect(state.events).toHaveLength(200); expect(state.events!.at(-1)!.id).toBe('sync_2'); expect(state.messages).toHaveLength(5);
    expect(state.tasks.find((item) => item.id === task.id)!.journal).toEqual({ messages: 5, events: expected.slice(-3).map((id) => expect.objectContaining({ id })) });
    expect(state.tasks.find((item) => item.id === other.id)!.journal!.messages).toBe(0);
    expect((await get<ControlState>('/state?journal=0')).body).not.toHaveProperty('events');

    // A deleted task takes its journal with it, in the save that deletes the task.
    server.service.deleteTask(other.id);
    await server.service.store.flush();
    expect(journal.eventsOf({ taskId: other.id })).toEqual([]);
  });

  it('narrows only one connection to mounted terminals and keeps other listeners compatible', async () => {
    const { server } = await setup();
    const url = server.url + '/api/events', controller = new AbortController();
    const connect = async () => sse(await fetch(url, { headers, signal: controller.signal }));
    const update = (subscription: string, terminals: unknown) => fetch(url, { method: 'PUT',
      headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ subscription, terminals }) });
    try {
      const first = await connect(), legacy = await connect();
      const { subscription } = (await first()).data;
      expect((await legacy()).data.subscription).not.toBe(subscription);
      expect((await update('other', [])).status).toBe(404);
      expect((await update(subscription, [false])).status).toBe(400);
      expect((await update(subscription, ['a'])).ok).toBe(true);
      const nextRun = async (next: typeof first) => {
        for (;;) { const { data } = await next(); if (data.type === 'terminal') return data.runId; }
      };
      for (const runId of ['b', 'a']) server.service.emit('terminal', { runId, offset: 0, data: runId });
      expect(await nextRun(first)).toBe('a');
      expect(await nextRun(legacy)).toBe('b');
      expect(await nextRun(legacy)).toBe('a');
    } finally { controller.abort(); }
  });

  it('streams new entries with the journal cursor and gives a reconnecting client exactly the entries it missed', async () => {
    const { server, task } = await setup(), journal = server.service.store.journal;
    for (let index = 0; index < 300; index++) journal.appendEvent(event(`old_${index}`, task.id));
    const connect = async (lastEventId?: string) => {
      const controller = new AbortController();
      const response = await fetch(`${server.url}/api/events`, { headers: { ...headers, ...(lastEventId ? { 'Last-Event-ID': lastEventId } : {}) }, signal: controller.signal });
      return { next: sse(response), close: () => controller.abort() };
    };
    const first = await connect(), initial = await first.next();
    expect(initial.data.state.events).toHaveLength(200); expect(initial.id).toBe(`${journal.cursor().epoch}.${journal.cursor().events}.${journal.cursor().messages}`);

    // A new entry reaches the connected client with the next broadcast, with the cursor it reaches.
    const sent = performance.now();
    journal.appendEvent(event('live_1', task.id)); server.service.updateTask(task.id, { priority: 1 });
    let live; do live = await first.next(); while (!live.data.delta?.events?.length);
    const latency = performance.now() - sent;
    expect(live.data.delta.events.map((item: ControlEvent) => item.id)).toEqual(['live_1']);
    // A backlog task travels outside the live snapshot, including on the first full broadcast.
    const tasks: Array<Task & { journal: { events: ControlEvent[] } }> = live.data.patch?.collections.tasks.upsert ?? live.data.records.tasks.upsert;
    expect(tasks.find((item) => item.id === task.id)!.journal.events.at(-1)!.id).toBe('live_1');
    expect(latency).toBeLessThan(1000);
    const seen = live.id!; first.close();

    // Missed while away: exactly these, as the delta of a state without the journal page.
    journal.appendEvent(event('missed_1', task.id)); journal.appendMessage(message('missed_message', task.id)); journal.appendEvent(event('missed_2', null));
    const second = await connect(seen), resumed = await second.next();
    expect(resumed.data.state).not.toHaveProperty('events');
    expect(resumed.data.delta.events.map((item: ControlEvent) => item.id)).toEqual(['missed_1', 'missed_2']);
    expect(resumed.data.delta.messages.map((item: TaskMessage) => item.id)).toEqual(['missed_message']);
    expect(resumed.id).toBe(`${journal.cursor().epoch}.${journal.cursor().events}.${journal.cursor().messages}`);
    second.close();

    // A cursor this journal did not give, or one of another service process: the newest page, as for a new client.
    for (const cursor of [`${journal.cursor().epoch}.999999.0`, seen.replace(/^[0-9a-f]+\./, `${'0'.repeat(32)}.`)]) {
      const third = await connect(cursor), fresh = await third.next();
      expect(fresh.data.state.events.at(-1).id).toBe('missed_2'); expect(fresh.data).not.toHaveProperty('delta');
      third.close();
    }
  });
});

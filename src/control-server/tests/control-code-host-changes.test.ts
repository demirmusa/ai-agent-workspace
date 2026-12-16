import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlService } from '../service.js';
import { CodeHostRateLimited, type CodeHostChangePoll, type CodeHostChangeQuery, type CodeHostProvider } from '../code-hosts.js';
import { MAX_AUTOMATIC_SYNCS, RECONCILE_MS } from '../service/code-host-changes.js';
import type { Project } from '../types.js';
import { removeTempRoot } from './helpers/temp-root.js';

const roots: string[] = [], services: ControlService[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(services.splice(0).map((service) => service.close()));
  for (const root of roots.splice(0)) await removeTempRoot(root);
});

const START = Date.parse('2026-12-16T09:00:00Z'), SECOND = 1_000, MINUTE = 60 * SECOND;
/**
 * A code host whose change detection the test plays: `poll` answers from `answers` (or nothing changed), `mark` from
 * `mark`. Its work item sync changes nothing and records which project it synchronized.
 */
function fakeHost(options: { scoped?: boolean; mark?: () => Promise<string | null>; slowSync?: () => Promise<void> } = {}) {
  const polls: CodeHostChangeQuery[] = [], synced: string[] = [], answers: Array<(query: CodeHostChangeQuery) => CodeHostChangePoll | Promise<CodeHostChangePoll>> = [];
  const provider: CodeHostProvider = {
    id: 'fakehost', name: 'Fake Host',
    connections: { validate: (input) => ({ ...input, host: 'fakehost', repository: String(input.repository) }), connect: async () => ({ host: 'fakehost', repository: 'acme/app' }) },
    workItems: {
      noun: 'ticket',
      sync: async (project, tasks) => { synced.push(project.connection!.repository); await options.slowSync?.(); return { tasks, labels: [] }; },
      download: async () => ({ repository: '', tasks: [], labels: [], untrusted: 0 }),
      lookup: async (_project, number) => ({ number, title: '', body: '', url: '', state: 'open' }),
    },
    changes: options.scoped === false ? (options.mark ? { mark: options.mark } : {}) : {
      scope: (project) => project.connection!.repository.split('/')[0]!,
      poll: async (query) => { polls.push(structuredClone(query)); return answers.shift()?.(query) ?? { changes: [], cursor: `cursor-${polls.length}` }; },
    },
  };
  return { provider, polls, synced, answers };
}
function setup(host: ReturnType<typeof fakeHost>, dataDir?: string) {
  const root = mkdtempSync(join(tmpdir(), 'aiws-code-host-changes-')); roots.push(root);
  const service = new ControlService({ dataDir: dataDir ?? join(root, 'data') }); services.push(service);
  clearInterval((service as any).timer);
  service.pluginEnabled = () => true;
  service.codeHosts.register('test.fakehost', host.provider);
  service.updateSettings({ systemEnabled: false, autoSyncSeconds: 30 });
  const sync = (service as any).codeHostSync, feed = sync.changes;
  const settle = async () => { for (let idle = 0; idle < 3;) { await new Promise((resolve) => setImmediate(resolve)); idle = sync.syncingProjects.size === 0 && feed.automatic === 0 && ![...feed.scopes.values()].some((entry: any) => entry.polling) && feed.probing.size === 0 ? idle + 1 : 0; } };
  const at = async (time: number) => { vi.setSystemTime(START + time); sync.tick(Date.now()); await settle(); };
  const connect = (repository: string): Project => {
    const folder = join(root, repository.replace('/', '-')); mkdirSync(folder, { recursive: true });
    return service.createProject({ useWorktree: false, name: repository, repositoryPath: folder, connection: { host: 'fakehost', repository } });
  };
  return { service, root, sync, feed, at, settle, connect };
}
const count = (list: string[], value: string) => list.filter((entry) => entry === value).length;

describe('code host change detection', () => {
  it('polls once per scope, synchronizes only the projects of changed repositories and ignores the rest', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(START);
    const host = fakeHost(), { at, connect } = setup(host);
    for (const repository of ['acme/one', 'acme/two', 'octo/three']) connect(repository);
    await at(0);
    // Projects that never synchronized do so at once; the first poll of each scope has no cursor, so its projects synchronize once more.
    expect(host.polls.map((query) => [query.scope, query.cursor, query.projects.map((project) => project.connection!.repository)])).toEqual([['acme', null, ['acme/one', 'acme/two']], ['octo', null, ['octo/three']]]);
    await at(5 * SECOND);
    expect(host.synced.sort()).toEqual(['acme/one', 'acme/one', 'acme/two', 'acme/two', 'octo/three', 'octo/three']);
    host.synced.length = 0;
    for (let time = 10 * SECOND; time < 30 * SECOND; time += 5 * SECOND) await at(time);
    expect(host.polls).toHaveLength(2);
    host.answers.push(() => ({ changes: [{ kind: 'workItem', repository: 'acme/two', workItem: 4 }, { kind: 'workItem', repository: 'acme/not-registered' }], cursor: 'acme-2' }));
    await at(30 * SECOND);
    expect(host.polls.slice(2).map((query) => [query.scope, query.cursor])).toEqual([['acme', 'cursor-1'], ['octo', 'cursor-2']]);
    await at(35 * SECOND);
    expect(host.synced).toEqual(['acme/two']);
  });

  it('hands changes that webhooks report to the same projects', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(START);
    const host = fakeHost(), { feed, at, connect } = setup(host);
    const one = connect('acme/one'); connect('acme/two');
    for (let time = 0; time <= 10 * SECOND; time += 5 * SECOND) await at(time);
    host.synced.length = 0;
    expect(feed.received(host.provider, [{ kind: 'comment', repository: 'acme/one', workItem: 1 }, { kind: 'workItem', repository: 'elsewhere/x' }])).toEqual([one.id]);
    await at(15 * SECOND);
    expect(host.synced).toEqual(['acme/one']);
  });

  it('keeps found changes and cursors across a restart', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(START);
    let release: () => void = () => {};
    const host = fakeHost(), first = setup(host);
    const one = first.connect('acme/one');
    for (let time = 0; time <= 10 * SECOND; time += 5 * SECOND) await first.at(time);
    // The poll reports a change, but the service stops before the project's sync finishes.
    host.answers.push(() => ({ changes: [{ kind: 'workItem', repository: 'acme/one' }], cursor: 'after-change' }));
    host.provider.workItems!.sync = async (_project, tasks) => { await new Promise<void>((resolve) => { release = resolve; }); return { tasks, labels: [] }; };
    vi.setSystemTime(START + 30 * SECOND); first.sync.tick(Date.now());
    await vi.waitFor(() => expect(first.service.codeHostPolling().pending).toBe(1));
    vi.setSystemTime(START + 35 * SECOND); first.sync.tick(Date.now());
    await vi.waitFor(() => expect(first.sync.syncing(one.id)).toBe(true));
    const dataDir = join(first.root, 'data');
    const closing = first.service.close(); release(); await closing; services.splice(services.indexOf(first.service), 1);

    const restarted = fakeHost(), second = setup(restarted, dataDir);
    await second.at(40 * SECOND);
    expect(restarted.polls[0]!.cursor).toBe('after-change');
    expect(restarted.synced).toEqual(['acme/one']);
    for (let time = 45 * SECOND; time <= 2 * MINUTE; time += 5 * SECOND) await second.at(time);
    expect(restarted.synced).toEqual(['acme/one']);
    expect(second.service.codeHostPolling()).toMatchObject({ pending: 0, scopes: [{ host: 'fakehost', scope: 'acme', projects: 1 }] });
  });

  it('pushes local edits within an interval and reconciles each project once per period at its own moment', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(START);
    const host = fakeHost(), { service, at, connect } = setup(host);
    const projects = Array.from({ length: 12 }, (_, index) => connect(`acme/repo-${index}`));
    for (let time = 0; time <= MINUTE; time += 5 * SECOND) await at(time);
    host.synced.length = 0;
    // acme/repo-0 reconciles at 83 s of each period; this window holds no reconcile moment.
    for (let time = 65 * SECOND; time <= 90 * SECOND; time += 5 * SECOND) await at(time);
    host.synced.length = 0;
    vi.setSystemTime(START + 92 * SECOND); service.createTask({ projectId: projects[3]!.id, title: 'Local edit' });
    for (let time = 95 * SECOND; time <= 125 * SECOND; time += 5 * SECOND) await at(time);
    expect(host.synced).toEqual(['acme/repo-3']);
    host.synced.length = 0;
    const moments: number[] = [];
    for (let time = 130 * SECOND; time <= 130 * SECOND + 2 * RECONCILE_MS; time += 5 * SECOND) { const before = host.synced.length; await at(time); if (host.synced.length > before) moments.push(time); }
    // Two periods: every project twice, spread over the period rather than all at once.
    for (let index = 0; index < 12; index++) expect(count(host.synced, `acme/repo-${index}`), `repo-${index}`).toBe(2);
    expect(new Set(moments.map((time) => Math.floor(time / MINUTE))).size).toBeGreaterThanOrEqual(8);
  });

  it(`runs at most ${MAX_AUTOMATIC_SYNCS} automatic syncs at once`, async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(START);
    let running = 0, most = 0;
    const host = fakeHost({ slowSync: async () => { running++; most = Math.max(most, running); await new Promise((resolve) => setTimeout(resolve, 20)); running--; } }), { at, connect } = setup(host);
    for (let index = 0; index < 10; index++) connect(`acme/repo-${index}`);
    for (let time = 0; time <= 30 * SECOND; time += 5 * SECOND) await at(time);
    expect(most).toBe(MAX_AUTOMATIC_SYNCS);
    expect(host.synced.length).toBeGreaterThanOrEqual(10);
  });

  it('waits as long as the host asks, backs off after failures and slows down on a low budget', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(START);
    const host = fakeHost(), { service, at, connect } = setup(host);
    connect('acme/one');
    await at(0);
    host.answers.push(() => { throw new CodeHostRateLimited('Fake Host asks to wait.', START + 10 * MINUTE); });
    await at(30 * SECOND);
    expect(service.codeHostPolling().scopes[0]).toMatchObject({ waitingUntil: new Date(START + 10 * MINUTE).toISOString(), error: 'Fake Host asks to wait.' });
    const polls = host.polls.length, synced = host.synced.length;
    for (let time = 35 * SECOND; time < 10 * MINUTE; time += 5 * SECOND) await at(time);
    expect([host.polls.length, host.synced.length]).toEqual([polls, synced]);
    await at(10 * MINUTE);
    expect(host.polls.length).toBe(polls + 1);
    expect(service.snapshot().events.filter((event) => event.type === 'fakehost.poll.error')).toHaveLength(1);

    // Ordinary failures: 1, 2, 4 intervals apart.
    for (let index = 0; index < 3; index++) host.answers.push(() => { throw new Error('offline'); });
    const failing: number[] = [];
    for (let time = 10 * MINUTE + 5 * SECOND; time <= 18 * MINUTE; time += 5 * SECOND) { const before = host.polls.length; await at(time); if (host.polls.length > before) failing.push(time - 10 * MINUTE); }
    expect(failing.slice(0, 4)).toEqual([30 * SECOND, 90 * SECOND, 210 * SECOND, 450 * SECOND]);

    // A budget below 10 %: polls four times less often until it resets.
    host.answers.push(() => ({ changes: [], cursor: 'low', budget: [{ resource: 'graphql', limit: 5000, remaining: 300, resetAt: new Date(START + 60 * MINUTE).toISOString() }] }));
    const low: number[] = [], from = 20 * MINUTE;
    for (let time = from; time <= from + 5 * MINUTE; time += 5 * SECOND) { const before = host.polls.length; await at(time); if (host.polls.length > before) low.push(time - from); }
    expect(low.slice(0, 3)).toEqual([0, 2 * MINUTE, 2 * MINUTE + 30 * SECOND]);
    expect(service.codeHostPolling().scopes[0]!.budget).toBeUndefined();
  });

  it('probes projects of hosts without scope polling one by one and syncs only when something changed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(START);
    let mark: string | null = 'board-1', fail = false;
    const probe = vi.fn(async () => { if (fail) throw new Error('offline'); return mark; });
    const host = fakeHost({ scoped: false, mark: probe }), { service, at, connect } = setup(host);
    const project = connect('acme/one');
    let time = 0;
    const interval = async () => { time += 30 * SECOND; await at(time); };
    await at(0); expect(host.synced).toHaveLength(1);
    await interval(); expect(host.synced).toHaveLength(1);
    mark = 'board-2';
    await interval(); expect(host.synced).toHaveLength(2);
    await interval(); expect(host.synced).toHaveLength(2);
    service.createTask({ projectId: project.id, title: 'Local edit' });
    await interval(); expect(host.synced).toHaveLength(3);
    await interval(); expect(host.synced).toHaveLength(3);
    // A probe that fails cannot prove nothing changed.
    fail = true;
    await interval(); expect(host.synced).toHaveLength(4);
    expect(probe).toHaveBeenCalledTimes(7);
    expect(service.codeHostPolling()).toMatchObject({ probed: 1, scopes: [] });
  });
});

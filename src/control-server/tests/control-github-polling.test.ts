import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlService } from '../service.js';
import { CHANGE_FEED } from '../db/codecs/code-host.js';
import { ControlGitHub, githubCodeHost } from '../../plugins/github/index.js';
import { FakeGitHubApi, type FakeBoard, type FakeIssue } from './helpers/fake-github-api.js';
import { removeTempRoot } from './helpers/temp-root.js';

const TOKEN = 'ghp_polling0123456789abcdefTOKEN';
const roots: string[] = [], services: ControlService[] = [], fakes: FakeGitHubApi[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(services.splice(0).map((service) => service.close()));
  for (const fake of fakes.splice(0)) await fake.close();
  for (const root of roots.splice(0)) await removeTempRoot(root);
});

const START = Date.parse('2026-12-16T09:00:00Z');
/** A service whose GitHub host talks to the loopback fake; its own timer is stopped, so the test drives every sync tick. */
async function setup(options: { dataDir?: string; fake?: FakeGitHubApi } = {}) {
  const fake = options.fake ?? await new FakeGitHubApi().start(); if (!options.fake) fakes.push(fake);
  const root = mkdtempSync(join(tmpdir(), 'aiws-github-polling-')); roots.push(root);
  const service = new ControlService({ dataDir: options.dataDir ?? join(root, 'data') }); services.push(service);
  clearInterval((service as any).timer);
  service.pluginEnabled = () => true;
  (service.codeHosts as any).entries.delete('github');
  service.codeHosts.register('aiws.github', githubCodeHost(new ControlGitHub(TOKEN, fake.request)));
  service.updateSettings({ systemEnabled: false, autoSyncSeconds: 30 });
  const sync = (service as any).codeHostSync;
  /** Waits until no request is in flight and no poll or sync runs. */
  const settle = async () => { for (let idle = 0; idle < 3;) { await new Promise((resolve) => setImmediate(resolve)); idle = fake.inFlight === 0 && sync.syncingProjects.size === 0 && sync.changes.automatic === 0 && ![...sync.changes.scopes.values()].some((entry: any) => entry.polling) ? idle + 1 : 0; } };
  /** Moves the clock to `at` (ms after START), runs the sync tick and waits for what it started. */
  const at = async (time: number) => { vi.setSystemTime(START + time); sync.tick(Date.now()); await settle(); };
  const connect = (repository: string, board: FakeBoard) => {
    const folder = join(root, repository.replace('/', '-')); mkdirSync(folder, { recursive: true });
    return service.createProject({ useWorktree: false, name: repository, repositoryPath: folder, connection: { host: 'github', repository, owner: board.owner, ownerType: board.ownerType, number: board.number } });
  };
  return { fake, service, root, sync, settle, at, connect };
}
const tasksOf = (service: ControlService, projectId: string) => service.snapshot().tasks.filter((task) => task.projectId === projectId);
const SECOND = 1_000, MINUTE = 60 * SECOND;

describe('GitHub organization polling', () => {
  it('keeps 100 connected repositories well under the rate limit', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(START);
    const { fake, service, at, connect } = await setup();
    // Measures what polling asks for, so the fake never runs out.
    fake.remaining = { core: 1e9, graphql: 1e9, search: 1e9 };
    for (let index = 1; index <= 100; index++) {
      const board = fake.board('acme', index), repository = `acme/repo-${index}`;
      for (let issue = 0; issue < 3; issue++) fake.openIssue(repository, `Issue ${issue}`, { board, status: 'Backlog' });
      connect(repository, board);
    }
    // The first quarter hour imports every board, then one reconcile per project spreads over the period.
    for (let time = 0; time <= 15 * MINUTE; time += 5 * SECOND) await at(time);
    expect(service.snapshot().tasks).toHaveLength(300);
    const from = fake.requests.length;
    for (let time = 15 * MINUTE + 5 * SECOND; time <= 75 * MINUTE; time += 5 * SECOND) await at(time);
    const hour = fake.count(from);
    console.log(`100 repositories, 30 s interval, one hour of steady state: ${JSON.stringify(hour)}`);
    // One organization poll per interval (120 an hour) and one full sync per project every 15 minutes; milestones cost nothing when unchanged.
    expect(hour.graphql).toBeLessThan(1_250);
    expect(hour.core).toBeLessThan(1_250);
    expect(hour.search).toBe(0);
    expect(hour.notModified).toBeGreaterThan(300);
    const polls = fake.requests.slice(from).filter((request) => request.path === 'graphql' && String(request.body.query).includes('search('));
    expect(polls).toHaveLength(120);
    expect(service.snapshot().tasks).toHaveLength(300);
  }, 120_000);

  it('picks up new issues, comments and board moves within one interval', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(START);
    const { fake, service, at, connect } = await setup();
    const boards = [1, 2, 3].map((number) => fake.board('acme', number));
    const existing = fake.openIssue('acme/one', 'Existing', { board: boards[0], status: 'Backlog' });
    const projects = ['acme/one', 'acme/two', 'acme/three'].map((repository, index) => connect(repository, boards[index]!));
    let time = 0;
    for (; time <= 2 * MINUTE; time += 5 * SECOND) await at(time);
    const [one, two] = projects;
    expect(tasksOf(service, one!.id).map((task) => task.title)).toEqual(['Existing']);
    const before = fake.requests.length;

    // A new issue in another repository: found by the organization search, imported by that project's sync only.
    time += 1 * SECOND; vi.setSystemTime(START + time);
    fake.openIssue('acme/two', 'Opened on a phone', { body: 'Details' });
    const opened = time;
    while (!tasksOf(service, two!.id).length) { time += 5 * SECOND; expect(time - opened).toBeLessThanOrEqual(30 * SECOND); await at(time); }
    expect(tasksOf(service, two!.id)[0]).toMatchObject({ title: 'Opened on a phone', status: 'backlog' });
    const synced = fake.requests.slice(before).filter((request) => request.path.startsWith('repos/') && request.path.includes('/issues?')).map((request) => request.path.split('/issues')[0]);
    expect([...new Set(synced)]).toEqual(['repos/acme/two']);

    // A board move: the board's update time changes, its project synchronizes and takes the new status.
    time += 1 * SECOND; vi.setSystemTime(START + time);
    fake.move(boards[0]!, existing, 'Ready');
    const moved = time;
    while (tasksOf(service, one!.id)[0]!.status !== 'ready') { time += 5 * SECOND; expect(time - moved).toBeLessThanOrEqual(30 * SECOND); await at(time); }

    // A comment that addresses the agent: the issue's update time changes, the comment becomes a request.
    time += 1 * SECOND; vi.setSystemTime(START + time);
    fake.comment(existing, '/ai add a dark mode toggle');
    const commented = time;
    while (!service.snapshot().events.some((event) => event.type === 'github.request')) { time += 5 * SECOND; expect(time - commented).toBeLessThanOrEqual(30 * SECOND); await at(time); }
    expect(tasksOf(service, one!.id)[0]!.remoteInstructions?.[0]).toContain('add a dark mode toggle');
  }, 60_000);

  it('ignores repositories this controller has not registered and finds late search results in the overlap', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(START);
    const { fake, service, at, connect } = await setup();
    const board = fake.board('acme', 1), project = connect('acme/app', board);
    let time = 0;
    for (; time <= MINUTE; time += 5 * SECOND) await at(time);
    const before = fake.requests.length;
    fake.openIssue('acme/elsewhere', 'Not ours');
    for (; time <= 2 * MINUTE; time += 5 * SECOND) await at(time);
    expect(fake.requests.slice(before).filter((request) => request.path.startsWith('repos/'))).toEqual([]);

    // GitHub's search lists the issue 45 seconds late; the next polls repeat the last two minutes and find it then.
    fake.searchLagMs = 45 * SECOND;
    vi.setSystemTime(START + time); fake.openIssue('acme/app', 'Indexed late');
    const opened = time;
    while (!tasksOf(service, project.id).length) { time += 5 * SECOND; expect(time - opened).toBeLessThanOrEqual(80 * SECOND); await at(time); }
    // Reported once: the import's own writes (marker in the issue body, card added to the board) update the issue and
    // the board once more; after that, polls that still see the issue in their overlap leave the project alone.
    for (const end = time + 90 * SECOND; time < end;) { time += 5 * SECOND; await at(time); }
    const after = fake.requests.length;
    for (const end = time + 2 * MINUTE; time < end;) { time += 5 * SECOND; await at(time); }
    const polls = fake.requests.slice(after).filter((request) => request.path === 'graphql');
    expect(polls.length).toBeGreaterThanOrEqual(4);
    expect(polls.some((request) => String(request.body.variables.q).startsWith('repo:acme/app ') && Date.parse(/updated:>=(\S+)/.exec(request.body.variables.q)![1]!) <= Date.parse(tasksOf(service, project.id)[0]!.workItem!.updatedAt!))).toBe(true);
    expect(fake.requests.slice(after).filter((request) => request.path.startsWith('repos/'))).toEqual([]);
  }, 60_000);

  it('reads a board many projects share only to find whose cards moved', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(START);
    const { fake, service, at, connect } = await setup();
    const board = fake.board('acme', 9);
    const issues: FakeIssue[] = [];
    const projects = ['acme/a', 'acme/b', 'acme/c'].map((repository) => { issues.push(fake.openIssue(repository, `Card of ${repository}`, { board, status: 'Backlog' })); return connect(repository, board); });
    let time = 0;
    for (; time <= MINUTE; time += 5 * SECOND) await at(time);
    const before = fake.requests.length;
    time += SECOND; vi.setSystemTime(START + time); fake.move(board, issues[1]!, 'Ready');
    for (const end = time + 30 * SECOND; time < end;) { time += 5 * SECOND; await at(time); }
    expect(tasksOf(service, projects[1]!.id)[0]!.status).toBe('ready');
    const fullSyncs = fake.requests.slice(before).filter((request) => request.path.startsWith('repos/') && request.path.endsWith('/milestones?state=all&per_page=100&page=1')).map((request) => request.path.split('/')[2]);
    expect(fullSyncs).toEqual(['b']);
  }, 60_000);

  it('continues from the stored cursor after a restart without importing anything twice', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(START);
    const first = await setup();
    const board = first.fake.board('acme', 1), project = first.connect('acme/app', board);
    let time = 0;
    for (; time <= MINUTE; time += 5 * SECOND) await first.at(time);
    const dataDir = join(first.root, 'data');
    await first.service.close(); services.splice(services.indexOf(first.service), 1);
    // Opened while the service was down.
    time += 10 * SECOND; vi.setSystemTime(START + time);
    first.fake.openIssue('acme/app', 'While down');
    time += 2 * MINUTE;
    const second = await setup({ dataDir, fake: first.fake });
    const before = first.fake.requests.length;
    for (const end = time + 30 * SECOND; time <= end; time += 5 * SECOND) await second.at(time);
    expect(tasksOf(second.service, project.id).map((task) => task.title)).toEqual(['While down']);
    // One sync of the changed project, not a sync of everything; and the stored cursor holds no secret.
    expect(first.fake.requests.slice(before).filter((request) => request.path.endsWith('/milestones?state=all&per_page=100&page=1'))).toHaveLength(1);
    for (const end = time + 2 * MINUTE; time <= end; time += 5 * SECOND) await second.at(time);
    expect(tasksOf(second.service, project.id)).toHaveLength(1);
    const stored = second.service.store.read((tables) => tables.changeFeed.get(CHANGE_FEED))!;
    expect(stored.scopes['github\nacme']).toBeTruthy();
    expect(JSON.stringify(stored)).not.toContain(TOKEN);
    expect(readFileSync(join(dataDir, 'control.db')).includes(TOKEN)).toBe(false);
  }, 60_000);

  it('waits as long as GitHub asks and shows the remaining budget', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(START);
    const { fake, service, at, connect } = await setup();
    connect('acme/app', fake.board('acme', 1));
    let time = 0;
    for (; time <= MINUTE; time += 5 * SECOND) await at(time);
    const status = service.codeHostPolling();
    expect(status.scopes).toEqual([expect.objectContaining({ host: 'github', scope: 'acme', projects: 1, budget: expect.arrayContaining([expect.objectContaining({ resource: 'graphql', limit: 5000 }), expect.objectContaining({ resource: 'core', limit: 5000 })]) })]);
    // A secondary rate limit: GitHub asks to wait 5 minutes; nothing is sent to GitHub until then.
    fake.retryAfterOnce = 300;
    for (; !service.codeHostPolling().scopes[0]!.waitingUntil; time += 5 * SECOND) await at(time);
    const limited = time, before = fake.requests.length;
    expect(service.snapshot().events.filter((event) => event.type === 'github.poll.error').map((event) => event.message)).toEqual([expect.stringContaining('rate limit')]);
    for (; time < limited + 4 * MINUTE; time += 5 * SECOND) await at(time);
    expect(fake.requests.length).toBe(before);
    for (; time <= limited + 6 * MINUTE; time += 5 * SECOND) await at(time);
    expect(fake.requests.length).toBeGreaterThan(before);
    expect(service.codeHostPolling().scopes[0]!.waitingUntil).toBeUndefined();
  }, 60_000);
});

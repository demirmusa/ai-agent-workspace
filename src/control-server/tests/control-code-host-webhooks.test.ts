import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlService } from '../service.js';
import type { CodeHostChangeQuery, CodeHostProvider, CodeHostWebhookRequest } from '../code-hosts.js';
import { WEBHOOK_FALLBACK_POLL_MS } from '../service/code-host-changes.js';
import { MAX_REMEMBERED_DELIVERIES } from '../service/code-host-webhooks.js';
import type { RunningControlServer } from '../server.js';
import type { Project } from '../types.js';
import { MASTER, call, oidcOptions, signInTestKit } from './helpers/sign-in.js';
import { removeTempRoot } from './helpers/temp-root.js';

const { provider: oidcProvider, boot } = signInTestKit();
const roots: string[] = [], services: ControlService[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(services.splice(0).map((service) => service.close()));
  for (const root of roots.splice(0)) await removeTempRoot(root);
});

/**
 * A code host with webhooks: a delivery is genuine when its `x-test-signature` header is `good`; its JSON body names
 * the delivery id and the changed repository. Work item syncs record which repository synchronized.
 */
function webhookHost(options: { error?: string; verify?: (request: CodeHostWebhookRequest) => boolean } = {}) {
  const synced: string[] = [], polls: CodeHostChangeQuery[] = [], parsed: string[] = [];
  const provider: CodeHostProvider = {
    id: 'fakehost', name: 'Fake Host',
    connections: { validate: (input) => ({ ...input, host: 'fakehost', repository: String(input.repository) }), connect: async () => ({ host: 'fakehost', repository: 'acme/app' }) },
    workItems: {
      noun: 'ticket',
      sync: async (project, tasks) => { synced.push(project.connection!.repository); return { tasks, labels: [] }; },
      download: async () => ({ repository: '', tasks: [], labels: [], untrusted: 0 }),
      lookup: async (_project, number) => ({ number, title: '', body: '', url: '', state: 'open' }),
    },
    changes: { scope: (project) => project.connection!.repository.split('/')[0]!, poll: async (query) => { polls.push(query); return { changes: [], cursor: `cursor-${polls.length}` }; } },
    webhooks: {
      ...(options.error ? { error: options.error } : {}),
      verify: options.verify ?? ((request) => request.headers['x-test-signature'] === 'good'),
      parse: (request) => {
        parsed.push(request.body.toString('utf8'));
        const body = JSON.parse(request.body.toString('utf8')) as { id: unknown; repository?: string };
        return { id: body.id as string, changes: body.repository ? [{ kind: 'workItem', repository: body.repository }] : [] };
      },
    },
  };
  return { provider, synced, polls, parsed };
}
type Host = ReturnType<typeof webhookHost>;
const SECOND = 1_000, MINUTE = 60 * SECOND, START = Date.parse('2026-12-16T09:00:00Z');

function register(service: ControlService, host: Host): void {
  const enabled = service.pluginEnabled;
  service.pluginEnabled = (id) => id === 'test.fakehost' || (enabled?.(id) ?? false);
  service.codeHosts.register('test.fakehost', host.provider);
}
function connect(service: ControlService, root: string, repository: string): Project {
  const folder = join(root, repository.replace('/', '-')); mkdirSync(folder, { recursive: true });
  return service.createProject({ useWorktree: false, name: repository, repositoryPath: folder, connection: { host: 'fakehost', repository } });
}
async function deliver(server: RunningControlServer, body: unknown, headers: Record<string, string> = { 'x-test-signature': 'good' }, host = 'fakehost') {
  const response = await fetch(`${server.url}/api/code-hosts/${host}/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { status: response.status, text: await response.text() };
}
async function waitFor(done: () => boolean, timeout = 10_000): Promise<number> {
  const started = Date.now();
  while (!done()) { if (Date.now() - started > timeout) throw new Error('Timed out'); await new Promise((resolve) => setTimeout(resolve, 20)); }
  return Date.now() - started;
}

describe('code host webhooks', () => {
  it('takes deliveries without a session, token or CSRF header in multi-user mode, on this route only', async () => {
    const { server } = await boot(oidcOptions(await oidcProvider()), MASTER);
    const host = webhookHost(), root = mkdtempSync(join(tmpdir(), 'aiws-webhooks-')); roots.push(root);
    register(server.service, host);
    server.service.updateSettings({ autoSyncSeconds: 30, changeDetection: 'webhook', systemEnabled: false });
    connect(server.service, root, 'acme/app');
    await waitFor(() => host.synced.length >= 2 && !server.service.codeHostPolling().pending);
    host.synced.length = 0;

    const delivered = await deliver(server, { id: 'delivery-1', repository: 'acme/app' });
    expect(delivered.status).toBe(202);
    expect(JSON.parse(delivered.text)).toEqual({ ok: true, duplicate: false, projects: 1 });
    // The tick that follows (every second) synchronizes the project.
    expect(await waitFor(() => host.synced.length === 1)).toBeLessThan(3 * SECOND);
    expect(host.synced).toEqual(['acme/app']);
    // Everything else still needs a session or a token.
    expect((await call(server, { bearer: 'wrong' }, '/state')).status).toBe(401);
    expect((await fetch(`${server.url}/api/code-hosts/fakehost/authorize`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(401);
    expect((await fetch(`${server.url}/api/code-hosts/polling`)).status).toBe(401);
    const status = await call(server, 'token', '/code-hosts/polling');
    expect(status.body).toMatchObject({ changeDetection: 'webhook', webhooks: [{ host: 'fakehost', path: '/api/code-hosts/fakehost/webhook', active: true, accepted: 1, duplicates: 0, refused: 0 }] });
    // The sign-in public URL completes the address to give the code host.
    expect(status.body.webhooks[0].url).toBeUndefined();
  });

  it('refuses unverified deliveries alike, before reading them, and drops repeated ones', async () => {
    const { server } = await boot(null, MASTER);
    const host = webhookHost(), root = mkdtempSync(join(tmpdir(), 'aiws-webhooks-')); roots.push(root);
    register(server.service, host);
    server.service.updateSettings({ autoSyncSeconds: 30, changeDetection: 'both', systemEnabled: false });
    connect(server.service, root, 'acme/app');
    await waitFor(() => host.synced.length >= 2 && !server.service.codeHostPolling().pending);
    host.synced.length = 0;

    const missing = await deliver(server, { id: 'd1', repository: 'acme/app' }, {}), wrong = await deliver(server, { id: 'd1', repository: 'acme/app' }, { 'x-test-signature': 'bad' });
    expect([missing.status, wrong.status]).toEqual([401, 401]);
    // The answer never says why.
    expect(missing.text).toBe(wrong.text);
    expect(JSON.parse(missing.text)).toEqual({ error: 'Unauthorized.' });
    expect(host.parsed).toEqual([]);

    expect((await deliver(server, 'not json')).status).toBe(400);
    expect((await deliver(server, { id: '../../etc', repository: 'acme/app' })).status).toBe(400);
    expect((await deliver(server, { id: 'd2', repository: 'acme/app' })).status).toBe(202);
    const replayed = await deliver(server, { id: 'd2', repository: 'acme/app' });
    expect(replayed.status).toBe(202);
    expect(JSON.parse(replayed.text)).toEqual({ ok: true, duplicate: true, projects: 0 });
    // A repository no project of this service connects changes nothing.
    expect(JSON.parse((await deliver(server, { id: 'd3', repository: 'acme/elsewhere' })).text)).toEqual({ ok: true, duplicate: false, projects: 0 });
    await waitFor(() => host.synced.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(host.synced).toEqual(['acme/app']);

    // A body over the limit is refused before it is verified.
    expect((await deliver(server, JSON.stringify({ id: 'big', padding: 'x'.repeat(1024 * 1024) }))).status).toBe(413);
    // A throwing verify refuses the delivery like a wrong signature.
    host.provider.webhooks!.verify = () => { throw new Error('boom'); };
    expect((await deliver(server, { id: 'd4', repository: 'acme/app' })).status).toBe(401);
    expect((await call(server, 'token', '/code-hosts/polling')).body.webhooks[0]).toMatchObject({ accepted: 2, duplicates: 1, refused: 3 });
  });

  it('answers like a missing route while webhooks are off, the plugin is off or the host cannot verify', async () => {
    const { server } = await boot(null, MASTER);
    const host = webhookHost();
    register(server.service, host);
    const unknownRoute = await fetch(`${server.url}/api/nothing-here`, { method: 'POST', headers: { authorization: `Bearer ${MASTER}` } });
    const notFound = { status: 404, text: await unknownRoute.text() };
    server.service.updateSettings({ autoSyncSeconds: 30, changeDetection: 'polling' });
    expect(await deliver(server, { id: 'a' })).toEqual(notFound);
    server.service.updateSettings({ autoSyncSeconds: 0, changeDetection: 'webhook' });
    expect(await deliver(server, { id: 'a' })).toEqual(notFound);
    server.service.updateSettings({ autoSyncSeconds: 30 });
    expect(await deliver(server, { id: 'a' }, { 'x-test-signature': 'good' }, 'nohost')).toEqual(notFound);
    server.service.pluginEnabled = () => false;
    expect(await deliver(server, { id: 'a' })).toEqual(notFound);
    expect(host.parsed).toEqual([]);
    expect(() => server.service.updateSettings({ changeDetection: 'sometimes' })).toThrow(/changeDetection must be polling, webhook, both/);
  });

  it('refuses every delivery while the host reports a configuration problem, and shows it', async () => {
    const { server } = await boot(null, MASTER);
    const host = webhookHost({ error: 'The secret is too short.', verify: () => true });
    register(server.service, host);
    server.service.updateSettings({ autoSyncSeconds: 30, changeDetection: 'webhook' });
    expect((await deliver(server, { id: 'a' })).status).toBe(404);
    expect((await call(server, 'token', '/code-hosts/polling')).body.webhooks).toEqual([expect.objectContaining({ host: 'fakehost', active: false, error: 'The secret is too short.' })]);
  });

  it('remembers a bounded number of delivery ids', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiws-webhooks-')); roots.push(root);
    const service = new ControlService({ dataDir: join(root, 'data') }); services.push(service);
    clearInterval((service as any).timer);
    const host = webhookHost(); register(service, host);
    service.updateSettings({ autoSyncSeconds: 30, changeDetection: 'webhook', systemEnabled: false });
    const request = (id: string): CodeHostWebhookRequest => ({ headers: { 'x-test-signature': 'good' }, body: Buffer.from(JSON.stringify({ id, repository: 'acme/none' })) });
    for (let index = 0; index <= MAX_REMEMBERED_DELIVERIES; index++) await service.receiveCodeHostWebhook(host.provider, request(`id-${index}`));
    expect((service as any).codeHostSync.webhooks.seen.size).toBe(MAX_REMEMBERED_DELIVERIES);
    expect(await service.receiveCodeHostWebhook(host.provider, request(`id-${MAX_REMEMBERED_DELIVERIES}`))).toEqual({ duplicate: true, projects: 0 });
    // The oldest id was forgotten.
    expect(await service.receiveCodeHostWebhook(host.provider, request('id-0'))).toEqual({ duplicate: false, projects: 0 });
  });

  it('polls only as a fallback in webhook mode, and at full speed in the other modes or for hosts without webhooks', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(START);
    const root = mkdtempSync(join(tmpdir(), 'aiws-webhooks-')); roots.push(root);
    const service = new ControlService({ dataDir: join(root, 'data') }); services.push(service);
    clearInterval((service as any).timer);
    const host = webhookHost(); register(service, host);
    service.updateSettings({ autoSyncSeconds: 30, changeDetection: 'webhook', systemEnabled: false });
    connect(service, root, 'acme/app');
    const sync = (service as any).codeHostSync;
    const settle = async () => { for (let idle = 0; idle < 3;) { await new Promise((resolve) => setImmediate(resolve)); idle = sync.syncingProjects.size === 0 && sync.changes.automatic === 0 && ![...sync.changes.scopes.values()].some((entry: any) => entry.polling) ? idle + 1 : 0; } };
    const run = async (from: number, to: number) => { for (let time = from; time <= to; time += 5 * SECOND) { vi.setSystemTime(START + time); sync.tick(Date.now()); await settle(); } };
    await run(0, 10 * MINUTE);
    // One poll at the start, then one every WEBHOOK_FALLBACK_POLL_MS.
    expect(host.polls.length).toBe(1 + Math.floor(10 * MINUTE / WEBHOOK_FALLBACK_POLL_MS));
    service.updateSettings({ changeDetection: 'both' });
    const before = host.polls.length;
    await run(10 * MINUTE + 5 * SECOND, 15 * MINUTE);
    expect(host.polls.length - before).toBeGreaterThanOrEqual(9);
    // In webhook mode a host without webhooks keeps polling every interval.
    service.updateSettings({ changeDetection: 'webhook' });
    delete host.provider.webhooks;
    const after = host.polls.length;
    await run(15 * MINUTE + 5 * SECOND, 20 * MINUTE);
    expect(host.polls.length - after).toBeGreaterThanOrEqual(9);
  });
});

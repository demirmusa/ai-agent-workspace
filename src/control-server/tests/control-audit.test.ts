import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startControlServer, type RunningControlServer } from '../server.js';
import { API_ROUTES } from '../http/routes/index.js';
import { route, routeKey, type RouteContext } from '../http/routes/context.js';
import { ROUTE_AUDIT, auditSubject, missingAuditRules, recordRequest } from '../http/routes/audit-rules.js';
import { AUDIT_CATEGORIES, AuditLog, auditCategory, auditCsv, auditOrigin, type AuditRecord } from '../audit-log.js';
import { ControlStore } from '../store.js';
import { patternParts } from '../http/route-pattern.js';

const TOKEN = 'audit-test-control-token';
const servers: RunningControlServer[] = [], stores: ControlStore[] = [], roots: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close())); for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});
const temporary = (): string => { const root = mkdtempSync(join(tmpdir(), 'aiws-audit-')); roots.push(root); return root; };
async function setup() {
  const root = temporary(), workspace = join(root, 'workspace'); mkdirSync(workspace);
  const server = await startControlServer({ host: '127.0.0.1', port: 0, dataDir: join(root, 'data'), token: TOKEN, signIn: null }); servers.push(server);
  // Nothing starts on its own: the tests only look at what is recorded.
  server.service.updateSettings({ systemEnabled: false });
  const project = server.service.createProject({ name: 'Audited', repositoryPath: workspace });
  const call = async (path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${server.url}/api/${path}`, { method, headers: { authorization: `Bearer ${TOKEN}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, body: response.headers.get('content-type')?.includes('json') && text ? JSON.parse(text) : undefined };
  };
  const records = (filter: Parameters<AuditLog['query']>[0] = {}): AuditRecord[] => server.service.auditLog.query(filter, 500).items;
  return { server, service: server.service, project, call, records };
}

describe('audit log', () => {
  it('declares an audit rule (or none) for every API route that changes something; a route without one fails this inventory', () => {
    expect(missingAuditRules(API_ROUTES)).toEqual([]);
    const keys = new Set(API_ROUTES.map(routeKey));
    expect(Object.keys(ROUTE_AUDIT).filter((key) => !keys.has(key))).toEqual([]);
    expect(Object.keys(ROUTE_AUDIT).filter((key) => key.startsWith('GET ') || key.startsWith('HEAD '))).toEqual([]);
    expect(missingAuditRules([...API_ROUTES, route('POST', 'something-new', () => undefined)])).toEqual(['POST something-new']);
    // The events the auth modules write fall into their categories.
    expect(['auth.sign-in', 'auth.failed', 'token.created', 'token.revoked', 'team.member', 'user.admin', 'project.team'].map(auditCategory)).toEqual(['auth', 'auth', 'token', 'token', 'role', 'role', 'role']);
  });

  it('records every audited route in its category, with the actor, source, project and task, and never a request body', async () => {
    const { service, project, records } = await setup();
    const task = service.createTask({ projectId: project.id, title: 'Fix the login page' });
    const runId = 'run_audit', questionId = 'question_audit';
    service.store.state.runs.push({ id: runId, taskId: task.id, status: 'completed' } as never);
    service.store.state.questions.push({ id: questionId, taskId: task.id, runId, status: 'pending' } as never);
    const ids: Record<string, string> = { task: task.id, run: runId, question: questionId, project: project.id, command: 'push' };
    const secret = 'sk-live-0123456789abcdef0123456789';
    for (const [key, rule] of Object.entries(ROUTE_AUDIT)) {
      if (!rule) continue;
      const args = Object.fromEntries(patternParts(key.split(' ')[1]!).filter((part) => part.startsWith(':')).map((part) => [part.slice(1), ids[part.slice(1)] ?? `${part.slice(1)}-1`]));
      const body = { status: 'ready', enabled: false, action: 'discard', branch: 'feature', systemPrompt: secret, nested: { key: secret } };
      const context = { args, readBody: () => Promise.resolve(body), reply: undefined } as unknown as RouteContext;
      await auditOrigin({ actor: { kind: 'user', name: 'Ada', userId: 'user_ada' }, source: 'ui' }, () => recordRequest(service.auditLog, context, rule, auditSubject(service.store.state, service.store.records, args)));
    }
    const all = records();
    // One record per audited route, newest first.
    expect(all).toHaveLength(Object.values(ROUTE_AUDIT).filter(Boolean).length);
    const covered = new Set(all.map((record) => record.category));
    // Sign-in, tokens and roles are written by their owners (tests: control-sign-in, control-api-tokens, control-directory); every other category comes from a route.
    expect(AUDIT_CATEGORIES.filter((category) => !covered.has(category))).toEqual(['auth', 'token', 'role']);
    for (const record of all) expect(record).toMatchObject({ source: 'ui', actor: { kind: 'user', name: 'Ada', userId: 'user_ada' } });
    expect(JSON.stringify(all)).not.toContain(secret);
    const started = all.find((record) => record.type === 'task.queued')!;
    expect(started).toMatchObject({ category: 'task', projectId: project.id, taskId: task.id, message: 'Ada queued task Fix the login page.', data: { task: task.id, values: { status: 'ready' } } });
    expect(all.find((record) => record.type === 'question.answered')).toMatchObject({ category: 'answer', taskId: task.id, message: 'Ada answered a question of task Fix the login page.' });
    expect(all.find((record) => record.type === 'run.stopped')).toMatchObject({ category: 'task', taskId: task.id });
    expect(all.find((record) => record.type === 'git.push')).toMatchObject({ category: 'merge', projectId: project.id, message: 'Ada pushed the branch of project Audited.' });
    expect(all.find((record) => record.type === 'git.merge')).toMatchObject({ category: 'merge', data: { values: { branch: 'feature' } } });
    expect(all.find((record) => record.type === 'settings.changed')?.data).toEqual({ fields: ['status', 'enabled', 'action', 'branch', 'systemPrompt', 'nested'] });
    expect(all.find((record) => record.type === 'plugin.changed')?.data).toMatchObject({ plugin: 'plugin-1', values: { enabled: false } });
    // Audit records are not journal events: the state and its broadcasts do not carry them.
    expect(service.snapshot().events.some((event) => event.type === 'task.queued' || event.type === 'settings.changed')).toBe(false);
  });

  it('records API requests once they succeeded, with their client, and serves filtered pages and exports to administrators only', async () => {
    const { project, call, records } = await setup();
    expect((await call('settings', 'PATCH', { maxConcurrent: 4 }, { 'x-aiws-client': 'cli' })).status).toBe(200);
    expect((await call('settings', 'PATCH', { maxConcurrent: 999 })).status).toBe(400);
    const created = (await call('tasks', 'POST', { projectId: project.id, title: 'Write the docs' }, { 'x-aiws-client': 'ui' })).body;
    expect((await call(`tasks/${created.id}`, 'PATCH', { title: 'Write the user docs' })).status).toBe(200);
    expect((await call(`tasks/${created.id}`, 'PATCH', { status: 'ready' })).status).toBe(200);
    expect((await call(`tasks/${created.id}`, 'DELETE')).status).toBe(200);
    expect(records().map((record) => [record.type, record.source, record.actor.kind, record.message]).reverse()).toEqual([
      ['settings.changed', 'cli', 'control-token', 'The control token changed the service settings.'],
      ['task.created', 'ui', 'control-token', 'The control token created task Write the docs.'],
      ['task.queued', 'api', 'control-token', 'The control token queued task Write the user docs.'],
      ['task.deleted', 'api', 'control-token', 'The control token deleted task Write the user docs.'],
    ]);
    expect(records({ type: 'task.created' })[0]).toMatchObject({ taskId: created.id, projectId: project.id, data: { id: created.id } });
    expect(records({ type: 'settings' })[0]?.data).toEqual({ fields: ['maxConcurrent'] });

    // Filters, pages and text search.
    const page = (await call('audit?category=task&limit=2')).body;
    expect(page.items.map((record: AuditRecord) => record.type)).toEqual(['task.deleted', 'task.queued']);
    expect((await call(`audit?category=task&limit=2&cursor=${page.nextCursor}`)).body).toEqual({ items: [expect.objectContaining({ type: 'task.created' })] });
    expect((await call('audit?source=cli')).body.items.map((record: AuditRecord) => record.type)).toEqual(['settings.changed']);
    expect((await call(`audit?projectId=${project.id}&q=user%20docs`)).body.items.map((record: AuditRecord) => record.type)).toEqual(['task.deleted', 'task.queued']);
    expect((await call('audit?until=2000-01-01')).body.items).toEqual([]);
    expect((await call(`audit?since=${new Date(Date.now() - 60_000).toISOString()}`)).body.items).toHaveLength(4);
    expect((await call('audit?category=nonsense')).status).toBe(400);
    expect((await call('audit?since=yesterday')).status).toBe(400);

    // Exports: JSON and CSV downloads with the same filters.
    const csv = await call('audit/export?format=csv&category=task');
    expect(csv.headers.get('content-type')).toContain('text/csv'); expect(csv.headers.get('content-disposition')).toMatch(/^attachment; filename="aiws-audit-\d{4}-\d{2}-\d{2}\.csv"$/);
    const lines = csv.text.trim().split('\r\n');
    expect(lines[0]).toBe('at,category,type,source,actor,userId,tokenId,runId,projectId,teamId,taskId,message,data'); expect(lines).toHaveLength(4);
    const json = await call('audit/export?format=json');
    expect(JSON.parse(json.text).map((record: AuditRecord) => record.type)).toEqual(records().map((record) => record.type));
    expect((await call('audit/export?format=xml')).status).toBe(400);

    // No API route changes or deletes a record.
    const id = records()[0]!.id, before = JSON.stringify(records());
    for (const [method, path] of [['POST', 'audit'], ['PATCH', 'audit'], ['DELETE', 'audit'], ['PUT', `audit/${id}`], ['PATCH', `audit/${id}`], ['DELETE', `audit/${id}`], ['POST', `audit/${id}`]] as const) expect((await call(path, method, {})).status, `${method} ${path}`).toBe(404);
    expect(JSON.stringify(records())).toBe(before);
    expect((await fetch(`${servers[0]!.url}/api/audit`)).status).toBe(401);
  });

  it('keeps records append-only in the database and deletes only what is older than the retention', async () => {
    const root = temporary(), store = new ControlStore(join(root, 'data')); stores.push(store);
    // 0 keeps every record; writes and reads apply the retention at most once an hour.
    let now = Date.parse('2026-01-01T00:00:00Z'), retention = 0;
    const log = new AuditLog(store, { redact: (value) => value, retentionDays: () => retention, teamOf: () => 'team_a', now: () => now });
    log.record({ type: 'settings.changed', category: 'settings', message: 'Old change.' });
    now += 40 * 24 * 60 * 60_000;
    log.record({ type: 'project.changed', category: 'project', message: 'New change.', projectId: 'project_a' });
    const db = (store as unknown as { db: { prepare(sql: string): { run(...values: unknown[]): unknown } } }).db;
    expect(() => db.prepare("UPDATE audit SET type = 'forged'").run()).toThrow('Audit records cannot be changed.');
    expect(() => db.prepare('DELETE FROM audit').run()).toThrow('Audit records are deleted only by their retention.');
    expect(log.query({}).items.map((record) => [record.message, record.teamId])).toEqual([['New change.', 'team_a'], ['Old change.', undefined]]);
    expect(log.prune(true)).toBe(0);
    retention = 30;
    expect(log.prune()).toBe(0);
    now += 60 * 60_000;
    expect(log.query({}).items.map((record) => record.message)).toEqual(['New change.']);
    // The newer record still cannot be deleted after the cutoff moved.
    expect(() => db.prepare('DELETE FROM audit').run()).toThrow('only by their retention');
    store.close(); stores.splice(0);
    const reopened = new ControlStore(join(root, 'data')); stores.push(reopened);
    expect(new AuditLog(reopened, { redact: (value) => value, retentionDays: () => 0, teamOf: () => undefined }).query({ teamId: 'team_a' }).items.map((record) => record.type)).toEqual(['project.changed']);
  });

  it('never records secrets and keeps spreadsheet formulas out of CSV exports', async () => {
    const { service, records } = await setup();
    service.audit('test.secret', `the token ${TOKEN} leaked`, { value: TOKEN, nested: [`x ${TOKEN}`] });
    const [record] = records({ type: 'test.secret' });
    expect(record).toMatchObject({ category: 'system', source: 'service', actor: { kind: 'service', name: 'AIWS' }, message: 'the token [redacted] leaked' });
    expect(JSON.stringify(record)).not.toContain(TOKEN);
    expect(service.updateSettings({ auditRetentionDays: 90 }).auditRetentionDays).toBe(90);
    for (const value of [-1, 1.5, '30', 4000]) expect(() => service.updateSettings({ auditRetentionDays: value })).toThrow('auditRetentionDays');
    const csv = auditCsv([{ ...record!, message: '=HYPERLINK("http://evil")' }]);
    expect(csv.split('\r\n')[1]).toContain(`"'=HYPERLINK(""http://evil"")"`);
  });
});

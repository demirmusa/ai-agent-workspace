import { once } from 'node:events';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startControlServer, type RunningControlServer } from '../../control-server/server.js';
import { ORGANIZER_TOKEN_ROUTES, RUN_TOKEN_ROUTES } from '../../control-server/run-tokens.js';
import type { Run } from '../../control-server/types.js';
import { NATIVE_CONTRACT } from '../../shared/contract/native-contract.js';
import { hasNativeBinary, runNative } from '../../shared/tests/helpers/native.js';

/**
 * The worker commands of the native binary (`aiws control ask`, `reply`, `session`, `complete`), run as agents run them: against
 * the real control service with a run token, and against a stand-in that records each request and answers as told.
 * `npm run build` builds the binary; without it (no Rust toolchain) these tests are skipped.
 */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const UNREACHABLE = (url: string, reason: string) => `✗ Cannot reach the AIWS control server at ${url} (${reason}). Open the desktop app or run "aiws control serve", or set its address with --url or AIWS_CONTROL_URL.\n`;

const roots: string[] = []; const servers: RunningControlServer[] = []; const standIns: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(standIns.splice(0).map((server) => new Promise((done) => server.close(done))));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  vi.unstubAllEnvs();
});
const folder = (): string => { const root = mkdtempSync(join(tmpdir(), 'aiws-native-worker-')); roots.push(root); return root; };

const aiws = runNative;
const pollPath = (id: string): string => `/api/questions/${id}?${NATIVE_CONTRACT.runs.questionPollQuery}=1`;

interface Seen { method: string; path: string; headers: IncomingHttpHeaders; body: any }
/** A stand-in control service: records every request and answers with `reply(request, count)`, a status and a body. */
async function standIn(reply: (seen: Seen, index: number) => [number, unknown]): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    let text = '';
    request.setEncoding('utf8').on('data', (chunk) => { text += chunk; }).on('end', () => {
      const entry = { method: request.method!, path: request.url!, headers: request.headers, body: text ? JSON.parse(text) : undefined };
      seen.push(entry);
      const [status, body] = reply(entry, seen.length - 1);
      response.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json' });
      response.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
  });
  standIns.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No stand-in address');
  return { url: `http://127.0.0.1:${address.port}`, seen };
}

describe.skipIf(!hasNativeBinary)('native worker commands (needs the binary `npm run build` builds)', () => {
  it('lists the commands the binary owns, as the contract does', async () => {
    const result = await aiws(['__native-commands']);
    expect(result.stdout.trim().split(/\r?\n/)).toEqual(NATIVE_CONTRACT.nativeCommands);
  });

  it('asks, waits for the answer, replies and records the session with only a run token on the real service', async () => {
    const root = folder();
    const server = await startControlServer({ port: 0, dataDir: join(root, 'data'), token: 'master-control-token-for-tests' }); servers.push(server);
    const { service } = server; service.updateSettings({ autoSyncSeconds: 0 });
    const project = service.createProject({ name: 'Native worker', repositoryPath: root });
    const runOf = (id: string): Run => {
      const task = service.createTask({ projectId: project.id, title: `Work of ${id}` });
      const run = { id, taskId: task.id, provider: 'claude', status: 'waiting', startedAt: new Date().toISOString(), finishedAt: null, exitCode: null, executionMode: 'native', pendingCommands: [], continuation: 0, terminalMode: 'stream' } as Run;
      service.store.state.runs.push(run); service.store.scheduleSave({ runs: [run] }); return run;
    };
    const own = runOf('run_native_own'), other = runOf('run_native_other');
    const token = service.runTokens.issue({ subject: own.id, runId: own.id, taskIds: new Set([own.taskId]), routes: RUN_TOKEN_ROUTES, active: () => true });
    const image = join(root, 'ekran görüntüsü [1].png'); writeFileSync(image, PNG);
    const env = { AIWS_CONTROL_URL: server.url, AIWS_CONTROL_TOKEN: token, AIWS_RUN_ID: own.id };

    const asked = await aiws(['control', 'ask', 'Hangi sürüm? 🚀', '--image', image, '--no-wait'], env);
    expect(asked.stderr).toBe('');
    const question = JSON.parse(asked.stdout);
    expect(question).toMatchObject({ runId: own.id, kind: 'question', status: 'pending' });
    expect(question.text).toMatch(/^Hangi sürüm\? 🚀\n\n!\[ekran görüntüsü 1\.png\]\(\/api\/attachments\/[^)]+\.png\)$/);
    expect(asked.stdout).toBe(`${JSON.stringify(question, null, 2)}\n`);

    const headers = { Authorization: `Bearer ${token}` };
    const full = await fetch(`${server.url}/api/questions/${question.id}`, { headers });
    expect(await full.json()).toEqual(question);
    const page = vi.spyOn(service, 'questionPage');
    const poll = await fetch(server.url + pollPath(question.id), { headers });
    expect(await poll.json()).toEqual({ status: 'pending', answer: null, runStatus: 'waiting' });
    expect(page).not.toHaveBeenCalled();
    page.mockRestore();
    const foreign = service.ask(other.id, { text: 'Other' });
    const refused = await fetch(server.url + pollPath(foreign.id), { headers });
    expect(refused.status).toBe(403);
    await refused.body?.cancel();

    const waiting = aiws(['control', 'ask', 'Onay?', '--approval'], env);
    await vi.waitFor(() => expect(service.store.records.questions().some((entry) => entry.text === 'Onay?' && entry.kind === 'approval')).toBe(true), { timeout: 10_000, interval: 50 });
    service.answer(service.store.records.questions().find((entry) => entry.text === 'Onay?')!.id, { answer: 'Evet, devam 👍' });
    expect(await waiting).toEqual({ code: 0, stdout: 'Evet, devam 👍\n', stderr: '' });

    const replied = await aiws(['control', 'reply', 'Bitti: çalışıyor.'], env);
    expect([replied.code, JSON.parse(replied.stdout).reply]).toEqual([0, 'Bitti: çalışıyor.']);
    const session = await aiws(['control', 'session', '--model', 'opus'], { ...env, CLAUDE_CODE_SESSION_ID: '0b8f2c1e-session' });
    expect([session.code, JSON.parse(session.stdout)]).toEqual([0, expect.objectContaining({ sessionId: '0b8f2c1e-session', model: 'opus' })]);
    expect(service.task(own.taskId).sessions?.map((entry) => entry.sessionId)).toEqual(['0b8f2c1e-session']);

    // The token reaches only its own run.
    for (const args of [['control', 'reply', 'x', '--run', other.id], ['control', 'ask', 'x', '--run', other.id, '--no-wait']]) {
      expect(await aiws(args, env), args.join(' ')).toEqual({ code: 1, stdout: '', stderr: '✗ A run token reaches only its own run.\n' });
    }
    expect(await aiws(['control', 'reply', 'x'], { ...env, AIWS_CONTROL_TOKEN: `${token.slice(0, -1)}x` })).toMatchObject({ code: 1, stderr: expect.stringMatching(/^✗ .+\n$/) });
  }, 60_000);

  it('requests deployment of the run\'s task and organizes backlog tasks with only the tokens those workers get', async () => {
    const root = folder();
    const server = await startControlServer({ port: 0, dataDir: join(root, 'data'), token: 'master-control-token-for-tests' }); servers.push(server);
    const { service } = server; service.updateSettings({ autoSyncSeconds: 0 });
    const project = service.createProject({ name: 'Native tasks', repositoryPath: root });
    const task = service.createTask({ projectId: project.id, title: 'Ship it' });
    const run = { id: 'run_native_deploy', taskId: task.id, provider: 'claude', status: 'running', startedAt: new Date().toISOString(), finishedAt: null, exitCode: null, executionMode: 'docker', pendingCommands: [], continuation: 0, terminalMode: 'stream' } as Run;
    service.store.state.runs.push(run); service.store.scheduleSave({ runs: [run] });
    const runToken = service.runTokens.issue({ subject: run.id, runId: run.id, taskIds: new Set([task.id]), routes: RUN_TOKEN_ROUTES, active: () => true });
    const requested = await aiws(['control', 'request', 'deploy'], { AIWS_CONTROL_URL: server.url, AIWS_CONTROL_TOKEN: runToken, AIWS_RUN_ID: run.id });
    expect([requested.code, requested.stderr, JSON.parse(requested.stdout).requestedActions]).toEqual([0, '', ['deploy']]);
    expect(service.task(task.id).requestedActions).toEqual(['deploy']);

    const first = service.createTask({ projectId: project.id, title: 'Schema' }), second = service.createTask({ projectId: project.id, title: 'API' });
    const organizer = service.runTokens.issue({ subject: 'organize_test', taskIds: new Set([first.id, second.id]), routes: ORGANIZER_TOKEN_ROUTES, active: () => true });
    const env = { AIWS_CONTROL_URL: server.url, AIWS_CONTROL_TOKEN: organizer };
    const organized = await aiws(['control', 'organize', second.id, '--depends-on', first.id, '--priority', '3', '--status', 'ready'], env);
    expect([organized.code, organized.stderr]).toEqual([0, '']);
    expect(service.task(second.id)).toMatchObject({ dependsOn: [first.id], priority: 3, status: 'ready' });
    // The organizer's token changes only the tasks it was given, and a status it may set.
    expect((await aiws(['control', 'organize', task.id, '--priority', '1'], env)).code).toBe(1);
    expect(await aiws(['control', 'organize', first.id, '--status', 'done'], env)).toMatchObject({ code: 1, stderr: expect.stringContaining('done') });
    expect(await aiws(['control', 'organize', first.id], env)).toEqual({ code: 1, stdout: '', stderr: '✗ Give --depends-on, --priority or --status.\n' });
  }, 60_000);

  it('sends JSON with the client header and the bearer token and words API failures as the CLI does', async () => {
    const { url, seen } = await standIn((request, index) => index === 0 ? [200, { id: 'run_a', reply: 'ok' }] : index === 1 ? [409, { error: 'Run has already ended.' }] : [502, `<html>${'x'.repeat(3000)}</html>`]);
    const env = { AIWS_CONTROL_TOKEN: 'secret', AIWS_RUN_ID: 'run a/1' };
    expect(await aiws(['control', '--url', `${url}/ignored`, 'reply', 'Ünïcödé ✓'], env)).toEqual({ code: 0, stdout: '{\n  "id": "run_a",\n  "reply": "ok"\n}\n', stderr: '' });
    expect(seen[0]).toMatchObject({ method: 'POST', path: '/api/runs/run%20a%2F1/reply', body: { text: 'Ünïcödé ✓' } });
    expect(seen[0]!.headers).toMatchObject({ 'x-aiws-client': 'cli', authorization: 'Bearer secret', 'content-type': 'application/json' });
    expect(await aiws(['control', 'reply', 'x', '--url', url], env)).toEqual({ code: 1, stdout: '', stderr: '✗ Run has already ended.\n' });
    const failed = await aiws(['control', 'reply', 'x', '--url', url], env);
    expect(failed.stderr).toBe(`✗ Control API 502: <html>${'x'.repeat(2000 - '<html>'.length)}\n`);
    // Without a token no authorization header is sent.
    await aiws(['control', 'reply', 'x', '--url', url], { AIWS_RUN_ID: 'run_a' });
    expect(seen.at(-1)!.headers.authorization).toBeUndefined();
  });

  it('names the service it cannot reach and the address in AIWS_CONTROL_URL or the default', async () => {
    const closed = await standIn(() => [200, {}]); await new Promise((done) => standIns.pop()!.close(done));
    expect(await aiws(['control', 'reply', 'x', '--run', 'run_a'], { AIWS_CONTROL_URL: closed.url })).toEqual({ code: 1, stdout: '', stderr: UNREACHABLE(closed.url, 'ECONNREFUSED') });
    expect((await aiws(['control', 'reply', 'x', '--run', 'run_a', '--url', 'http://no-such-host.invalid'])).stderr).toBe(UNREACHABLE('http://no-such-host.invalid', 'ENOTFOUND'));
    expect((await aiws(['control', 'reply', 'x', '--run', 'run_a', '--url', 'not a url'])).stderr).toBe('✗ Invalid URL\n');
  });

  it('tries a refused token from AIWS_CONTROL_TOKEN_FILE again once the file holds a new one', async () => {
    const root = folder(), file = join(root, 'token'); writeFileSync(file, 'aiws_run_old\n');
    const { url, seen } = await standIn((request) => request.headers.authorization === 'Bearer aiws_run_new' ? [200, { ok: true }] : [401, { error: 'Invalid token.' }]);
    const pending = aiws(['control', 'reply', 'x', '--run', 'run_a', '--url', url], { AIWS_CONTROL_TOKEN_FILE: file });
    await vi.waitFor(() => expect(seen.length).toBe(1), { timeout: 10_000, interval: 20 });
    writeFileSync(file, 'aiws_run_new\n');
    expect(await pending).toEqual({ code: 0, stdout: '{\n  "ok": true\n}\n', stderr: '' });
    expect(seen.map((entry) => entry.headers.authorization)).toEqual(['Bearer aiws_run_old', 'Bearer aiws_run_new']);
    // A token from AIWS_CONTROL_TOKEN is not read again.
    expect(await aiws(['control', 'reply', 'x', '--run', 'run_a', '--url', url], { AIWS_CONTROL_TOKEN: 'aiws_run_old', AIWS_CONTROL_TOKEN_FILE: file })).toMatchObject({ code: 1, stderr: '✗ Invalid token.\n' });
    expect((await aiws(['control', 'reply', 'x', '--run', 'run_a', '--url', url], { AIWS_CONTROL_TOKEN_FILE: join(root, 'missing') })).stderr)
      .toMatch(/^✗ Cannot read the control token from .+missing \(AIWS_CONTROL_TOKEN_FILE\): ENOENT: no such file or directory, open '.+missing'\n$/);
  }, 30_000);

  it('stops waiting when the question is dismissed, the run ends or the wait times out', async () => {
    const replies: Record<string, (path: string) => [number, unknown]> = {
      dismissed: (path) => path.endsWith('/questions') ? [201, { question: { id: 'q_1' } }] : [200, { status: 'dismissed', answer: null }],
      ended: (path) => path.endsWith('/questions') ? [201, { id: 'q_1' }] : path.startsWith('/api/questions/') ? [200, { status: 'pending', answer: null }] : [200, { status: 'cancelled' }],
      waiting: (path) => path.endsWith('/questions') ? [201, { id: 'q_1' }] : [200, { status: 'pending', answer: null, runStatus: 'waiting' }],
    };
    const expected = {
      dismissed: '✗ Question q_1 was dismissed: the operator replied in the terminal or with a new instruction.\n',
      ended: '✗ Run run_a ended before the question was answered.\n',
      waiting: '✗ Answer timed out; question q_1 remains available in the UI.\n',
    };
    for (const [name, reply] of Object.entries(replies)) {
      const { url, seen } = await standIn((request) => reply(request.path));
      expect(await aiws(['control', 'ask', 'x', '--run', 'run_a', '--url', url, '--timeout', '1.5'])).toEqual({ code: 1, stdout: '', stderr: expected[name as keyof typeof expected] });
      expect(seen[0]).toMatchObject({ method: 'POST', path: '/api/runs/run_a/questions', body: { text: 'x', kind: 'question' } });
      expect(seen[1]).toMatchObject({ method: 'GET', path: pollPath('q_1') });
      expect(seen.some((entry) => entry.path === '/api/runs/run_a')).toBe(name === 'ended');
    }
  }, 30_000);

  it('detects the end of a run in one compact poll', async () => {
    const { url, seen } = await standIn(({ path }) => path.endsWith('/questions') ? [201, { id: 'q_2' }] : [200, { status: 'pending', answer: null, runStatus: 'cancelled' }]);
    expect((await aiws(['control', 'ask', 'x', '--run', 'run_a', '--url', url, '--timeout', '1'])).stderr)
      .toBe('✗ Run run_a ended before the question was answered.\n');
    expect(seen.map(({ path }) => path)).toEqual(['/api/runs/run_a/questions', pollPath('q_2')]);
  });

  it('preserves base64 across image reads and escapes the name in JSON', async () => {
    const name = 'şekil [1].png', file = join(folder(), name), bytes = Buffer.alloc(16_385, 0xff);
    writeFileSync(file, bytes);
    const { url, seen } = await standIn(({ path }) => path === '/api/attachments' ? [201, { id: 'ok.png', url: '/ok.png' }] : [201, { id: 'q' }]);
    expect((await aiws(['control', 'ask', 'x', '--image', file, '--url', url, '--no-wait', '--run', 'run_a'])).code).toBe(0);
    expect(seen[0]?.body).toEqual({ data: bytes.toString('base64'), name });
    expect(seen[1]?.body).toEqual({ text: 'x\n\n![şekil 1.png](/ok.png)', kind: 'question' });
  });

  it('checks the run, the timeout, the images and the session before sending anything', async () => {
    const root = folder(), text = join(root, 'notes.txt'); writeFileSync(text, 'not an image');
    const large = join(root, 'oversized.png'), limit = NATIVE_CONTRACT.attachments.maxImageBytes;
    writeFileSync(large, ''); truncateSync(large, limit + 1);
    const { url, seen } = await standIn((request) => request.path === '/api/attachments' ? [201, { id: 'a_1.txt', url: '/api/attachments/a_1.txt' }] : [500, 'unexpected']);
    const cases: Array<[string[], Record<string, string>, string]> = [
      [['control', 'ask', 'x'], {}, '✗ Use --run or AIWS_RUN_ID when asking a question.\n'],
      [['control', 'reply', 'x', '--run', ''], { AIWS_RUN_ID: '' }, '✗ Use --run or AIWS_RUN_ID.\n'],
      [['control', 'ask', 'x', '--timeout', '-1'], { AIWS_RUN_ID: 'run_a' }, '✗ --timeout must be positive.\n'],
      [['control', 'ask', 'x', '--timeout', 'soon'], { AIWS_RUN_ID: 'run_a' }, '✗ --timeout must be positive.\n'],
      [['control', 'ask', 'x', ...Array.from({ length: 21 }, () => ['--image', text]).flat()], { AIWS_RUN_ID: 'run_a' }, '✗ At most 20 images can be attached to one question.\n'],
      [['control', 'ask', 'x', '--image', join(root, 'missing.png')], { AIWS_RUN_ID: 'run_a' }, `✗ Cannot read image ${join(root, 'missing.png')} (ENOENT).\n`],
      [['control', 'ask', 'x', '--image', large], { AIWS_RUN_ID: 'run_a' }, `✗ Image ${large} exceeds ${limit / 1024 / 1024} MiB.\n`],
      [['control', 'ask', 'x', '--image', root], { AIWS_RUN_ID: 'run_a' }, `✗ Cannot read image ${root} (EISDIR).\n`],
      [['control', 'session'], { AIWS_RUN_ID: 'run_a' }, '✗ No provider session ID was detected. Pass it as an argument: aiws control session <sessionId>.\n'],
      [['control', 'session'], { AIWS_RUN_ID: 'run_a', CLAUDE_CODE_SESSION_ID: '', CODEX_THREAD_ID: 'thread' }, '✗ No provider session ID was detected. Pass it as an argument: aiws control session <sessionId>.\n'],
    ];
    for (const [args, env, stderr] of cases) expect(await aiws([...args, '--url', url], env), args.join(' ')).toEqual({ code: 1, stdout: '', stderr });
    expect(seen).toEqual([]);
    // The service names an upload by its content; one that is not an image stops the question.
    expect((await aiws(['control', 'ask', 'x', '--image', text, '--url', url], { AIWS_RUN_ID: 'run_a' })).stderr).toBe(`✗ ${text} is not a PNG, JPEG, GIF or WebP image.\n`);
    expect(seen.map((entry) => [entry.path, entry.body])).toEqual([['/api/attachments', { data: Buffer.from('not an image').toString('base64'), name: 'notes.txt' }]]);
  }, 30_000);

  it('detects the provider session from the environment and sends the model only when given', async () => {
    const { url, seen } = await standIn(() => [201, { recorded: true }]);
    await aiws(['control', 'session', '--url', url], { AIWS_RUN_ID: 'run_a', CODEX_THREAD_ID: 'thread-1', CODEX_SESSION_ID: 'session-1' });
    await aiws(['control', 'session', 'explicit', '--model', '', '--url', url], { AIWS_RUN_ID: 'run_a', CLAUDE_CODE_SESSION_ID: 'claude-1' });
    expect(seen.map((entry) => entry.body)).toEqual([{ sessionId: 'thread-1' }, { sessionId: 'explicit' }]);
  });

  it('completes the run with its summary and answer, and an operator completes any run by its ID', async () => {
    const { url, seen } = await standIn((request) => request.path.includes('run_gone') ? [409, { error: 'Run has already ended.' }] : [200, { id: request.path.split('/')[3], status: 'completed' }]);
    // Outside a downloaded workspace nothing is uploaded first.
    const plain = folder();
    expect(await aiws(['control', 'complete', '--summary', 'Değişti ✓', '--reply', 'Bitti.', '--url', url], { AIWS_RUN_ID: 'run_a' }, { cwd: plain }))
      .toEqual({ code: 0, stdout: '{\n  "id": "run_a",\n  "status": "completed"\n}\n', stderr: '' });
    await aiws(['control', 'complete', '--failed', '--summary', '', '--run', 'run b', '--workspace', plain, '--url', url]);
    await aiws(['control', '--url', url, 'runs', 'complete', 'run_c', '--failed', '--reply', 'Nope.']);
    expect(seen.map((entry) => [entry.method, entry.path, entry.body])).toEqual([
      ['POST', '/api/runs/run_a/complete', { success: true, summary: 'Değişti ✓', reply: 'Bitti.' }],
      ['POST', '/api/runs/run%20b/complete', { success: false }],
      ['POST', '/api/runs/run_c/complete', { success: false, reply: 'Nope.' }],
    ]);
    expect(await aiws(['control', 'runs', 'complete', 'run_gone', '--url', url])).toEqual({ code: 1, stdout: '', stderr: '✗ Run has already ended.\n' });
    expect(await aiws(['control', 'complete', '--url', url], { AIWS_RUN_ID: '' })).toEqual({ code: 1, stdout: '', stderr: '✗ Use --run or AIWS_RUN_ID.\n' });
    expect((await aiws(['control', 'runs', 'complete', '--url', url])).code).toBe(1);
    expect(seen).toHaveLength(4);
  });
});

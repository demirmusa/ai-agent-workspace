import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { uiFromEnv, type RunningControlServer } from '../server.js';
import { nativeBinary } from '../../shared/core/native-binary.js';
import { NATIVE_CONTRACT } from '../../shared/contract/native-contract.js';
import { PROXY_SECRET_ENV, PROXY_SECRET_HEADER, SECURITY_HEADERS } from '../http/request.js';
import { SERVICE_SECRET_ENV } from '../auth/provider-credentials.js';
import { TOKEN_ATTEMPT_LIMIT } from '../auth/token-attempts.js';
import { CSRF_HEADER } from '../auth/authentication.js';
import { MASTER, oidcOptions, openStream, signedIn, signInTestKit } from './helpers/sign-in.js';

// The UI on its own (`aiws control ui`, the native binary's rust/crates/aiws-ui) in front of a service without its UI
// (AIWS_CONTROL_UI=off): one origin for the browser, the controller's checks unchanged, and the client the UI server
// resolved counted by the controller. The controller side is the real TypeScript service. `npm run build` builds the
// binary; without it (no Rust toolchain) the UI server's tests are skipped.
const { provider, boot, start, temporary } = signInTestKit();
const SECRET = 'ui-proxy-secret-for-tests-0123456789abcdef';
const UI_HEALTH_PATH = NATIVE_CONTRACT.uiServer.healthPath;
// The Rust listener selects its network policy by exact spelling (http.loopbackHosts). Exercise that
// policy on loopback only. macOS needs an alias for 127.0.0.2, so use the expanded spelling of ::1 there.
const NETWORK_TEST_HOST = process.platform === 'darwin' ? '0:0:0:0:0:0:0:1' : '127.0.0.2';
const binary = nativeBinary();
/** A UI server process: its address, its controller's origin and the warnings it printed at start. */
interface RunningUiServer { url: string; controller: string; warnings: string[]; close(): Promise<void> }
const uis: RunningUiServer[] = [], upstreams: Server[] = [];
afterEach(async () => {
  await Promise.all(uis.splice(0).map((ui) => ui.close()));
  await Promise.all(upstreams.splice(0).map((server) => { server.closeAllConnections(); return new Promise<void>((done) => server.close(() => done())); }));
});
/** Runs `aiws control ui` with these arguments and the test's environment; resolves when it listens, rejects with its error when it ends first. */
function runUi(args: string[], env: Record<string, string> = {}): Promise<RunningUiServer> {
  const child: ChildProcess = spawn(binary, ['control', 'ui', ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const exited = once(child, 'exit');
  return new Promise((resolve, reject) => {
    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
      const started = /^AI Agent Workspace UI: (\S+) \(controller: (\S+)\)$/m.exec(stdout);
      if (!started) return;
      // The warnings are written before the address line; give their pipe a moment.
      setTimeout(() => resolve({ url: started[1]!, controller: started[2]!, warnings: [...stderr.matchAll(/^Warning: (.*)$/gm)].map((match) => match[1]!.trim()),
        close: async () => { if (child.exitCode === null) { child.kill(); await exited; } } }), 50);
    });
    void exited.then(([code]) => reject(new Error(stderr.replace(/^✗ /, '').trim() || `aiws control ui ended with ${String(code)}`)));
  });
}
async function ui(controllerUrl: string, options: { proxySecret?: string; host?: string; connectTimeoutMs?: number; credentialCheckMs?: number } = {}): Promise<RunningUiServer> {
  const running = await runUi(['--port', '0', '--controller', controllerUrl, '--host', options.host ?? '127.0.0.1', ...(options.connectTimeoutMs ? ['--connect-timeout-ms', String(options.connectTimeoutMs)] : []),
    ...(options.credentialCheckMs ? ['--credential-check-ms', String(options.credentialCheckMs)] : [])], options.proxySecret ? { [PROXY_SECRET_ENV]: options.proxySecret } : {});
  uis.push(running); return running;
}
/** A stand-in controller that answers each request with what it received, and echoes WebSocket messages. */
async function echoController(): Promise<{ url: string; seen: Array<{ method?: string; url?: string; headers: IncomingHttpHeaders; body: string }> }> {
  const seen: Array<{ method?: string; url?: string; headers: IncomingHttpHeaders; body: string }> = [];
  const server = createServer((request, response) => {
    let body = ''; request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      seen.push({ method: request.method, url: request.url, headers: request.headers, body });
      // `?quiet=<ms>`: how long the stream stays quiet between its two events.
      const stream = new URL(request.url ?? '/', 'http://controller');
      if (stream.pathname === '/api/stream') { response.writeHead(200, { 'Content-Type': 'text/event-stream' }); response.write('data: first\n\n'); setTimeout(() => response.end('data: second\n\n'), Number(stream.searchParams.get('quiet') ?? 50)); return; }
      response.writeHead(201, { 'Content-Type': 'application/json', 'Set-Cookie': ['a=1; Path=/; HttpOnly', 'b=2; Path=/'], 'X-Upstream': 'yes', Connection: 'keep-alive' });
      response.end(JSON.stringify({ ok: true }));
    });
  });
  const sockets = new WebSocketServer({ server, path: '/api/voice' });
  sockets.on('connection', (socket, request) => { seen.push({ method: 'UPGRADE', url: request.url, headers: request.headers, body: '' }); socket.on('message', (data) => socket.send(`echo:${String(data)}`)); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); upstreams.push(server);
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test server');
  return { url: `http://127.0.0.1:${address.port}`, seen };
}
/** A port nothing listens on. */
async function closedPort(): Promise<string> {
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test server');
  await new Promise<void>((done) => server.close(() => done()));
  return `http://127.0.0.1:${address.port}`;
}
const asServer = (running: RunningUiServer): RunningControlServer => ({ url: running.url }) as RunningControlServer;
/** The status of a GET with the given headers (fetch cannot set Host). */
const statusOf = (url: string, headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
  const request = httpRequest(url, { headers }, (response) => { response.resume(); resolve(response.statusCode ?? 0); });
  request.on('error', reject); request.end();
});

describe('a service without its UI', () => {
  it('answers its API, sign-in pages and plugin files, and refuses UI pages with a hint', async () => {
    const { server } = await boot(null);
    const headless = await start(temporary(), null, undefined, { ui: false });
    for (const path of ['/', '/index.html', '/app/main.js', '/vendor/xterm.js']) {
      const response = await fetch(`${headless.url}${path}`);
      expect(response.status, path).toBe(404);
      expect((await response.json() as { error: string }).error).toContain('aiws control ui');
    }
    expect((await fetch(`${headless.url}/api/health`)).status).toBe(200);
    expect((await fetch(`${headless.url}/api/state`)).status).toBe(200);
    // A plugin file is looked up (an unknown plugin is not found), not refused as a UI page.
    expect((await (await fetch(`${headless.url}/plugins/missing/1/index.js`)).json() as { error: string }).error).not.toContain('aiws control ui');
    // The combined service still serves the page.
    expect((await fetch(`${server.url}/`)).headers.get('content-type')).toContain('text/html');
  });
  it('reads AIWS_CONTROL_UI as on or off', () => {
    expect([uiFromEnv(undefined), uiFromEnv(''), uiFromEnv('on'), uiFromEnv(' OFF ')]).toEqual([true, true, true, false]);
    expect(() => uiFromEnv('no')).toThrow('AIWS_CONTROL_UI must be on or off');
    vi.stubEnv('AIWS_CONTROL_UI', 'off'); expect(uiFromEnv()).toBe(false);
  });
});

describe.skipIf(!existsSync(binary))('the UI server (needs the binary `npm run build` builds)', () => {
  it('serves the UI itself and its own health without the controller, and a clear 502 for the API while the controller is down', async () => {
    const running = await ui(await closedPort());
    const page = await fetch(`${running.url}/`);
    expect(page.status).toBe(200); expect(page.headers.get('content-type')).toContain('text/html');
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) expect(page.headers.get(name), name).toBe(value);
    expect((await fetch(`${running.url}/vendor/xterm.js`)).status).toBe(200);
    expect(await (await fetch(`${running.url}${UI_HEALTH_PATH}`)).json()).toEqual({ ok: true, service: 'aiws-ui', controller: running.controller });
    const down = await fetch(`${running.url}/api/state`);
    expect(down.status).toBe(502);
    expect((await down.json() as { error: string }).error).toMatch(new RegExp(`cannot reach the controller at ${running.controller.replace(/[.:/]/g, '\\$&')} \\(ECONNREFUSED\\)`));
    // A WebSocket gets the same answer.
    const refused = await new Promise<number>((resolve) => { const socket = new WebSocket(`${running.url.replace('http', 'ws')}/api/voice`); socket.on('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0)); socket.on('error', () => resolve(-1)); });
    expect(refused).toBe(502);
  });
  it('answers 502 within the connect timeout when the controller drops the connection attempt', async () => {
    // A non-routable address drops the attempt, as a Kubernetes Service without endpoints does; without the timeout the
    // operating system gives up only after about two minutes.
    const running = await ui('http://10.255.255.1:58499', { connectTimeoutMs: 300 });
    const started = Date.now(), down = await fetch(`${running.url}/api/health`);
    expect(down.status).toBe(502);
    expect(Date.now() - started).toBeLessThan(3000);
    // A network that refuses the address at once gives its own reason; a dropped attempt names the timeout.
    expect((await down.json() as { error: string }).error).toMatch(/cannot reach the controller at http:\/\/10\.255\.255\.1:58499 \((no connection within 0\.3 s|E[A-Z]+)\)/);
    const refused = await new Promise<number>((resolve) => { const socket = new WebSocket(`${running.url.replace('http', 'ws')}/api/voice`); socket.on('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0)); socket.on('error', () => resolve(-1)); });
    expect(refused).toBe(502);
    expect(Date.now() - started).toBeLessThan(6000);
  });
  it('keeps quiet event streams and WebSockets open past the connect timeout', async () => {
    const upstream = await echoController(), running = await ui(upstream.url, { connectTimeoutMs: 100 });
    const response = await fetch(`${running.url}/api/stream?quiet=400`), reader = response.body!.getReader(), decoder = new TextDecoder();
    expect(decoder.decode((await reader.read()).value)).toBe('data: first\n\n');
    let rest = ''; for (;;) { const chunk = await reader.read(); if (chunk.done) break; rest += decoder.decode(chunk.value); }
    expect(rest).toBe('data: second\n\n');
    const socket = new WebSocket(`${running.url.replace('http', 'ws')}/api/voice?provider=x`);
    await once(socket, 'open'); await new Promise((resolve) => setTimeout(resolve, 400));
    socket.send('later');
    const [message] = await once(socket, 'message') as [Buffer];
    expect(String(message)).toBe('echo:later');
    socket.close();
  });
  it('passes requests and replies through unchanged except for the client it names and the hop-by-hop headers', async () => {
    const upstream = await echoController(), running = await ui(upstream.url, { proxySecret: SECRET });
    // node:http, since fetch refuses to send hop-by-hop headers.
    const reply = await new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const sent = httpRequest(`${running.url}/api/things?x=1`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer abc', cookie: 'aiws-session=s1', 'x-aiws-csrf': 'c1', origin: running.url,
        'x-forwarded-for': '198.51.100.66', forwarded: 'for=198.51.100.66', 'x-real-ip': '198.51.100.66', [PROXY_SECRET_HEADER]: 'forged', 'keep-alive': 'timeout=5', connection: 'keep-alive, x-private', 'x-private': 'hop' } }, (response) => {
        let body = ''; response.on('data', (chunk) => { body += chunk; }); response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body }));
      });
      sent.on('error', reject); sent.end('{"a":1}');
    });
    expect(reply.status).toBe(201); expect(JSON.parse(reply.body)).toEqual({ ok: true });
    expect(reply.headers['set-cookie']).toEqual(['a=1; Path=/; HttpOnly', 'b=2; Path=/']);
    expect(reply.headers['x-upstream']).toBe('yes');
    const [seen] = upstream.seen;
    expect(seen).toMatchObject({ method: 'POST', url: '/api/things?x=1', body: '{"a":1}' });
    // Host stays the browser's, so the controller's own Host and Origin checks judge the browser's request.
    expect(seen!.headers).toMatchObject({ host: new URL(running.url).host, authorization: 'Bearer abc', cookie: 'aiws-session=s1', 'x-aiws-csrf': 'c1', origin: running.url, 'x-forwarded-for': '127.0.0.1', [PROXY_SECRET_HEADER]: SECRET });
    for (const name of ['forwarded', 'x-real-ip', 'keep-alive', 'x-private']) expect(seen!.headers, name).not.toHaveProperty(name);
    // Sign-in pages and plugin files go to the controller too.
    await fetch(`${running.url}/auth/login/oidc`, { redirect: 'manual' }); await fetch(`${running.url}/plugins/demo/1/ui.js`);
    expect(upstream.seen.slice(1).map((item) => item.url)).toEqual(['/auth/login/oidc', '/plugins/demo/1/ui.js']);
  });
  it('streams replies as they come and joins WebSockets', async () => {
    const upstream = await echoController(), running = await ui(upstream.url);
    const response = await fetch(`${running.url}/api/stream`), reader = response.body!.getReader(), decoder = new TextDecoder();
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    // The first event arrives before the controller ends the reply.
    expect(decoder.decode((await reader.read()).value)).toBe('data: first\n\n');
    let rest = ''; for (;;) { const chunk = await reader.read(); if (chunk.done) break; rest += decoder.decode(chunk.value); }
    expect(rest).toBe('data: second\n\n');
    const socket = new WebSocket(`${running.url.replace('http', 'ws')}/api/voice?provider=x`, { headers: { 'x-forwarded-for': '198.51.100.9' } });
    await once(socket, 'open'); socket.send('hello');
    const [message] = await once(socket, 'message') as [Buffer];
    expect(String(message)).toBe('echo:hello');
    socket.close();
    const upgrade = upstream.seen.find((item) => item.method === 'UPGRADE')!;
    expect(upgrade.url).toBe('/api/voice?provider=x'); expect(upgrade.headers['x-forwarded-for']).toBe('127.0.0.1');
    // Only the API has WebSockets.
    const other = new WebSocket(`${running.url.replace('http', 'ws')}/app/socket`);
    await expect(once(other, 'error')).resolves.toBeDefined();
  });
  it('lets the controller check the token, the Origin and the event stream through it', async () => {
    const controller = await start(temporary(), null, MASTER, { ui: false }), running = await ui(controller.url);
    expect((await fetch(`${running.url}/api/state`)).status).toBe(401);
    expect((await fetch(`${running.url}/api/state`, { headers: { authorization: `Bearer ${MASTER}` } })).status).toBe(200);
    const patch = (origin: string) => fetch(`${running.url}/api/settings`, { method: 'PATCH', headers: { authorization: `Bearer ${MASTER}`, 'content-type': 'application/json', origin }, body: '{}' });
    expect((await patch(running.url)).status).toBe(200);
    expect((await patch('http://evil.example')).status).toBe(403);
    // The event stream: the full state first, then changes, until the controller stops.
    const stream = await openStream(asServer(running), { authorization: `Bearer ${MASTER}` });
    expect(JSON.parse((await stream.next())!)).toMatchObject({ type: 'state' });
    await fetch(`${running.url}/api/settings`, { method: 'PATCH', headers: { authorization: `Bearer ${MASTER}`, 'content-type': 'application/json' }, body: '{"maxConcurrent":2}' });
    expect(await stream.next()).toBeTruthy();
    await controller.close(); await stream.ended;
  });
  it('signs a person in through it with the session cookie and CSRF token of the controller', async () => {
    const idp = await provider();
    const controller = await start(temporary(), oidcOptions(idp), MASTER, { ui: false }), running = await ui(controller.url);
    const { cookie, csrf, session } = await signedIn(asServer(running), idp, { email: 'ada@example.com', name: 'Ada' });
    expect(session.user).toMatchObject({ name: 'Ada' });
    expect((await fetch(`${running.url}/api/state`, { headers: { cookie } })).status).toBe(200);
    const draft = (headers: Record<string, string>) => fetch(`${running.url}/api/task-draft`, { method: 'PUT', headers: { cookie, 'content-type': 'application/json', ...headers }, body: '{"title":"","description":""}' });
    expect((await draft({})).status).toBe(403);
    expect((await draft({ [CSRF_HEADER]: csrf })).status).toBe(200);
    expect((await draft({ [CSRF_HEADER]: csrf, origin: 'https://evil.example' })).status).toBe(403);
  });
  it('names each client to a controller that trusts it, so one client\'s wrong tokens do not refuse the others', async () => {
    // The UI server believes the X-Forwarded-For of the proxy in front of it (here: this test on loopback).
    // The controller trusts no address, only the secret: the UI server runs on the same loopback as this test.
    const state = (running: RunningUiServer, token: string, client: string) => fetch(`${running.url}/api/state`, { headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': client } }).then((response) => response.status);
    vi.stubEnv('AIWS_CONTROL_TRUSTED_PROXIES', ''); vi.stubEnv('AIWS_CONTROL_PROXY_SECRET', SECRET);
    const trusting = await start(temporary(), null, MASTER, { ui: false });
    vi.stubEnv('AIWS_CONTROL_TRUSTED_PROXIES', '127.0.0.1');
    const named = await ui(trusting.url);
    for (let index = 0; index < TOKEN_ATTEMPT_LIMIT; index++) expect(await state(named, `wrong-${index}`, '203.0.113.20')).toBe(401);
    expect(await state(named, MASTER, '203.0.113.20')).toBe(429);
    expect(await state(named, MASTER, '203.0.113.21')).toBe(200);
    // Agents never get the secret: it would let them name any client.
    expect(SERVICE_SECRET_ENV).toContain(PROXY_SECRET_ENV);
    const blocked = trusting.service.auditLog.query({ categories: ['auth'] }, 100).items.find((item) => item.type === 'auth.token-blocked');
    expect(blocked?.data).toMatchObject({ address: '203.0.113.20' });
    // The voice relay's upgrade is judged the same way: the refused client gets 429, another passes the token check.
    const upgrade = (client: string, token: string) => new Promise<number>((resolve) => {
      const socket = new WebSocket(`${named.url.replace('http', 'ws')}/api/voice?provider=none&token=${token}`, { headers: { 'x-forwarded-for': client } });
      socket.on('unexpected-response', (request, response) => { resolve(response.statusCode ?? 0); request.destroy(); }); socket.on('error', () => undefined);
    });
    expect(await upgrade('203.0.113.20', MASTER)).toBe(429);
    expect(await upgrade('203.0.113.21', 'wrong')).toBe(401);
    expect(await upgrade('203.0.113.21', MASTER)).toBe(404);
    // Without the secret the controller sees only the UI server: every client shares its address and its refusal.
    vi.stubEnv('AIWS_CONTROL_TRUSTED_PROXIES', ''); vi.stubEnv('AIWS_CONTROL_PROXY_SECRET', '');
    const blind = await start(temporary(), null, MASTER, { ui: false });
    vi.stubEnv('AIWS_CONTROL_TRUSTED_PROXIES', '127.0.0.1');
    const shared = await ui(blind.url);
    for (let index = 0; index < TOKEN_ATTEMPT_LIMIT; index++) expect(await state(shared, `wrong-${index}`, '203.0.113.30')).toBe(401);
    expect(await state(shared, MASTER, '203.0.113.31')).toBe(429);
  });
  it('listens beyond loopback only in front of a controller that requires a credential', async () => {
    const local = await start(temporary(), null, undefined, { ui: false });
    await expect(ui(local.url, { host: NETWORK_TEST_HOST })).rejects.toThrow(/without a credential/);
    await expect(ui(await closedPort(), { host: NETWORK_TEST_HOST })).rejects.toThrow(/Start the controller first/);
    const guarded = await start(temporary(), null, MASTER, { ui: false });
    const open = await ui(guarded.url, { host: NETWORK_TEST_HOST });
    // Without a proxy secret the controller also checks Host. Use its loopback name as a browser would.
    expect(await statusOf(`${open.url}/api/state`, { host: new URL(guarded.url).host })).toBe(401);
    // On loopback the UI server itself refuses a foreign Host (DNS rebinding).
    const loopback = await ui(local.url);
    expect(await statusOf(`${loopback.url}/`, { host: 'evil.example' })).toBe(403);
    expect(loopback.warnings).toEqual([]);
  });
  it('reaches a loopback controller under the name people open the UI at, with the proxy secret', async () => {
    vi.stubEnv('AIWS_CONTROL_TRUSTED_PROXIES', ''); vi.stubEnv('AIWS_CONTROL_PROXY_SECRET', SECRET);
    const controller = await start(temporary(), null, MASTER, { ui: false });
    const named = await ui(controller.url, { host: NETWORK_TEST_HOST, proxySecret: SECRET });
    expect(named.warnings).toEqual([]);
    const port = new URL(named.url).port, asked = { host: `box.lan:${port}`, authorization: `Bearer ${MASTER}` };
    // The UI server forwarded it: the controller does not compare the UI's name with its own (the UI guards its Host).
    expect(await statusOf(`${named.url}/api/state`, asked)).toBe(200);
    // The same name straight at the controller, without the secret or with a wrong one, is still refused (DNS rebinding).
    expect(await statusOf(`${controller.url}/api/state`, { ...asked, host: 'box.lan' })).toBe(403);
    expect(await statusOf(`${controller.url}/api/state`, { ...asked, host: 'box.lan', [PROXY_SECRET_HEADER]: `${SECRET}x` })).toBe(403);
    // Without the secret the operator is told at start: every browser is one client, and the controller refuses the UI's name.
    vi.stubEnv('AIWS_CONTROL_PROXY_SECRET', '');
    const unnamed = await ui(controller.url, { host: NETWORK_TEST_HOST });
    expect(unnamed.warnings.join('\n')).toMatch(new RegExp(`${PROXY_SECRET_ENV}[\\s\\S]*one client[\\s\\S]*AIWS_CONTROL_ALLOWED_HOSTS`));
    expect(await statusOf(`${unnamed.url}/api/state`, { ...asked, host: `box.lan:${new URL(unnamed.url).port}` })).toBe(403);
  });
  it('asks again whether the controller requires a credential, and stops forwarding while it does not', async () => {
    let mode = 'token';
    const controller = createServer((request, response) => { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(request.url === '/api/auth/config' ? { mode } : { ok: true })); });
    controller.listen(0, '127.0.0.1'); await once(controller, 'listening'); upstreams.push(controller);
    const address = controller.address(); if (!address || typeof address === 'string') throw new Error('No test server');
    // The answer holds for credentialCheckMs of the contract; a hidden option shortens it here.
    const open = await ui(`http://127.0.0.1:${address.port}`, { host: NETWORK_TEST_HOST, proxySecret: SECRET, credentialCheckMs: 300 });
    expect((await fetch(`${open.url}/api/state`)).status).toBe(200);
    // Restarted without a credential: refused as soon as the last answer is older than that; the UI itself stays up.
    mode = 'none';
    await new Promise((resolve) => setTimeout(resolve, 400));
    const refused = await fetch(`${open.url}/api/state`);
    expect(refused.status).toBe(503); expect(await refused.json()).toMatchObject({ error: expect.stringMatching(/without a credential/) });
    expect((await fetch(`${open.url}/`)).status).toBe(200);
    mode = 'token';
    expect((await fetch(`${open.url}/api/state`)).status).toBe(200);
  });
  it('refuses a controller URL that is not an http origin', async () => {
    for (const url of ['ftp://controller', 'http://controller/api', 'http://user:pass@controller', 'not a url']) await expect(runUi(['--controller', url])).rejects.toThrow(/controller URL/);
  });
  it('takes its listen address, port and controller from the environment', async () => {
    const upstream = await echoController(), port = new URL(await closedPort()).port;
    const running = await runUi([], { AIWS_UI_CONTROLLER_URL: upstream.url, AIWS_UI_HOST: '127.0.0.1', AIWS_UI_PORT: port });
    uis.push(running);
    expect([running.url, running.controller]).toEqual([`http://127.0.0.1:${port}`, upstream.url]);
    await expect(runUi(['--port', 'x'])).rejects.toThrow('Invalid UI server port.');
    await expect(runUi(['--host', '127.0.0.1', '--port', port])).rejects.toThrow(`listen EADDRINUSE: address already in use 127.0.0.1:${port}`);
  });
  it('serves the files of the UI with validators, and refuses other methods and paths outside it', async () => {
    const running = await ui(await closedPort());
    const page = await fetch(`${running.url}/`);
    expect(page.headers.get('cache-control')).toBe('no-cache');
    expect(page.headers.get('etag')).toMatch(/^W\/"p[\w-]{16}(-gz)?"$/);
    expect((await fetch(`${running.url}/`, { headers: { 'if-none-match': page.headers.get('etag')! } })).status).toBe(304);
    const script = await fetch(`${running.url}/vendor/xterm.js?v=1`);
    expect([script.status, script.headers.get('content-type'), script.headers.get('cache-control'), script.headers.get('content-encoding')]).toEqual([200, 'text/javascript; charset=utf-8', 'public, max-age=31536000, immutable', 'gzip']);
    expect((await fetch(`${running.url}/vendor/monaco/vs/loader.js`)).status).toBe(200);
    expect((await fetch(`${running.url}/`, { method: 'POST' })).status).toBe(405);
    for (const path of ['/missing.js', '/bundle/missing.js']) expect((await fetch(`${running.url}${path}`)).status, path).toBe(404);
    expect(await statusOf(`${running.url}/a%2F..%2F..%2Fpackage.json`, {})).toBe(403);
    expect(await statusOf(`${running.url}/%ff`, {})).toBe(400);
  });
});

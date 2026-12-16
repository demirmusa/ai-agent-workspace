import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startControlServer, type RunningControlServer } from '../server.js';
import { Authentication, BOOTSTRAP_TOKEN_FILE, CSRF_HEADER, signInOptionsFromEnv, type SignInOptions } from '../auth/authentication.js';
import { AUTH_FILE } from '../auth/store.js';
import { loggedUrl } from '../http/request.js';
import type { CodeHostProvider } from '../code-hosts.js';
import { githubSignIn, githubSignInSettings } from '../../plugins/github/sign-in.js';
import { MockOidcProvider } from './helpers/mock-oidc.js';

const MASTER = 'master-control-token-for-sign-in-tests';
const BREAK_GLASS = 'break-glass-token-for-tests-0123456789abcdef';
const BOOTSTRAP = 'bootstrap-token-for-tests-0123456789abcdefgh';
const PUBLIC_URL = 'http://127.0.0.1:49999';
const servers: RunningControlServer[] = [], roots: string[] = [], providers: MockOidcProvider[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close())); await Promise.all(providers.splice(0).map((provider) => provider.close()));
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});
const temporary = (): string => { const root = mkdtempSync(join(tmpdir(), 'aiws-sign-in-')); roots.push(root); return root; };
async function provider(): Promise<MockOidcProvider> { const idp = await new MockOidcProvider().start(); providers.push(idp); return idp; }
const options = (idp: MockOidcProvider, extra: Partial<SignInOptions> = {}): SignInOptions => ({ publicUrl: PUBLIC_URL, oidc: { issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret, name: 'Test IdP' }, allowed: ['domain:example.com'], bootstrapToken: BOOTSTRAP, ...extra });
async function boot(signIn: SignInOptions | null, token?: string): Promise<{ server: RunningControlServer; data: string }> {
  const data = join(temporary(), 'data');
  const server = await startControlServer({ host: '127.0.0.1', port: 0, dataDir: data, signIn, ...(token ? { token } : {}) }); servers.push(server);
  return { server, data };
}
/** `name=value` of each Set-Cookie header, and the full headers. */
function cookies(response: Response): { values: Record<string, string>; headers: string[] } {
  const headers = response.headers.getSetCookie();
  return { headers, values: Object.fromEntries(headers.map((header) => { const pair = header.split(';')[0]!; const split = pair.indexOf('='); return [pair.slice(0, split), pair.slice(split + 1)]; })) };
}
/** Runs a browser sign-in: the login redirect, the provider's approval and the callback; returns the callback response. */
async function browserSignIn(server: RunningControlServer, idp: MockOidcProvider, claims: Record<string, unknown> = {}, change?: (login: { state: string; code: string; cookie: string }) => { state: string; code: string; cookie: string }): Promise<{ response: Response; authorization: URL }> {
  const login = await fetch(`${server.url}/auth/login/oidc`, { redirect: 'manual' });
  expect(login.status).toBe(302);
  const authorization = new URL(login.headers.get('location')!), state = authorization.searchParams.get('state')!;
  let step = { state, code: idp.approve(authorization, claims), cookie: `aiws-login=${cookies(login).values['aiws-login']}` };
  if (change) step = change(step);
  const response = await fetch(`${server.url}/auth/callback/oidc?code=${encodeURIComponent(step.code)}&state=${encodeURIComponent(step.state)}`, { redirect: 'manual', headers: step.cookie ? { cookie: step.cookie } : {} });
  return { response, authorization };
}
async function signedIn(server: RunningControlServer, idp: MockOidcProvider, claims: Record<string, unknown> = {}): Promise<{ cookie: string; csrf: string; session: any }> {
  const { response } = await browserSignIn(server, idp, claims);
  expect(response.status).toBe(302); expect(response.headers.get('location')).toBe('/');
  const cookie = `aiws-session=${cookies(response).values['aiws-session']}`;
  const session = await (await fetch(`${server.url}/api/auth/session`, { headers: { cookie } })).json() as any;
  return { cookie, csrf: session.csrfToken, session };
}
const fakeRequest = (headers: Record<string, string>): IncomingMessage => ({ headers, socket: { remoteAddress: '127.0.0.1' } }) as unknown as IncomingMessage;

describe('sign-in configuration', () => {
  it('keeps single-user mode when no sign-in method is configured, and refuses half a configuration', () => {
    expect(signInOptionsFromEnv({})).toBeUndefined();
    expect(() => signInOptionsFromEnv({ AIWS_AUTH_ALLOWED: '*' })).toThrow(/AIWS_AUTH_ALLOWED is set, but no sign-in method is/);
    expect(signInOptionsFromEnv({ AIWS_AUTH_OIDC_ISSUER: 'https://idp.example.com', AIWS_AUTH_OIDC_CLIENT_ID: 'aiws', AIWS_AUTH_OIDC_CLIENT_SECRET: 'secret', AIWS_AUTH_OIDC_SCOPES: 'openid email groups', AIWS_CONTROL_PUBLIC_URL: 'https://aiws.example.com', AIWS_AUTH_ALLOWED: 'domain:example.com, group:aiws', AIWS_AUTH_CODE_HOST: 'github', AIWS_AUTH_SESSION_HOURS: '8' }))
      .toEqual({ publicUrl: 'https://aiws.example.com', allowed: ['domain:example.com', 'group:aiws'], oidc: { issuer: 'https://idp.example.com', clientId: 'aiws', clientSecret: 'secret', scopes: ['openid', 'email', 'groups'] }, codeHost: 'github', sessionHours: 8 });
    const deps = { directory: temporary(), controlToken: MASTER, codeHost: () => undefined, audit: () => undefined };
    const base: SignInOptions = { publicUrl: 'https://aiws.example.com', oidc: { issuer: 'https://idp.example.com', clientId: 'aiws' }, allowed: ['*'] };
    expect(() => new Authentication({ ...base, publicUrl: '' }, deps)).toThrow(/AIWS_CONTROL_PUBLIC_URL/);
    expect(() => new Authentication({ ...base, publicUrl: 'https://aiws.example.com/sub' }, deps)).toThrow(/without a path/);
    expect(() => new Authentication({ ...base, allowed: [] }, deps)).toThrow(/AIWS_AUTH_ALLOWED/);
    expect(() => new Authentication({ ...base, allowed: ['everyone'] }, deps)).toThrow(/everyone/);
    expect(() => new Authentication({ ...base, oidc: { issuer: 'http://idp.example.com', clientId: 'aiws' } }, deps)).toThrow(/https/);
    expect(() => new Authentication({ ...base, oidc: { issuer: 'https://idp.example.com', clientId: '' } }, deps)).toThrow(/CLIENT_ID/);
    expect(() => new Authentication({ ...base, breakGlassToken: 'short' }, deps)).toThrow(/at least 32/);
    const secure = new Authentication(base, deps);
    expect(secure.secure).toBe(true); expect(secure.sessionCookie).toBe('__Host-aiws-session'); expect(secure.loginCookie).toBe('__Host-aiws-login');
  });
  it('leaves the desktop and local CLI unchanged: no credential on loopback, the control token when one is set', async () => {
    const { server } = await boot(null);
    expect((await fetch(`${server.url}/api/state`)).status).toBe(200);
    expect(await (await fetch(`${server.url}/api/auth/config`)).json()).toEqual({ mode: 'local', methods: [], bootstrap: false, breakGlass: false });
    expect(await (await fetch(`${server.url}/api/auth/session`)).json()).toMatchObject({ mode: 'local', user: null });
    expect((await fetch(`${server.url}/auth/login/oidc`, { redirect: 'manual' })).status).toBe(404);
    const { server: tokenServer, data } = await boot(null, MASTER);
    expect((await fetch(`${tokenServer.url}/api/state`)).status).toBe(401);
    expect((await fetch(`${tokenServer.url}/api/state`, { headers: { authorization: `Bearer ${MASTER}` } })).status).toBe(200);
    expect((await fetch(`${tokenServer.url}/api/settings`, { method: 'PATCH', headers: { authorization: `Bearer ${MASTER}`, 'content-type': 'application/json' }, body: '{}' })).status).toBe(200);
    expect((await (await fetch(`${tokenServer.url}/api/auth/config`)).json() as any).mode).toBe('token');
    expect(existsSync(join(data, AUTH_FILE))).toBe(false); expect(existsSync(join(data, BOOTSTRAP_TOKEN_FILE))).toBe(false);
  });
});

describe('OpenID Connect sign-in with a mock provider', () => {
  it('signs in with code + PKCE, keeps the session in an HttpOnly cookie, requires CSRF and signs out', async () => {
    const idp = await provider(), { server, data } = await boot(options(idp), MASTER);
    expect((await fetch(`${server.url}/api/state`)).status).toBe(401);
    expect(await (await fetch(`${server.url}/api/auth/config`)).json()).toEqual({ mode: 'sign-in', methods: [{ id: 'oidc', name: 'Test IdP', available: true }], bootstrap: true, breakGlass: false });
    const { response, authorization } = await browserSignIn(server, idp);
    const parameters = Object.fromEntries(authorization.searchParams);
    expect(authorization.origin + authorization.pathname).toBe(`${idp.issuer}/authorize`);
    expect(parameters).toMatchObject({ response_type: 'code', client_id: idp.clientId, redirect_uri: `${PUBLIC_URL}/auth/callback/oidc`, scope: 'openid profile email', code_challenge_method: 'S256' });
    for (const name of ['state', 'nonce', 'code_challenge']) expect(parameters[name]).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(parameters.state).not.toBe(parameters.nonce);
    // The code went to the token endpoint with the client secret in Basic auth and the PKCE verifier.
    const exchange = idp.tokenRequests.at(-1)!;
    expect(exchange.authorization).toMatch(/^Basic /); expect(exchange.body.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/); expect(exchange.body.get('client_secret')).toBeNull();
    expect(response.status).toBe(302); expect(response.headers.get('location')).toBe('/'); expect(response.headers.get('cache-control')).toBe('no-store');
    const set = cookies(response);
    const session = set.headers.find((header) => header.startsWith('aiws-session='))!;
    expect(session).toMatch(/; Path=\/; HttpOnly; SameSite=Lax; Max-Age=43200$/); expect(session).not.toMatch(/Secure/);
    expect(set.headers.find((header) => header.startsWith('aiws-login='))).toMatch(/Max-Age=0/);
    const cookie = `aiws-session=${set.values['aiws-session']}`;
    expect((await fetch(`${server.url}/api/state`, { headers: { cookie } })).status).toBe(200);
    const me = await (await fetch(`${server.url}/api/auth/session`, { headers: { cookie } })).json() as any;
    expect(me.user).toMatchObject({ name: 'Ada Lovelace', email: 'ada@example.com', admin: false, method: 'oidc' }); expect(me.csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // State-changing requests of a session need its CSRF token; reads do not.
    const patch = (headers: Record<string, string>) => fetch(`${server.url}/api/settings`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json', ...headers }, body: '{}' });
    expect((await patch({})).status).toBe(403);
    expect((await patch({ [CSRF_HEADER]: 'wrong' })).status).toBe(403);
    expect((await patch({ [CSRF_HEADER]: me.csrfToken })).status).toBe(200);
    // Another site's page cannot send the request at all.
    expect((await patch({ [CSRF_HEADER]: me.csrfToken, origin: 'https://evil.example' })).status).toBe(403);
    // The control token keeps working for the CLI and native agents; another bearer does not.
    expect((await fetch(`${server.url}/api/state`, { headers: { authorization: `Bearer ${MASTER}` } })).status).toBe(200);
    expect((await fetch(`${server.url}/api/state`, { headers: { authorization: 'Bearer guess', cookie } })).status).toBe(401);
    const state = await (await fetch(`${server.url}/api/state`, { headers: { cookie } })).json() as any;
    expect(state.events.find((event: any) => event.type === 'auth.sign-in').message).toBe('Ada Lovelace signed in with Test IdP.');
    // Only the session's digest is stored.
    const stored = readFileSync(join(data, AUTH_FILE), 'utf8');
    expect(stored).not.toContain(set.values['aiws-session']); expect(stored).toContain('"email": "ada@example.com"');
    if (process.platform !== 'win32') expect(statSync(join(data, AUTH_FILE)).mode & 0o777).toBe(0o600);
    // Signing out needs the CSRF token, ends the session and clears the cookie.
    expect((await fetch(`${server.url}/api/auth/logout`, { method: 'POST', headers: { cookie } })).status).toBe(403);
    const logout = await fetch(`${server.url}/api/auth/logout`, { method: 'POST', headers: { cookie, [CSRF_HEADER]: me.csrfToken } });
    expect(logout.status).toBe(200); expect(cookies(logout).headers[0]).toMatch(/^aiws-session=; .*Max-Age=0/);
    expect((await fetch(`${server.url}/api/state`, { headers: { cookie } })).status).toBe(401);
    expect((await (await fetch(`${server.url}/api/state`, { headers: { authorization: `Bearer ${MASTER}` } })).json() as any).events.some((event: any) => event.type === 'auth.sign-out')).toBe(true);
  });
  it('refuses a callback whose state is missing, foreign or already used', async () => {
    const idp = await provider(), { server } = await boot(options(idp), MASTER);
    const fails = async (change: Parameters<typeof browserSignIn>[3]) => { const { response } = await browserSignIn(server, idp, {}, change); expect(response.status).toBe(302); return response.headers.get('location'); };
    expect(await fails((step) => ({ ...step, cookie: '' }))).toBe('/?sign-in-error=expired');
    expect(await fails((step) => ({ ...step, cookie: 'aiws-login=another-state' }))).toBe('/?sign-in-error=expired');
    expect(await fails((step) => ({ ...step, state: 'forged', cookie: 'aiws-login=forged' }))).toBe('/?sign-in-error=expired');
    // A state is used once: replaying a successful callback fails.
    let replay: { state: string; code: string; cookie: string } | undefined;
    const { response } = await browserSignIn(server, idp, {}, (step) => (replay = step));
    expect(response.headers.get('location')).toBe('/');
    const again = await fetch(`${server.url}/auth/callback/oidc?code=${replay!.code}&state=${replay!.state}`, { redirect: 'manual', headers: { cookie: replay!.cookie } });
    expect(again.headers.get('location')).toBe('/?sign-in-error=expired');
    const denied = await fetch(`${server.url}/auth/login/oidc`, { redirect: 'manual' }), state = new URL(denied.headers.get('location')!).searchParams.get('state')!;
    const back = await fetch(`${server.url}/auth/callback/oidc?error=access_denied&state=${state}`, { redirect: 'manual', headers: { cookie: `aiws-login=${state}` } });
    expect(back.headers.get('location')).toBe('/?sign-in-error=denied');
    const events = (await (await fetch(`${server.url}/api/state`, { headers: { authorization: `Bearer ${MASTER}` } })).json() as any).events.filter((event: any) => event.type === 'auth.failed');
    expect(events.length).toBe(5);
    // Codes and states never reach the journal.
    expect(JSON.stringify(events)).not.toContain(replay!.code); expect(JSON.stringify(events)).not.toContain(replay!.state);
  });
  it('checks the ID token: signature, algorithm, issuer, audience, authorized party, expiry and nonce', async () => {
    const idp = await provider(), { server } = await boot(options(idp), MASTER);
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey, now = Math.floor(Date.now() / 1000);
    const cases: [string, MockOidcProvider['tamper']][] = [
      ['nonce', { claims: { nonce: 'another-sign-in' } }], ['issuer', { claims: { iss: 'https://evil.example' } }], ['audience', { claims: { aud: 'another-client' } }],
      ['authorized party', { claims: { aud: [idp.clientId, 'another-client'], azp: 'another-client' } }], ['expired', { claims: { exp: now - 600, iat: now - 900 } }],
      ['future', { claims: { iat: now + 3600 } }], ['signature', { key: other }], ['alg none', { signature: 'none' }], ['HMAC', { signature: 'hs256' }], ['unknown key', { header: { kid: 'rotated' }, key: other }],
    ];
    for (const [name, tamper] of cases) {
      idp.tamper = tamper;
      const { response } = await browserSignIn(server, idp);
      expect(response.headers.get('location'), name).toBe('/?sign-in-error=invalid'); expect(cookies(response).values['aiws-session'], name).toBeUndefined();
    }
    // The wrong PKCE verifier: the provider refuses the code.
    const login = await fetch(`${server.url}/auth/login/oidc`, { redirect: 'manual' }), authorization = new URL(login.headers.get('location')!);
    authorization.searchParams.set('code_challenge', 'A'.repeat(43));
    const code = idp.approve(authorization), state = authorization.searchParams.get('state')!;
    expect((await fetch(`${server.url}/auth/callback/oidc?code=${code}&state=${state}`, { redirect: 'manual', headers: { cookie: `aiws-login=${state}` } })).headers.get('location')).toBe('/?sign-in-error=invalid');
    const failures = (await (await fetch(`${server.url}/api/state`, { headers: { authorization: `Bearer ${MASTER}` } })).json() as any).events.filter((event: any) => event.type === 'auth.failed').map((event: any) => event.message);
    expect(failures.join('\n')).toMatch(/nonce[\s\S]*issued by https:\/\/evil\.example[\s\S]*audience[\s\S]*azp[\s\S]*expired[\s\S]*future[\s\S]*signature does not match[\s\S]*algorithm none[\s\S]*algorithm HS256[\s\S]*signature does not match[\s\S]*did not accept the sign-in code \(400 invalid_grant\)/);
    // A good token still signs in, and the rotated-key case read the JWKS again at most once.
    expect((await browserSignIn(server, idp)).response.headers.get('location')).toBe('/');
    expect(idp.jwksReads).toBeLessThanOrEqual(2);
  });
  it('lets in only allowed people: verified email domains and addresses, groups', async () => {
    const idp = await provider(), { server } = await boot(options(idp, { allowed: ['domain:example.com', 'email:guest@partner.example', 'group:aiws-users'], bootstrapToken: undefined }), MASTER);
    const outcome = async (claims: Record<string, unknown>) => (await browserSignIn(server, idp, claims)).response.headers.get('location');
    expect(await outcome({ sub: 'a', email: 'bob@example.com' })).toBe('/');
    expect(await outcome({ sub: 'b', email: 'bob@EXAMPLE.com' })).toBe('/');
    expect(await outcome({ sub: 'c', email: 'mallory@example.com', email_verified: false })).toBe('/?sign-in-error=not-allowed');
    expect(await outcome({ sub: 'd', email: 'mallory@evil-example.com' })).toBe('/?sign-in-error=not-allowed');
    expect(await outcome({ sub: 'e', email: 'mallory@example.com.evil' })).toBe('/?sign-in-error=not-allowed');
    expect(await outcome({ sub: 'f', email: 'guest@partner.example' })).toBe('/');
    expect(await outcome({ sub: 'g', email: 'someone@elsewhere.example', groups: ['aiws-users'] })).toBe('/');
    expect(await outcome({ sub: 'h', email: 'someone@elsewhere.example', groups: ['other'] })).toBe('/?sign-in-error=not-allowed');
  });
  it('makes the first person who signs in with the bootstrap token the administrator, once', async () => {
    const idp = await provider(), { server, data } = await boot(options(idp, { bootstrapToken: undefined, allowed: ['group:nobody'] }), MASTER);
    const file = join(data, BOOTSTRAP_TOKEN_FILE), bootstrap = readFileSync(file, 'utf8').trim();
    expect(bootstrap).toMatch(/^[A-Za-z0-9_-]{43}$/);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    const post = (token: string, headers: Record<string, string> = {}) => fetch(`${server.url}/api/auth/token`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ token }) });
    expect((await post('wrong')).status).toBe(401);
    const started = await post(bootstrap);
    expect(started.status).toBe(200);
    const authorization = new URL((await started.json() as any).redirect), state = authorization.searchParams.get('state')!;
    expect(cookies(started).values['aiws-login']).toBe(state);
    const callback = await fetch(`${server.url}/auth/callback/oidc?code=${idp.approve(authorization, { email: 'admin@elsewhere.example', name: 'First Admin' })}&state=${state}`, { redirect: 'manual', headers: { cookie: `aiws-login=${state}` } });
    expect(callback.headers.get('location')).toBe('/');
    const cookie = `aiws-session=${cookies(callback).values['aiws-session']}`;
    expect((await (await fetch(`${server.url}/api/auth/session`, { headers: { cookie } })).json() as any)).toMatchObject({ bootstrap: false, user: { name: 'First Admin', admin: true } });
    expect(existsSync(file)).toBe(false);
    expect((await post(bootstrap)).status).toBe(401);
    // The administrator may sign in again although the allow list does not name them; others may not.
    expect((await browserSignIn(server, idp, { email: 'admin@elsewhere.example' })).response.headers.get('location')).toBe('/');
    expect((await browserSignIn(server, idp, { sub: 'user-2', email: 'other@elsewhere.example' })).response.headers.get('location')).toBe('/?sign-in-error=not-allowed');
    // A restart does not ask for a bootstrap token again.
    await server.close(); servers.splice(servers.indexOf(server), 1);
    const restarted = await startControlServer({ host: '127.0.0.1', port: 0, dataDir: data, signIn: options(idp, { bootstrapToken: undefined, allowed: ['group:nobody'] }), token: MASTER }); servers.push(restarted);
    expect((await (await fetch(`${restarted.url}/api/auth/config`)).json() as any).bootstrap).toBe(false); expect(existsSync(file)).toBe(false);
    expect((await fetch(`${restarted.url}/api/state`, { headers: { cookie } })).status).toBe(200);
  });
  it('opens a short administrator session with the break-glass token and limits wrong guesses', async () => {
    const idp = await provider(), { server } = await boot(options(idp, { breakGlassToken: BREAK_GLASS }));
    const post = (token: string) => fetch(`${server.url}/api/auth/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
    expect(await (await fetch(`${server.url}/api/auth/config`)).json()).toMatchObject({ breakGlass: true });
    const opened = await post(BREAK_GLASS);
    expect(opened.status).toBe(200);
    const cookie = `aiws-session=${cookies(opened).values['aiws-session']}`;
    expect(cookies(opened).headers[0]).toMatch(/HttpOnly; SameSite=Lax/);
    const me = await (await fetch(`${server.url}/api/auth/session`, { headers: { cookie } })).json() as any;
    expect(me.user).toMatchObject({ id: 'break-glass', admin: true, method: 'break-glass' });
    expect(Date.parse(me.expiresAt) - Date.now()).toBeLessThanOrEqual(60 * 60 * 1000);
    const state = await (await fetch(`${server.url}/api/state`, { headers: { cookie } })).json() as any;
    expect(state.events.some((event: any) => event.type === 'auth.break-glass')).toBe(true);
    // Neither the break-glass token nor the bootstrap token ever reach the journal.
    expect(JSON.stringify(state)).not.toContain(BREAK_GLASS);
    for (let attempt = 0; attempt < 10; attempt++) expect((await post(`wrong-${attempt}`)).status).toBe(401);
    expect((await post(BREAK_GLASS)).status).toBe(429);
  });
  it('generates a control token for the service\'s own agents when sign-in runs without one', async () => {
    const idp = await provider(), { server } = await boot(options(idp));
    expect((await fetch(`${server.url}/api/state`)).status).toBe(401);
    const connection = (server.service as unknown as { token?: string }).token;
    expect(connection).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await fetch(`${server.url}/api/state`, { headers: { authorization: `Bearer ${connection}` } })).status).toBe(200);
  });
});

describe('session expiry', () => {
  it('ends sessions after the idle time and after the maximum age, even while they are used', async () => {
    const idp = await provider(); let now = Date.now();
    const directory = temporary();
    const auth = new Authentication(options(idp, { sessionHours: 1, idleMinutes: 10 }), { directory, controlToken: MASTER, codeHost: () => undefined, audit: () => undefined, now: () => now });
    const signIn = async (): Promise<string> => {
      const { location, state } = await auth.start('oidc'), code = idp.approve(new URL(location));
      return (await auth.complete('oidc', new URLSearchParams({ code, state }), state)).id;
    };
    const check = (id: string) => () => auth.authenticate(fakeRequest({ cookie: `aiws-session=${id}` }), 'GET', undefined);
    const idle = await signIn();
    expect(check(idle)()).toMatchObject({ kind: 'user', user: { name: 'Ada Lovelace' } });
    now += 9 * 60_000; expect(check(idle)().kind).toBe('user');
    now += 9 * 60_000; expect(check(idle)().kind).toBe('user');
    now += 10 * 60_000 + 1; expect(check(idle)).toThrow(/Sign in to continue/);
    now = Date.now(); const busy = await signIn();
    for (let minute = 5; minute < 60; minute += 5) { now += 5 * 60_000; expect(check(busy)().kind, `${minute} min`).toBe('user'); }
    now += 5 * 60_000; expect(check(busy)).toThrow(/Sign in to continue/);
    // The pending sign-in itself expires after ten minutes.
    now = Date.now(); const late = await auth.start('oidc'); now += 10 * 60_000 + 1;
    await expect(auth.complete('oidc', new URLSearchParams({ code: idp.approve(new URL(late.location)), state: late.state }), late.state)).rejects.toThrow(/took too long/);
    await auth.close();
  });
});

describe('code host sign-in', () => {
  it('signs in through the code host plugin named in AIWS_AUTH_CODE_HOST, with its teams as groups', async () => {
    const { server } = await boot({ publicUrl: PUBLIC_URL, codeHost: 'forge', allowed: ['group:acme/devs'], bootstrapToken: BOOTSTRAP }, MASTER);
    // Until the plugin registers its host, the method is listed but cannot be used.
    expect((await (await fetch(`${server.url}/api/auth/config`)).json() as any).methods).toEqual([{ id: 'forge', name: 'forge', available: false }]);
    expect((await fetch(`${server.url}/auth/login/forge`, { redirect: 'manual' })).headers.get('location')).toBe('/?sign-in-error=unavailable');
    const seen: unknown[] = [];
    const host: CodeHostProvider = { id: 'forge', name: 'Forge', signIn: {
      authorizationUrl: ({ redirectUri, state, codeChallenge }) => `https://forge.example/oauth?${new URLSearchParams({ redirect_uri: redirectUri, state, code_challenge: codeChallenge })}`,
      complete: async (request) => { seen.push(request); return request.code === 'good' ? { subject: '42', login: 'octo', name: 'Octo Cat', groups: ['acme', 'acme/devs'] } : { subject: '43', login: 'stranger', groups: ['elsewhere'] }; },
    } };
    server.service.codeHosts.register('acme.forge', host);
    expect((await (await fetch(`${server.url}/api/auth/config`)).json() as any).methods).toEqual([{ id: 'forge', name: 'Forge', available: true }]);
    const run = async (code: string) => {
      const login = await fetch(`${server.url}/auth/login/forge`, { redirect: 'manual' }), location = new URL(login.headers.get('location')!), state = location.searchParams.get('state')!;
      expect(location.searchParams.get('redirect_uri')).toBe(`${PUBLIC_URL}/auth/callback/forge`); expect(location.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
      return await fetch(`${server.url}/auth/callback/forge?code=${code}&state=${state}`, { redirect: 'manual', headers: { cookie: `aiws-login=${state}` } });
    };
    const good = await run('good');
    expect(good.headers.get('location')).toBe('/');
    expect(seen[0]).toMatchObject({ code: 'good', redirectUri: `${PUBLIC_URL}/auth/callback/forge` }); expect((seen[0] as any).codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const me = await (await fetch(`${server.url}/api/auth/session`, { headers: { cookie: `aiws-session=${cookies(good).values['aiws-session']}` } })).json() as any;
    expect(me.user).toMatchObject({ name: 'Octo Cat', login: 'octo', method: 'forge' });
    expect((await run('other')).headers.get('location')).toBe('/?sign-in-error=not-allowed');
  });
  it('GitHub: builds the OAuth address with PKCE, reads the user, verified email, organizations and teams, and revokes the token', async () => {
    expect(githubSignInSettings({})).toBeUndefined();
    expect(githubSignInSettings({ AIWS_GITHUB_OAUTH_CLIENT_ID: 'Iv1.client', AIWS_GITHUB_OAUTH_CLIENT_SECRET: 'oauth-secret' })).toEqual({ clientId: 'Iv1.client', clientSecret: 'oauth-secret' });
    const calls: { url: string; init: RequestInit }[] = [];
    const answers: Record<string, unknown> = {
      'POST https://github.com/login/oauth/access_token': { access_token: 'gho_user_token', token_type: 'bearer', scope: 'read:user,user:email,read:org' },
      'GET https://api.github.com/user': { id: 583231, login: 'octocat', name: 'The Octocat', email: null },
      'GET https://api.github.com/user/emails?per_page=100': [{ email: 'unverified@example.com', primary: false, verified: false }, { email: 'octocat@example.com', primary: true, verified: true }],
      'GET https://api.github.com/user/orgs?per_page=100': [{ login: 'acme' }],
      'GET https://api.github.com/user/teams?per_page=100': [{ slug: 'devs', organization: { login: 'acme' } }],
      'DELETE https://api.github.com/applications/Iv1.client/token': {},
    };
    const fake = (async (url: string, init: RequestInit = {}) => { calls.push({ url, init }); const key = `${init.method ?? 'GET'} ${url}`; return new Response(JSON.stringify(answers[key] ?? { message: 'Not Found' }), { status: key in answers ? 200 : 404 }); }) as unknown as typeof fetch;
    const signIn = githubSignIn({ clientId: 'Iv1.client', clientSecret: 'oauth-secret' }, fake);
    const address = new URL(signIn.authorizationUrl({ redirectUri: `${PUBLIC_URL}/auth/callback/github`, state: 'state-1', codeChallenge: 'challenge-1' }));
    expect(address.origin + address.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(Object.fromEntries(address.searchParams)).toEqual({ client_id: 'Iv1.client', redirect_uri: `${PUBLIC_URL}/auth/callback/github`, scope: 'read:user user:email read:org', state: 'state-1', code_challenge: 'challenge-1', code_challenge_method: 'S256', allow_signup: 'false' });
    expect(await signIn.complete({ redirectUri: `${PUBLIC_URL}/auth/callback/github`, code: 'code-1', codeVerifier: 'verifier-1' }))
      .toEqual({ subject: '583231', login: 'octocat', name: 'The Octocat', email: 'octocat@example.com', emailVerified: true, groups: ['acme', 'acme/devs'] });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ client_id: 'Iv1.client', client_secret: 'oauth-secret', code: 'code-1', redirect_uri: `${PUBLIC_URL}/auth/callback/github`, code_verifier: 'verifier-1' });
    expect(calls.filter((call) => call.url.startsWith('https://api.github.com/user')).every((call) => (call.init.headers as Record<string, string>).authorization === 'Bearer gho_user_token')).toBe(true);
    expect(calls.at(-1)).toMatchObject({ url: 'https://api.github.com/applications/Iv1.client/token', init: { method: 'DELETE', body: JSON.stringify({ access_token: 'gho_user_token' }) } });
    answers['POST https://github.com/login/oauth/access_token'] = { error: 'bad_verification_code' };
    await expect(signIn.complete({ redirectUri: `${PUBLIC_URL}/auth/callback/github`, code: 'used', codeVerifier: 'verifier-1' })).rejects.toThrow(/bad_verification_code/);
  });
});

describe('credentials stay out of logs', () => {
  it('logs request addresses without codes, states or tokens', () => {
    expect(loggedUrl('/auth/callback/oidc?code=secret-code&state=secret-state&other=1')).toBe('/auth/callback/oidc?code=%5Bredacted%5D&state=%5Bredacted%5D&other=1');
    expect(loggedUrl('/api/events?token=abc')).toBe('/api/events?token=%5Bredacted%5D');
  });
  it('never writes a session cookie, code or ID token into the data directory', async () => {
    const idp = await provider(), { server, data } = await boot(options(idp), MASTER);
    const { cookie } = await signedIn(server, idp);
    const value = cookie.split('=')[1]!, exchange = idp.tokenRequests.at(-1)!;
    await server.close(); servers.splice(servers.indexOf(server), 1);
    const files = readdirSync(data, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
    for (const file of files) {
      const text = readFileSync(file).toString('latin1');
      expect(text, file).not.toContain(value); expect(text, file).not.toContain(exchange.body.get('code')!); expect(text, file).not.toContain(exchange.body.get('code_verifier')!); expect(text, file).not.toContain(idp.clientSecret);
    }
  });
});

import { afterEach, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startControlServer, type ControlServerOptions, type RunningControlServer } from '../../server.js';
import { CSRF_HEADER, type SignInOptions } from '../../auth/authentication.js';
import { MockOidcProvider } from './mock-oidc.js';

/** Shared setup of the multi-user tests: services with sign-in against the mock OpenID Connect provider, and browser sign-ins. */
export const MASTER = 'master-control-token-for-sign-in-tests';
export const BREAK_GLASS = 'break-glass-token-for-tests-0123456789abcdef';
export const BOOTSTRAP = 'bootstrap-token-for-tests-0123456789abcdefgh';
export const PUBLIC_URL = 'http://127.0.0.1:49999';

/** Call once per test file: tracks the services, providers and folders a test makes and removes them after it. */
export function signInTestKit() {
  const servers: RunningControlServer[] = [], roots: string[] = [], providers: MockOidcProvider[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.close())); await Promise.all(providers.splice(0).map((provider) => provider.close()));
    vi.unstubAllEnvs();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  const temporary = (): string => { const root = mkdtempSync(join(tmpdir(), 'aiws-sign-in-')); roots.push(root); return root; };
  async function provider(): Promise<MockOidcProvider> { const idp = await new MockOidcProvider().start(); providers.push(idp); return idp; }
  /** Starts a service on a fresh data folder; `start` restarts one on an existing folder. `options` are further server options. */
  async function start(data: string, signIn: SignInOptions | null, token?: string, options: ControlServerOptions = {}): Promise<RunningControlServer> {
    const server = await startControlServer({ host: '127.0.0.1', port: 0, dataDir: data, signIn, ...(token ? { token } : {}), ...options }); servers.push(server);
    return server;
  }
  async function boot(signIn: SignInOptions | null, token?: string): Promise<{ server: RunningControlServer; data: string }> {
    const data = join(temporary(), 'data');
    return { server: await start(data, signIn, token), data };
  }
  /** Stops a service before the test ends, to restart it or read its files. */
  async function stop(server: RunningControlServer): Promise<void> { await server.close(); servers.splice(servers.indexOf(server), 1); }
  return { temporary, provider, boot, start, stop };
}

export const oidcOptions = (idp: MockOidcProvider, extra: Partial<SignInOptions> = {}): SignInOptions => ({ publicUrl: PUBLIC_URL, oidc: { issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret, name: 'Test IdP' }, allowed: ['domain:example.com'], bootstrapToken: BOOTSTRAP, ...extra });

/** `name=value` of each Set-Cookie header, and the full headers. */
export function cookies(response: Response): { values: Record<string, string>; headers: string[] } {
  const headers = response.headers.getSetCookie();
  return { headers, values: Object.fromEntries(headers.map((header) => { const pair = header.split(';')[0]!; const split = pair.indexOf('='); return [pair.slice(0, split), pair.slice(split + 1)]; })) };
}
/** Runs a browser sign-in: the login redirect, the provider's approval and the callback; returns the callback response. */
export async function browserSignIn(server: RunningControlServer, idp: MockOidcProvider, claims: Record<string, unknown> = {}, change?: (login: { state: string; code: string; cookie: string }) => { state: string; code: string; cookie: string }): Promise<{ response: Response; authorization: URL }> {
  const login = await fetch(`${server.url}/auth/login/oidc`, { redirect: 'manual' });
  expect(login.status).toBe(302);
  const authorization = new URL(login.headers.get('location')!), state = authorization.searchParams.get('state')!;
  let step = { state, code: idp.approve(authorization, claims), cookie: `aiws-login=${cookies(login).values['aiws-login']}` };
  if (change) step = change(step);
  const response = await fetch(`${server.url}/auth/callback/oidc?code=${encodeURIComponent(step.code)}&state=${encodeURIComponent(step.state)}`, { redirect: 'manual', headers: step.cookie ? { cookie: step.cookie } : {} });
  return { response, authorization };
}
/** Signs a person in and returns their session cookie, CSRF token and `/api/auth/session` answer. */
export async function signedIn(server: RunningControlServer, idp: MockOidcProvider, claims: Record<string, unknown> = {}): Promise<{ cookie: string; csrf: string; session: any }> {
  const { response } = await browserSignIn(server, idp, claims);
  expect(response.status).toBe(302); expect(response.headers.get('location')).toBe('/');
  const cookie = `aiws-session=${cookies(response).values['aiws-session']}`;
  const session = await (await fetch(`${server.url}/api/auth/session`, { headers: { cookie } })).json() as any;
  return { cookie, csrf: session.csrfToken, session };
}

/** Who sends an API request: the control token (the CLI), a browser session with its CSRF token, or another bearer (an API token). */
export type Caller = 'token' | { cookie: string; csrf: string } | { bearer: string };
/** A JSON request to the API as `caller`; the reply's status and JSON. */
export async function call(server: RunningControlServer, caller: Caller, path: string, method = 'GET', body?: unknown): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = caller === 'token' ? { authorization: `Bearer ${MASTER}` } : 'bearer' in caller ? { authorization: `Bearer ${caller.bearer}` } : { cookie: caller.cookie, [CSRF_HEADER]: caller.csrf };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${server.url}/api${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}
export const status = async (request: Promise<{ status: number }>): Promise<number> => (await request).status;
/** The reply's JSON; fails the test unless the request succeeded. */
export const ok = async (request: Promise<{ status: number; body: any }>): Promise<any> => { const result = await request; expect(result.status, JSON.stringify(result.body)).toBeLessThan(300); return result.body; };

/** Reads the event stream with the given headers: `next` waits for the next message; `ended` resolves when the server closes it. */
export async function openStream(server: RunningControlServer, headers: Record<string, string>) {
  const controller = new AbortController(), response = await fetch(`${server.url}/api/events`, { headers, signal: controller.signal });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader(), decoder = new TextDecoder(), queue: string[] = [], waiting: ((text: string | undefined) => void)[] = [];
  let buffer = '', done = false;
  const ended = (async () => {
    try {
      for (;;) {
        const chunk = await reader.read(); if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let split; while ((split = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, split); buffer = buffer.slice(split + 2);
          const data = block.split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6)).join('\n');
          if (data) { const take = waiting.shift(); if (take) take(data); else queue.push(data); }
        }
      }
    } catch { /* Aborted by the test. */ }
    done = true; for (const take of waiting.splice(0)) take(undefined);
  })();
  return {
    /** The next message's raw JSON, or undefined when the stream ended. */
    next: (): Promise<string | undefined> => queue.length ? Promise.resolve(queue.shift()) : done ? Promise.resolve(undefined) : new Promise((resolve) => waiting.push(resolve)),
    ended, close: () => controller.abort(),
  };
}

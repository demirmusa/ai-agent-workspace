import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IncomingMessage } from 'node:http';
import { WebSocket } from 'ws';
import { Authentication } from '../auth/authentication.js';
import { TOKEN_ATTEMPT_LIMIT, TOKEN_AUDIT_LIMIT, TokenAttempts } from '../auth/token-attempts.js';
import { PROXY_SECRET_HEADER, proxyTrust, requestClient, trustedProxies } from '../http/request.js';
import { ControlError } from '../types.js';
import { MASTER, oidcOptions, signInTestKit } from './helpers/sign-in.js';

const { temporary, provider, boot } = signInTestKit();
const request = (remoteAddress: string, headers: Record<string, string> = {}): IncomingMessage => ({ headers, socket: { remoteAddress } }) as unknown as IncomingMessage;
const remote = { address: '203.0.113.9', local: false }, local = { address: '127.0.0.1', local: true };
const MINUTE = 60_000;
/**
 * Stops the clock before a service starts (it keeps the Date.now it finds then): a refusal is measured from the wrong
 * token that caused it, so a clock that moved before the next request would shorten the Retry-After the test expects.
 */
const stopClock = (): void => { vi.useFakeTimers({ toFake: ['Date'] }); };
afterEach(() => { vi.useRealTimers(); });

describe('the client of a request', () => {
  it('is the socket peer unless a trusted proxy forwarded the request; only a direct loopback peer is local', () => {
    expect(requestClient(request('::ffff:203.0.113.9'))).toEqual(remote);
    expect(requestClient(request('127.0.0.1'))).toEqual(local);
    expect(requestClient(request('::1'))).toEqual({ address: '::1', local: true });
    // A proxy on this computer that is not trusted: its clients share its address and are not local.
    expect(requestClient(request('127.0.0.1', { 'x-forwarded-for': '198.51.100.4' }))).toEqual({ address: '127.0.0.1', local: false });
    // An untrusted peer cannot name another address.
    expect(requestClient(request('203.0.113.9', { 'x-forwarded-for': '198.51.100.4' }), { addresses: trustedProxies('10.0.0.0/8') })).toEqual(remote);
    const proxies = { addresses: trustedProxies('10.0.0.0/8, 127.0.0.1')! };
    // The right-most hop the trusted proxies did not add is the client: a forged hop to its left does not count.
    expect(requestClient(request('10.1.2.3', { 'x-forwarded-for': '127.0.0.1, 198.51.100.4, 10.9.9.9' }), proxies)).toEqual({ address: '198.51.100.4', local: false });
    expect(requestClient(request('::ffff:10.1.2.3', { 'x-forwarded-for': '[2001:db8::7]:443' }), proxies)).toEqual({ address: '2001:db8::7', local: false });
    expect(requestClient(request('10.1.2.3', { 'x-forwarded-for': '203.0.113.9:5123' }), proxies)).toEqual(remote);
    // A forwarded loopback address is never local, and a trusted peer without the header is the client itself.
    expect(requestClient(request('10.1.2.3', { 'x-forwarded-for': '127.0.0.1' }), proxies)).toEqual({ address: '127.0.0.1', local: false });
    expect(requestClient(request('10.1.2.3'), proxies)).toEqual({ address: '10.1.2.3', local: false });
    expect(requestClient(request('127.0.0.1'), proxies)).toEqual(local);
  });
  it('believes the separate UI server wherever it runs when it sends the shared proxy secret, and only then', () => {
    const secret = 'proxy-secret-for-tests-0123456789abcdef', trust = { secret };
    // The UI server names its client alone, from any pod address.
    expect(requestClient(request('10.244.3.7', { 'x-forwarded-for': '198.51.100.4', [PROXY_SECRET_HEADER]: secret }), trust)).toEqual({ address: '198.51.100.4', local: false });
    expect(requestClient(request('127.0.0.1', { 'x-forwarded-for': '127.0.0.1', [PROXY_SECRET_HEADER]: secret }), trust)).toEqual({ address: '127.0.0.1', local: false });
    // A wrong or missing secret is an ordinary peer; a service without a secret believes no header.
    expect(requestClient(request('203.0.113.9', { 'x-forwarded-for': '198.51.100.4', [PROXY_SECRET_HEADER]: `${secret}x` }), trust)).toEqual(remote);
    expect(requestClient(request('203.0.113.9', { 'x-forwarded-for': '198.51.100.4' }), trust)).toEqual(remote);
    expect(requestClient(request('203.0.113.9', { 'x-forwarded-for': '198.51.100.4', [PROXY_SECRET_HEADER]: secret }))).toEqual(remote);
    // Behind trusted proxies of its own the secret's hop is skipped like theirs.
    expect(requestClient(request('10.1.2.3', { 'x-forwarded-for': '198.51.100.4, 10.9.9.9', [PROXY_SECRET_HEADER]: secret }), { ...trust, addresses: trustedProxies('10.0.0.0/8') })).toEqual({ address: '198.51.100.4', local: false });
    expect(proxyTrust({ AIWS_CONTROL_PROXY_SECRET: ` ${secret} ` }).secret).toBe(secret);
    expect(proxyTrust({}).secret).toBeUndefined();
    expect(() => proxyTrust({ AIWS_CONTROL_PROXY_SECRET: 'short' })).toThrow(/at least 32/);
  });
  it('reads the trusted proxies as addresses and CIDR ranges and refuses anything else', () => {
    expect(trustedProxies(undefined)).toBeUndefined(); expect(trustedProxies(' ')).toBeUndefined();
    expect(trustedProxies('10.0.0.0/8 fd00::/8,192.0.2.1')!.check('fd00::1', 'ipv6')).toBe(true);
    for (const wrong of ['proxy.example.com', '10.0.0.0/33', '10.0.0.0/x', '10.0.0.0/8/1', 'fd00::/129']) expect(() => trustedProxies(wrong)).toThrow(/AIWS_CONTROL_TRUSTED_PROXIES/);
  });
});

describe('wrong token attempts', () => {
  it('refuse an address after ten wrong tokens for a minute, doubling up to fifteen minutes, until it is quiet', () => {
    let now = 1_000_000;
    const attempts = new TokenAttempts(() => now);
    for (let index = 1; index < TOKEN_ATTEMPT_LIMIT; index++) expect(attempts.fail(remote)).toEqual({ count: index, refusedMs: 0, audit: 'record' });
    expect(attempts.retryAfter(remote)).toBe(0);
    expect(attempts.fail(remote)).toEqual({ count: TOKEN_ATTEMPT_LIMIT, refusedMs: MINUTE, audit: 'record' });
    expect(attempts.retryAfter(remote)).toBe(MINUTE);
    // Another address is not affected.
    expect(attempts.retryAfter({ address: '198.51.100.4', local: false })).toBe(0);
    now += MINUTE; expect(attempts.retryAfter(remote)).toBe(0);
    // After a refusal every wrong token refuses again, twice as long, up to fifteen minutes.
    const refusals = [2, 4, 8, 15, 15].map(() => { const { refusedMs } = attempts.fail(remote); now += refusedMs; return refusedMs / MINUTE; });
    expect(refusals).toEqual([2, 4, 8, 15, 15]);
    // Fifteen quiet minutes after the last refusal ended start over.
    now += 15 * MINUTE;
    expect(attempts.fail(remote)).toEqual({ count: 1, refusedMs: 0, audit: 'record' });
  });
  it('count an IPv6 client by its /64 network, so rotating addresses within it does not give new guesses', () => {
    const attempts = new TokenAttempts(() => 1_000_000);
    const v6 = (address: string) => ({ address, local: false });
    for (let index = 1; index < TOKEN_ATTEMPT_LIMIT; index++) attempts.fail(v6(`2001:db8:0:1::${index.toString(16)}`));
    // Written in full, with leading zeros, or with a zone: still the same network.
    expect(attempts.fail(v6('2001:0db8:0000:0001:ffff:ffff:ffff:ffff')).refusedMs).toBe(MINUTE);
    for (const address of ['2001:db8:0:1:1234::5', '2001:DB8::1:0:0:0:9', '2001:db8:0:1::7%eth0', '2001:db8:0:1::192.0.2.1']) expect(attempts.retryAfter(v6(address))).toBe(MINUTE);
    // The next network and IPv4 addresses are other clients.
    for (const address of ['2001:db8:0:2::1', '2001:db8::1', '192.0.2.1']) expect(attempts.retryAfter(v6(address))).toBe(0);
  });
  it('record at most a fixed number of failures of all clients per window, then one summary, while counting goes on', () => {
    let now = 1_000_000;
    const attempts = new TokenAttempts(() => now);
    const audits = Array.from({ length: TOKEN_AUDIT_LIMIT + 20 }, (_, index) => attempts.fail({ address: `198.51.100.${index % 250}`, local: false }).audit);
    expect(audits.slice(0, TOKEN_AUDIT_LIMIT)).toEqual(Array(TOKEN_AUDIT_LIMIT).fill('record'));
    expect(audits[TOKEN_AUDIT_LIMIT]).toEqual({ until: 1_000_000 + 15 * MINUTE });
    expect(new Set(audits.slice(TOKEN_AUDIT_LIMIT + 1))).toEqual(new Set(['none']));
    // A client still gets refused after its own ten wrong tokens, unrecorded.
    const client = { address: '203.0.113.50', local: false };
    for (let index = 0; index < TOKEN_ATTEMPT_LIMIT - 1; index++) attempts.fail(client);
    expect(attempts.fail(client)).toEqual({ count: TOKEN_ATTEMPT_LIMIT, refusedMs: MINUTE, audit: 'none' });
    // A new window records again.
    now += 15 * MINUTE;
    expect(attempts.fail({ address: '203.0.113.51', local: false }).audit).toBe('record');
  });
  it('never refuse a request straight from this computer, and keep it apart from a proxy on the same address', () => {
    const attempts = new TokenAttempts(() => 1_000_000);
    for (let index = 0; index < 3 * TOKEN_ATTEMPT_LIMIT; index++) expect(attempts.fail(local).refusedMs).toBe(0);
    expect(attempts.fail(local).count).toBe(TOKEN_ATTEMPT_LIMIT + 1);
    expect(attempts.retryAfter(local)).toBe(0);
    expect(attempts.retryAfter({ address: '127.0.0.1', local: false })).toBe(0);
  });
});

describe('wrong tokens at the service', () => {
  it('counts wrong bearers per address, answers 429 with Retry-After before comparing, and audits a bounded number of records', () => {
    let now = 5_000_000;
    const records: Array<{ type: string; message: string; data?: Record<string, unknown> }> = [];
    const auth = new Authentication(undefined, { directory: temporary(), controlToken: MASTER, codeHost: () => undefined, audit: (type, message, data) => { records.push({ type, message, ...(data ? { data } : {}) }); }, now: () => now });
    const from = request('203.0.113.9');
    const status = (credential: string | undefined, sender = from): number | string => {
      try { return auth.authenticate(sender, 'GET', credential).kind; } catch (error) { return (error as ControlError).statusCode; }
    };
    // A request without a token is not a wrong token: a browser that opens the page has none yet.
    for (let index = 0; index < 20; index++) expect(status(undefined)).toBe(401);
    expect(records).toEqual([]);
    for (let index = 0; index < TOKEN_ATTEMPT_LIMIT; index++) expect(status(`wrong-${index}`)).toBe(401);
    expect(status(MASTER)).toBe(429);
    try { auth.authenticate(from, 'GET', MASTER); } catch (error) { expect((error as ControlError).headers).toEqual({ 'Retry-After': '60' }); expect((error as ControlError).message).toMatch(/Try again in 60 seconds/); }
    // The desktop app and another address keep working.
    expect(status(MASTER, request('127.0.0.1'))).toBe('control-token');
    expect(status(MASTER, request('198.51.100.4'))).toBe('control-token');
    // Refused requests are not compared or recorded; ten failures and one refusal were.
    for (let index = 0; index < 50; index++) expect(status('wrong')).toBe(429);
    expect(records.filter((record) => record.type === 'auth.token-failed')).toHaveLength(TOKEN_ATTEMPT_LIMIT - 1);
    expect(records.filter((record) => record.type === 'auth.token-blocked')).toEqual([{ type: 'auth.token-blocked', message: '203.0.113.9 is refused for 60 seconds after too many wrong tokens.', data: { address: '203.0.113.9', via: 'bearer', failures: TOKEN_ATTEMPT_LIMIT, seconds: 60 } }]);
    expect(records[0]).toEqual({ type: 'auth.token-failed', message: 'A wrong token was sent with an API request from 203.0.113.9.', data: { address: '203.0.113.9', via: 'bearer', failures: 1 } });
    expect(JSON.stringify(records)).not.toContain('wrong-');
    now += MINUTE;
    expect(status(MASTER)).toBe('control-token');
  });
  it('counts an IPv6 client by its /64 and writes one summary instead of more records when many clients guess at once', () => {
    const records: Array<{ type: string; message: string; data?: Record<string, unknown> }> = [];
    const auth = new Authentication(undefined, { directory: temporary(), controlToken: MASTER, codeHost: () => undefined, audit: (type, message, data) => { records.push({ type, message, ...(data ? { data } : {}) }); }, now: () => 5_000_000 });
    const status = (credential: string, sender: IncomingMessage): number | string => {
      try { return auth.authenticate(sender, 'GET', credential).kind; } catch (error) { return (error as ControlError).statusCode; }
    };
    // Rotating addresses within one /64 gives no new guesses and no new records.
    const rotated = Array.from({ length: 3 * TOKEN_ATTEMPT_LIMIT }, (_, index) => status('wrong', request(`2001:db8:ffff:1::${(index + 1).toString(16)}`)));
    expect(rotated).toEqual([...Array(TOKEN_ATTEMPT_LIMIT).fill(401), ...Array(2 * TOKEN_ATTEMPT_LIMIT).fill(429)]);
    expect(records.map((record) => record.type)).toEqual([...Array(TOKEN_ATTEMPT_LIMIT - 1).fill('auth.token-failed'), 'auth.token-blocked']);
    // Many networks, each within its own limit: the records stop at the global limit, with one summary.
    for (let index = 0; index < 2 * TOKEN_AUDIT_LIMIT; index++) expect(status('wrong', request(`2001:db8:${index.toString(16)}::1`))).toBe(401);
    expect(records).toHaveLength(TOKEN_AUDIT_LIMIT + 1);
    const until = new Date(5_000_000 + 15 * MINUTE).toISOString();
    expect(records.at(-1)).toEqual({ type: 'auth.token-flood', message: `More than ${TOKEN_AUDIT_LIMIT} wrong tokens were recorded in fifteen minutes. Until ${until} wrong tokens are still counted and refused, but not recorded.`, data: { limit: TOKEN_AUDIT_LIMIT, until } });
    // The control token still works for everyone not refused.
    expect(status(MASTER, request('2001:db8:ffff:2::1'))).toBe('control-token');
  });
  it('counts wrong tokens of the voice relay and refuses its upgrade with 429 and Retry-After', async () => {
    vi.stubEnv('AIWS_CONTROL_TRUSTED_PROXIES', '127.0.0.1');
    stopClock(); const { server } = await boot(null, MASTER);
    const upgrade = (token: string): Promise<{ status: number; retryAfter?: string }> => new Promise((resolve) => {
      const socket = new WebSocket(`${server.url.replace('http', 'ws')}/api/voice?provider=claude&token=${token}`, { headers: { 'x-forwarded-for': '203.0.113.6' } });
      socket.on('unexpected-response', (upgradeRequest, response) => { resolve({ status: response.statusCode ?? 0, ...(response.headers['retry-after'] ? { retryAfter: response.headers['retry-after'] } : {}) }); upgradeRequest.destroy(); });
      socket.on('open', () => { socket.close(); resolve({ status: 101 }); });
      socket.on('error', () => undefined);
    });
    for (let index = 0; index < TOKEN_ATTEMPT_LIMIT; index++) expect(await upgrade(`wrong-${index}`)).toEqual({ status: 401 });
    expect(await upgrade(MASTER)).toEqual({ status: 429, retryAfter: '60' });
    const records = server.service.auditLog.query({ categories: ['auth'] }, 100).items;
    expect(records.filter((item) => item.type === 'auth.token-failed')).toHaveLength(TOKEN_ATTEMPT_LIMIT - 1);
    expect(records.find((item) => item.type === 'auth.token-blocked')).toMatchObject({ data: { address: '203.0.113.6', via: 'bearer', failures: TOKEN_ATTEMPT_LIMIT } });
  });
  it('limits wrong bearers and sign-in tokens through a trusted proxy and records them in the audit log', async () => {
    vi.stubEnv('AIWS_CONTROL_TRUSTED_PROXIES', '127.0.0.1');
    stopClock(); const { server } = await boot(null, MASTER);
    const get = (token: string, forwardedFor?: string) => fetch(`${server.url}/api/state`, { headers: { authorization: `Bearer ${token}`, ...(forwardedFor ? { 'x-forwarded-for': forwardedFor } : {}) } });
    for (let index = 0; index < TOKEN_ATTEMPT_LIMIT; index++) expect((await get(`wrong-${index}`, '203.0.113.7')).status).toBe(401);
    const refused = await get(MASTER, '203.0.113.7');
    expect(refused.status).toBe(429); expect(refused.headers.get('retry-after')).toBe('60');
    expect(await refused.json()).toEqual({ error: 'Too many wrong tokens. Try again in 60 seconds.' });
    // A forged hop in front of the proxy's own does not escape the limit; other clients and the local desktop are not refused.
    expect((await get(MASTER, '198.51.100.1, 203.0.113.7')).status).toBe(429);
    expect((await get(MASTER, '198.51.100.1')).status).toBe(200);
    expect((await get(MASTER)).status).toBe(200);
    // The event stream's query token counts the same way.
    expect((await fetch(`${server.url}/api/events?token=wrong`, { headers: { 'x-forwarded-for': '203.0.113.7' } })).status).toBe(429);
    const audit = await (await fetch(`${server.url}/api/audit?category=auth`, { headers: { authorization: `Bearer ${MASTER}` } })).json() as { items: Array<{ type: string; source: string; actor: { kind: string }; data?: Record<string, unknown> }> };
    expect(audit.items.filter((item) => item.type === 'auth.token-failed')).toHaveLength(TOKEN_ATTEMPT_LIMIT - 1);
    expect(audit.items.find((item) => item.type === 'auth.token-blocked')).toMatchObject({ source: 'api', actor: { kind: 'anonymous' }, data: { address: '203.0.113.7', via: 'bearer', failures: TOKEN_ATTEMPT_LIMIT, seconds: 60 } });
    expect(JSON.stringify(audit)).not.toContain('wrong-');
  });
  it('counts guesses of API tokens at the public session route and sign-in tokens against the same address', async () => {
    vi.stubEnv('AIWS_CONTROL_TRUSTED_PROXIES', '127.0.0.1');
    stopClock(); const idp = await provider(), { server } = await boot(oidcOptions(idp), MASTER);
    const headers = { 'x-forwarded-for': '203.0.113.8' };
    const session = (token: string) => fetch(`${server.url}/api/auth/session`, { headers: { ...headers, authorization: `Bearer ${token}` } });
    const signIn = (token: string) => fetch(`${server.url}/api/auth/token`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
    for (let index = 0; index < 5; index++) expect((await session(`aiws_pat_${'x'.repeat(40)}${index}`)).status).toBe(200);
    // Any other wrong bearer counts there too, as on every other route; the control token does not.
    expect((await session('not-an-api-token')).status).toBe(200);
    const answer = await session(MASTER);
    expect(answer.status).toBe(200); expect(await answer.json()).toMatchObject({ mode: 'sign-in', user: null });
    for (let index = 0; index < 4; index++) expect((await signIn(`wrong-${index}`)).status).toBe(401);
    expect((await signIn('wrong')).status).toBe(429);
    expect((await session(`aiws_pat_${'y'.repeat(40)}`)).status).toBe(429);
    expect((await session('not-an-api-token')).status).toBe(429);
    const records = server.service.auditLog.query({ categories: ['auth'] }, 100).items;
    expect(records.filter((item) => item.type === 'auth.token-failed').map((item) => item.data?.via).sort()).toEqual([...Array(6).fill('bearer'), ...Array(3).fill('sign-in')]);
    expect(records.filter((item) => item.type === 'auth.token-blocked').map((item) => item.data?.via)).toEqual(['sign-in']);
  });
});

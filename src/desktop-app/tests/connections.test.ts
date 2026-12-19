import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('electron', () => ({ session: {} }));
const { ConnectionError, DesktopConnections, LOCAL_CONNECTION, connectionUrl } = await import('../connections.js');
const { applyConnection, testConnection } = await import('../connection-session.js');

/** safeStorage stand-in: a reversible transformation, so the file never holds the plain token. */
const storage = (available = true) => ({
  isEncryptionAvailable: vi.fn(() => available),
  encryptString: vi.fn((value: string) => Buffer.from(`sealed:${[...value].reverse().join('')}`)),
  decryptString: vi.fn((value: Buffer) => { const text = value.toString(); if (!text.startsWith('sealed:')) throw new Error('Cannot decrypt'); return [...text.slice(7)].reverse().join(''); }),
});
const code = async (work: Promise<unknown> | (() => unknown)): Promise<string | undefined> => {
  try { await (typeof work === 'function' ? work() : work); return undefined; } catch (error) { return error instanceof ConnectionError ? error.code : `unexpected: ${String(error)}`; }
};

describe('desktop connections store', () => {
  let directory: string, file: string;
  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'aiws-connections-')); file = join(directory, 'desktop-connections.json'); });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  it('stores a connection with its token encrypted, never lists the token, and reads it back after a restart', async () => {
    const store = new DesktopConnections(storage(), file, {});
    await store.load();
    expect(store.target()).toEqual({ kind: 'local' });
    const saved = await store.save({ name: ' Cluster ', url: 'https://aiws.example.test/', token: 'aiws_pat_secret-token' });
    expect(saved).toEqual({ id: expect.any(String), name: 'Cluster', url: 'https://aiws.example.test', hasToken: true, allowInsecureHttp: false });
    const disk = await readFile(file, 'utf8');
    expect(disk).not.toContain('aiws_pat_secret-token');
    expect(JSON.parse(disk).connections[0].token).toBe(Buffer.from('sealed:nekot-terces_tap_swia').toString('base64'));
    expect(JSON.stringify(store.list())).not.toContain('secret');
    await store.use(saved.id);
    const reopened = new DesktopConnections(storage(), file, {});
    await reopened.load();
    expect(reopened.list()).toMatchObject({ active: saved.id, encryption: true, connections: [{ id: saved.id, hasToken: true }] });
    expect(reopened.target()).toMatchObject({ kind: 'remote', source: 'saved', id: saved.id, name: 'Cluster', token: 'aiws_pat_secret-token' });
    expect((reopened.target() as { url: URL }).url.href).toBe('https://aiws.example.test/');
  });

  it('allows plain http only on loopback (a port-forward) or with an explicit opt-in', async () => {
    for (const url of ['http://127.0.0.1:14317', 'http://localhost:14317/', 'http://[::1]:14317']) expect(connectionUrl(url).protocol).toBe('http:');
    expect(await code(() => connectionUrl('http://aiws.example.test'))).toBe('insecure-http');
    expect(await code(() => connectionUrl('http://10.0.0.5:4317'))).toBe('insecure-http');
    expect(connectionUrl('http://aiws.example.test', true).hostname).toBe('aiws.example.test');
    for (const url of ['file:///etc/passwd', 'https://user:pass@aiws.example.test', 'https://aiws.example.test/?token=x', 'https://aiws.example.test/#x', 'not a url', '', 42]) {
      expect(await code(() => connectionUrl(url))).toBe('invalid-url');
    }
    const store = new DesktopConnections(storage(), file, {});
    await store.load();
    expect(await code(store.save({ name: 'LAN', url: 'http://aiws.lan:4317', token: 'aiws_pat_x' }))).toBe('insecure-http');
    const insecure = await store.save({ name: 'LAN', url: 'http://aiws.lan:4317', allowInsecureHttp: true });
    expect(insecure.allowInsecureHttp).toBe(true);
    // The opt-in means nothing for https or loopback and is not stored there.
    expect((await store.save({ name: 'Forward', url: 'http://127.0.0.1:14317', allowInsecureHttp: true })).allowInsecureHttp).toBe(false);
  });

  it('validates the name, token and trusted certificate', async () => {
    const store = new DesktopConnections(storage(), file, {});
    await store.load();
    expect(await code(store.save({ name: '  ', url: 'https://a.example.test' }))).toBe('invalid-name');
    expect(await code(store.save({ name: 'x'.repeat(81), url: 'https://a.example.test' }))).toBe('invalid-name');
    expect(await code(store.save({ name: 'A', url: 'https://a.example.test', token: 'two words' }))).toBe('invalid-token');
    expect(await code(store.save({ name: 'A', url: 'https://a.example.test', token: 'line\r\nInjected: 1' }))).toBe('invalid-token');
    expect(await code(store.save({ name: 'A', url: 'https://a.example.test', certificateFingerprint: 'sha1/abc' }))).toBe('invalid-fingerprint');
    const pin = `sha256/${'A'.repeat(43)}=`;
    expect(await code(store.save({ name: 'A', url: 'http://127.0.0.1:14317', certificateFingerprint: pin }))).toBe('invalid-fingerprint');
    expect((await store.save({ name: 'A', url: 'https://minikube.test', certificateFingerprint: pin })).certificateFingerprint).toBe(pin);
    expect(await code(store.save({ id: 'missing', name: 'A', url: 'https://a.example.test' }))).toBe('not-found');
    expect(store.validate({ name: ' B ', url: 'https://b.example.test/aiws' })).toEqual({ name: 'B', url: 'https://b.example.test/aiws' });
    expect(store.list().connections).toHaveLength(1);
  });

  it('refuses to store a token without secure storage but saves the connection without one', async () => {
    const store = new DesktopConnections(storage(false), file, {});
    await store.load();
    expect(store.list().encryption).toBe(false);
    expect(await code(store.save({ name: 'A', url: 'https://a.example.test', token: 'aiws_pat_x' }))).toBe('encryption-unavailable');
    expect((await store.save({ name: 'A', url: 'https://a.example.test' })).hasToken).toBe(false);
  });

  it('treats Linux basic_text storage, whose key is built in, as no secure storage', async () => {
    const backend = (name: string | (() => string)) => Object.assign(storage(), { getSelectedStorageBackend: vi.fn(typeof name === 'function' ? name : () => name) });
    const plain = new DesktopConnections(backend('basic_text'), file, {});
    await plain.load();
    expect(plain.list().encryption).toBe(false);
    expect(await code(plain.save({ name: 'A', url: 'https://a.example.test', token: 'aiws_pat_x' }))).toBe('encryption-unavailable');
    expect((await plain.save({ name: 'A', url: 'https://a.example.test' })).hasToken).toBe(false);
    // A keyring, and a platform that reports no backend (the call fails or is absent), keep the key store.
    expect(new DesktopConnections(backend('gnome_libsecret'), file, {}).list().encryption).toBe(true);
    expect(new DesktopConnections(backend(() => { throw new Error('Linux only'); }), file, {}).list().encryption).toBe(true);
    expect(new DesktopConnections(storage(), file, {}).list().encryption).toBe(true);
  });

  it('knows the addresses saved here, by origin, for tests that need no confirmation', async () => {
    const store = new DesktopConnections(storage(), file, { AIWS_CONTROL_URL: 'https://env.example.test' });
    await store.load();
    await store.save({ name: 'A', url: 'https://a.example.test/aiws' });
    expect(store.known(new URL('https://a.example.test/'))).toBe(true);
    expect(store.known(new URL('https://env.example.test/x'))).toBe(true);
    expect(store.known(new URL('https://a.example.test:8443/'))).toBe(false);
    expect(store.known(new URL('http://192.168.1.1/'))).toBe(false);
  });

  it('binds a token to its origin: a changed address drops it, a token is cleared on request, a test never sends it elsewhere', async () => {
    const store = new DesktopConnections(storage(), file, {});
    await store.load();
    const { id } = await store.save({ name: 'A', url: 'https://a.example.test', token: 'aiws_pat_a' });
    expect(store.probe({ id, url: 'https://a.example.test/' }).token).toBe('aiws_pat_a');
    expect(store.probe({ id, url: 'https://evil.example.test' }).token).toBeUndefined();
    expect(store.probe({ id, url: 'https://a.example.test', token: 'aiws_pat_typed' }).token).toBe('aiws_pat_typed');
    expect((await store.save({ id, name: 'A', url: 'https://a.example.test/aiws' })).hasToken).toBe(true);
    expect((await store.save({ id, name: 'A', url: 'https://b.example.test' })).hasToken).toBe(false);
    await store.save({ id, name: 'A', url: 'https://b.example.test', token: 'aiws_pat_b' });
    expect((await store.save({ id, name: 'A', url: 'https://b.example.test', clearToken: true })).hasToken).toBe(false);
  });

  it('switches and removes connections; removing the active one returns to this computer', async () => {
    const store = new DesktopConnections(storage(), file, {});
    await store.load();
    const first = await store.save({ name: 'First', url: 'https://first.example.test' });
    const second = await store.save({ name: 'Second', url: 'http://127.0.0.1:14317' });
    await store.use(second.id);
    expect(store.target()).toMatchObject({ kind: 'remote', id: second.id });
    expect(await code(store.use('missing'))).toBe('not-found');
    await store.remove(first.id);
    expect(store.list().active).toBe(second.id);
    await store.remove(second.id);
    expect(store.list()).toMatchObject({ active: LOCAL_CONNECTION, connections: [] });
    expect(store.target()).toEqual({ kind: 'local' });
    expect(await code(store.remove(second.id))).toBe('not-found');
    expect(store.name(first.id)).toBeUndefined();
  });

  it('falls back to this computer for a damaged file, an unknown active id or a token this computer cannot decrypt', async () => {
    await writeFile(file, '{ not json');
    const damaged = new DesktopConnections(storage(), file, {});
    await damaged.load();
    expect(damaged.target()).toEqual({ kind: 'local' });
    await writeFile(file, JSON.stringify({ version: 1, active: 'gone', connections: [{ id: 'c1', name: 'Copied', url: 'https://c.example.test', token: Buffer.from('other machine').toString('base64') }, { id: 7 }] }));
    const copied = new DesktopConnections(storage(), file, {});
    await copied.load();
    expect(copied.list()).toMatchObject({ active: LOCAL_CONNECTION, connections: [{ id: 'c1' }] });
    await copied.use('c1');
    expect(copied.target()).toMatchObject({ kind: 'remote', id: 'c1' });
    expect((copied.target() as { token?: string }).token).toBeUndefined();
  });

  it('lets AIWS_CONTROL_URL and AIWS_CONTROL_TOKEN win over the saved connections and shows that state', async () => {
    const saved = new DesktopConnections(storage(), file, {});
    await saved.load();
    const { id } = await saved.save({ name: 'Saved', url: 'https://saved.example.test' });
    await saved.use(id);
    const env = { AIWS_CONTROL_URL: 'https://env.example.test', AIWS_CONTROL_TOKEN: ' aiws_pat_env ' };
    const store = new DesktopConnections(storage(), file, env);
    await store.load();
    expect(store.overridden()).toBe(true);
    expect(store.target()).toMatchObject({ kind: 'remote', source: 'environment', token: 'aiws_pat_env' });
    expect(store.list()).toMatchObject({ active: id, environment: { url: 'https://env.example.test', hasToken: true } });
    expect(JSON.stringify(store.list())).not.toContain('aiws_pat_env');
    expect(await code(store.use(LOCAL_CONNECTION))).toBe('environment-override');
    // The environment keeps its earlier rule: http to another computer only without a token.
    expect(new DesktopConnections(storage(), file, { AIWS_CONTROL_URL: 'http://env.example.test' }).target()).toMatchObject({ kind: 'remote', source: 'environment' });
    expect(() => new DesktopConnections(storage(), file, { AIWS_CONTROL_URL: 'http://env.example.test', AIWS_CONTROL_TOKEN: 't' }).target()).toThrow(/https/);
    expect(() => new DesktopConnections(storage(), file, { AIWS_CONTROL_URL: 'file:///tmp/page.html' }).target()).toThrow(/HTTP\(S\)/);
  });
});

describe('desktop connection session', () => {
  const certificate = { fingerprint: `sha256/${'B'.repeat(43)}=`, subjectName: 'minikube', issuerName: 'minikubeCA', validExpiry: 1_900_000_000 };
  const session = () => ({ setCertificateVerifyProc: vi.fn(), webRequest: { onBeforeSendHeaders: vi.fn() } });
  const verify = (proc: any, request: Record<string, unknown>) => { let result: number | undefined; proc({ hostname: 'minikube.test', certificate, verificationResult: 'net::ERR_CERT_AUTHORITY_INVALID', ...request }, (value: number) => { result = value; }); return result; };

  it('adds the token for the active origin only and trusts a pinned certificate for its host only', () => {
    const ses = session();
    applyConnection(ses as any, { kind: 'remote', source: 'saved', name: 'Mini', url: new URL('https://minikube.test'), token: 'aiws_pat_x', certificateFingerprint: certificate.fingerprint });
    const [, handler] = ses.webRequest.onBeforeSendHeaders.mock.calls[0]!;
    const headers = (url: string) => { let sent: any; handler({ url, requestHeaders: {} }, (result: any) => { sent = result.requestHeaders; }); return sent; };
    expect(headers('https://minikube.test/api/state')).toEqual({ Authorization: 'Bearer aiws_pat_x' });
    expect(headers('https://minikube.test.evil.test/')).toEqual({});
    const proc = ses.setCertificateVerifyProc.mock.calls[0]![0];
    expect(verify(proc, {})).toBe(0);
    expect(verify(proc, { hostname: 'other.test' })).toBe(-3);
    expect(verify(proc, { certificate: { ...certificate, fingerprint: 'sha256/other' } })).toBe(-3);
    expect(verify(proc, { verificationResult: 'net::OK' })).toBe(-3);
    // Back to this computer: the listener and the verifier are removed.
    applyConnection(ses as any, { kind: 'local' });
    expect(ses.webRequest.onBeforeSendHeaders).toHaveBeenLastCalledWith(null);
    expect(ses.setCertificateVerifyProc).toHaveBeenLastCalledWith(null);
    // A session that never had them is left alone.
    const untouched = session(); applyConnection(untouched as any, { kind: 'local' });
    expect(untouched.webRequest.onBeforeSendHeaders).not.toHaveBeenCalled(); expect(untouched.setCertificateVerifyProc).not.toHaveBeenCalled();
  });

  it('tests a service: AIWS or not, with its UI or not, token accepted, sign-in needs a personal token, and a rejected certificate with its fingerprint', async () => {
    const answers = (routes: Record<string, { status: number; body?: unknown } | Error>) => {
      const ses: any = { setCertificateVerifyProc: vi.fn(), fetch: vi.fn(async (url: string, options: any) => {
        ses.requests.push({ url, authorization: options.headers.Authorization, redirect: options.redirect });
        const answer = routes[new URL(url).pathname];
        if (!answer) throw new Error('net::ERR_CONNECTION_REFUSED');
        if (answer instanceof Error) { verify(ses.setCertificateVerifyProc.mock.calls[0][0], {}); throw answer; }
        return { status: answer.status, json: async () => answer.body };
      }), requests: [] as any[] };
      return ses;
    };
    const run = (ses: any, probe: Record<string, unknown>) => testConnection({ url: new URL('https://minikube.test'), ...probe } as any, () => ses);
    const health = { status: 200, body: { ok: true, service: 'aiws-control' } }, page = { status: 200 };

    const token = answers({ '/api/health': health, '/': page, '/api/auth/session': { status: 200, body: { mode: 'token' } }, '/api/task-draft': { status: 401 } });
    await expect(run(token, { token: 'wrong' })).resolves.toEqual({ ok: false, reason: 'unauthorized' });
    expect(token.requests.map((item: any) => [item.url, item.authorization, item.redirect])).toEqual([
      ['https://minikube.test/api/health', 'Bearer wrong', 'manual'], ['https://minikube.test/', 'Bearer wrong', 'manual'], ['https://minikube.test/api/auth/session', 'Bearer wrong', 'manual'], ['https://minikube.test/api/task-draft', 'Bearer wrong', 'manual']]);
    await expect(run(answers({ '/api/health': health, '/': page, '/api/auth/session': { status: 200, body: { mode: 'token' } } }), {})).resolves.toEqual({ ok: false, reason: 'token-required' });
    await expect(run(answers({ '/api/health': health, '/': page, '/api/auth/session': { status: 200, body: { mode: 'token' } }, '/api/task-draft': { status: 200 } }), { token: 'right' })).resolves.toEqual({ ok: true, mode: 'token' });
    await expect(run(answers({ '/api/health': health, '/': page, '/api/auth/session': { status: 200, body: { mode: 'sign-in', user: { name: 'Ada' } } } }), { token: 'aiws_pat_ada' })).resolves.toEqual({ ok: true, mode: 'sign-in', user: 'Ada' });
    await expect(run(answers({ '/api/health': health, '/': page, '/api/auth/session': { status: 200, body: { mode: 'sign-in', user: null } } }), {})).resolves.toEqual({ ok: false, reason: 'sign-in-required' });
    await expect(run(answers({ '/api/health': { status: 200, body: '<html>' } }), {})).resolves.toEqual({ ok: false, reason: 'not-aiws', status: 200 });
    // A service without its UI (AIWS_CONTROL_UI=off, chart ui.mode=none) answers its API but not the page the windows load.
    await expect(run(answers({ '/api/health': health, '/': { status: 404, body: { error: 'This service runs without its UI' } }, '/api/auth/session': { status: 200, body: { mode: 'local' } } }), {})).resolves.toEqual({ ok: false, reason: 'no-ui' });
    // Only a 404 means no UI: a proxy that redirects the page or puts its own sign-in in front of it still connects.
    for (const status of [302, 401]) {
      await expect(run(answers({ '/api/health': health, '/': { status }, '/api/auth/session': { status: 200, body: { mode: 'local' } } }), {})).resolves.toEqual({ ok: true, mode: 'local' });
    }
    await expect(run(answers({}), {})).resolves.toMatchObject({ ok: false, reason: 'unreachable', message: 'net::ERR_CONNECTION_REFUSED' });
    await expect(run(answers({ '/api/health': new Error('net::ERR_CERT_AUTHORITY_INVALID') }), {})).resolves.toEqual({ ok: false, reason: 'certificate',
      certificate: { fingerprint: certificate.fingerprint, subject: 'minikube', issuer: 'minikubeCA', validUntil: new Date(1_900_000_000_000).toISOString() } });
    // A trusted fingerprint is accepted by the test's own verifier.
    const pinned = answers({ '/api/health': health, '/': page, '/api/auth/session': { status: 200, body: { mode: 'local' } } });
    await expect(run(pinned, { certificateFingerprint: certificate.fingerprint })).resolves.toEqual({ ok: true, mode: 'local' });
    expect(verify(pinned.setCertificateVerifyProc.mock.calls[0][0], {})).toBe(0);
    expect(pinned.setCertificateVerifyProc).toHaveBeenLastCalledWith(null);
  });
});

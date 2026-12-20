import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect as netConnect, createServer as createNetServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectKubernetes } from '../execution-backends/kubernetes-client.js';
import { kubernetesTarget, loadKubeConfig, parseKubeConfig } from '../execution-backends/kubernetes-config.js';

const roots: string[] = [], servers: Array<{ close(): unknown }> = [];
afterEach(() => {
  vi.useRealTimers(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) server.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const folder = (): string => { const root = mkdtempSync(join(tmpdir(), 'aiws-k8s-client-')); roots.push(root); return root; };
const listen = async <T extends Server | ReturnType<typeof createNetServer>>(server: T): Promise<number> => {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
};
/** A kubeconfig of one context, `fake`, as YAML. */
const kubeconfig = (cluster: Record<string, unknown>, user: Record<string, unknown> = {}, namespace = 'aiws-runs'): string => [
  'apiVersion: v1', 'kind: Config', 'current-context: fake',
  `clusters: [{ name: fake, cluster: ${JSON.stringify(cluster)} }]`,
  `users: [{ name: fake, user: ${JSON.stringify(user)} }]`,
  `contexts: [{ name: fake, context: { cluster: fake, user: fake, namespace: ${namespace} } }]`, ''].join('\n');

interface Seen { method: string; url: string; headers: IncomingMessage['headers']; body: string }
/** A Kubernetes API that records each request and answers with `reply`. */
async function api(reply: (request: Seen) => { status?: number; body: unknown } = () => ({ body: { items: [] } })): Promise<{ server: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const port = await listen(createServer((request, response) => {
    let body = ''; request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; }).on('end', () => {
      const item = { method: request.method!, url: request.url!, headers: request.headers, body };
      seen.push(item);
      const answer = reply(item);
      response.writeHead(answer.status ?? 200, { 'content-type': 'application/json' }).end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body));
    });
  }));
  return { server: `http://127.0.0.1:${port}`, seen };
}

describe('Kubernetes configuration', () => {
  it('selects the context, its cluster, user and namespace, as kubectl does', () => {
    const config = parseKubeConfig([
      'current-context: one',
      'clusters: [{ name: a, cluster: { server: "https://a.example/" , certificate-authority: certs/ca.crt } }, { name: b, cluster: { server: "https://b.example:6443" } }]',
      'users: [{ name: u, user: { token: secret } }]',
      'contexts: [{ name: one, context: { cluster: a, user: u, namespace: team } }, { name: two, context: { cluster: b } }]',
    ].join('\n'), join('home', '.kube'));
    expect(config.clusters[0]).toMatchObject({ server: 'https://a.example', caFile: join('home', '.kube', 'certs', 'ca.crt') });
    expect(kubernetesTarget({}, config)).toMatchObject({ server: 'https://a.example', namespace: 'team' });
    expect(kubernetesTarget({ context: 'two' }, config)).toMatchObject({ server: 'https://b.example:6443', namespace: 'default' });
    expect(kubernetesTarget({ context: 'one', namespace: 'runs' }, config).namespace).toBe('runs');
    expect(() => kubernetesTarget({ context: 'three' }, config)).toThrow('The kubeconfig has no context named three.');
    expect(() => kubernetesTarget({}, { ...config, currentContext: undefined } as never)).toThrow('No Kubernetes cluster is configured');
    expect(() => parseKubeConfig('clusters: [{ name: a, cluster: {} }]')).toThrow('clusters[0].cluster.server is missing');
  });

  it('reads KUBECONFIG files in order, then ~/.kube/config, then the pod service account, then localhost', () => {
    const root = folder(), first = join(root, 'first'), second = join(root, 'second');
    writeFileSync(first, kubeconfig({ server: 'https://first.example' }));
    writeFileSync(second, 'current-context: other\nclusters: [{ name: other, cluster: { server: "https://second.example" } }]\ncontexts: [{ name: other, context: { cluster: other } }]\n');
    const merged = loadKubeConfig({ env: { KUBECONFIG: [first, '', second].join(process.platform === 'win32' ? ';' : ':') }, platform: 'linux', serviceAccount: join(root, 'none') });
    expect(merged.contexts.map((context) => context.name)).toEqual(['fake', 'other']);
    expect(kubernetesTarget({}, merged).server).toBe('https://second.example');
    expect(() => loadKubeConfig({ env: { KUBECONFIG: [first, first].join(process.platform === 'win32' ? ';' : ':') } })).toThrow('Duplicate cluster: fake');

    const home = join(root, 'home'); mkdirSync(join(home, '.kube'), { recursive: true });
    writeFileSync(join(home, '.kube', 'config'), kubeconfig({ server: 'https://home.example' }));
    expect(kubernetesTarget({}, loadKubeConfig({ env: { HOME: home }, platform: 'linux' })).server).toBe('https://home.example');

    const account = join(root, 'serviceaccount'); mkdirSync(account);
    writeFileSync(join(account, 'token'), 'pod-token'); writeFileSync(join(account, 'namespace'), 'aiws');
    const pod = loadKubeConfig({ env: { HOME: root, KUBERNETES_SERVICE_HOST: 'fd00::1', KUBERNETES_SERVICE_PORT: '443' }, platform: 'linux', serviceAccount: account });
    expect(kubernetesTarget({}, pod)).toMatchObject({ server: 'https://[fd00::1]:443', namespace: 'aiws' });
    expect(kubernetesTarget({}, loadKubeConfig({ env: {}, platform: 'linux', serviceAccount: join(root, 'none') })).server).toBe('http://localhost:8080');
  });

  it('reads a rotating service account token again after a minute, and the CA on every request', async () => {
    const root = folder(), account = join(root, 'serviceaccount'); mkdirSync(account);
    writeFileSync(join(account, 'token'), 'first'); writeFileSync(join(account, 'ca.crt'), 'CA 1');
    const target = kubernetesTarget({}, loadKubeConfig({ env: { KUBERNETES_SERVICE_HOST: '10.0.0.1', KUBERNETES_SERVICE_PORT: '443' }, platform: 'linux', serviceAccount: account }));
    vi.useFakeTimers({ now: Date.parse('2026-12-19T10:00:00Z'), toFake: ['Date'] });
    expect(await target.credentials()).toMatchObject({ headers: { Authorization: 'Bearer first' }, ca: Buffer.from('CA 1') });
    writeFileSync(join(account, 'token'), 'second'); writeFileSync(join(account, 'ca.crt'), 'CA 2');
    vi.setSystemTime(Date.parse('2026-12-19T10:00:59Z'));
    expect(await target.credentials()).toMatchObject({ headers: { Authorization: 'Bearer first' }, ca: Buffer.from('CA 2') });
    vi.setSystemTime(Date.parse('2026-12-19T10:01:01Z'));
    expect((await target.credentials()).headers.Authorization).toBe('Bearer second');
  });

  it('reads a kubeconfig token-file, relative to the kubeconfig, again after a minute; a token wins over it', async () => {
    const root = folder();
    writeFileSync(join(root, 'token'), 'first\n');
    const config = parseKubeConfig(kubeconfig({ server: 'https://k.example' }, { 'token-file': 'token' }), root);
    vi.useFakeTimers({ now: Date.parse('2026-12-19T10:00:00Z'), toFake: ['Date'] });
    const target = kubernetesTarget({}, config);
    expect((await target.credentials()).headers.Authorization).toBe('Bearer first');
    writeFileSync(join(root, 'token'), 'second');
    vi.setSystemTime(Date.parse('2026-12-19T10:00:59Z'));
    expect((await target.credentials()).headers.Authorization).toBe('Bearer first');
    vi.setSystemTime(Date.parse('2026-12-19T10:01:01Z'));
    expect((await target.credentials()).headers.Authorization).toBe('Bearer second');
    const both = parseKubeConfig(kubeconfig({ server: 'https://k.example' }, { token: 'tok', 'token-file': join(root, 'missing') }));
    expect((await kubernetesTarget({}, both).credentials()).headers.Authorization).toBe('Bearer tok');
  });

  it('authenticates with a token, a client certificate, a user name and password, or impersonation', async () => {
    const target = (cluster: Record<string, unknown>, user: Record<string, unknown>) => kubernetesTarget({}, parseKubeConfig(kubeconfig({ server: 'https://k.example', ...cluster }, user)));
    expect(await target({ 'insecure-skip-tls-verify': true, 'tls-server-name': 'api.internal', 'certificate-authority-data': Buffer.from('CA').toString('base64') },
      { 'client-certificate-data': Buffer.from('CERT').toString('base64'), 'client-key-data': Buffer.from('KEY').toString('base64'), as: 'jane' }).credentials())
      .toEqual({ headers: { 'Impersonate-User': 'jane' }, rejectUnauthorized: false, servername: 'api.internal', ca: Buffer.from('CA'), cert: Buffer.from('CERT'), key: Buffer.from('KEY') });
    expect((await target({}, { username: 'admin', password: 'pw' }).credentials()).headers).toEqual({ Authorization: `Basic ${Buffer.from('admin:pw').toString('base64')}` });
    expect((await target({}, { username: 'admin', password: 'pw', token: 'tok' }).credentials()).headers).toEqual({ Authorization: 'Bearer tok' });
  });

  it('runs an exec credential plugin and keeps its credential until it expires', async () => {
    const root = folder(), count = join(root, 'count'), script = join(root, 'plugin.cjs');
    writeFileSync(count, '');
    writeFileSync(script, `const fs = require('fs'); fs.appendFileSync(${JSON.stringify(count)}, 'x');
      process.stdout.write(JSON.stringify({ apiVersion: 'client.authentication.k8s.io/v1', kind: 'ExecCredential', status: { token: process.env.PLUGIN_TOKEN + fs.readFileSync(${JSON.stringify(count)}, 'utf8').length, expirationTimestamp: process.argv[2] || undefined } }));`);
    const plugin = (expiry: string) => kubernetesTarget({}, parseKubeConfig(kubeconfig({ server: 'https://k.example' },
      { exec: { apiVersion: 'client.authentication.k8s.io/v1', command: process.execPath, args: [script, expiry], env: [{ name: 'PLUGIN_TOKEN', value: 'tok-' }] } })));
    const lasting = plugin('2999-01-01T00:00:00Z');
    expect((await Promise.all([lasting.credentials(), lasting.credentials()])).map((item) => item.headers.Authorization)).toEqual(['Bearer tok-1', 'Bearer tok-1']);
    expect((await lasting.credentials()).headers.Authorization).toBe('Bearer tok-1');
    const expired = plugin('2000-01-01T00:00:00Z');
    expect((await expired.credentials()).headers.Authorization).toBe('Bearer tok-2');
    expect((await expired.credentials()).headers.Authorization).toBe('Bearer tok-3');
    expect(readFileSync(count, 'utf8')).toBe('xxx');
    const failing = kubernetesTarget({}, parseKubeConfig(kubeconfig({ server: 'https://k.example' }, { exec: { command: process.execPath, args: ['-e', 'console.error("not logged in"); process.exit(2)'] } })));
    await expect(failing.credentials()).rejects.toThrow('not logged in');
  });
});

describe('Kubernetes client', () => {
  it('sends the backend calls to the namespace with their selectors, patch type and deletion policy', async () => {
    const { server, seen } = await api((request) => request.method === 'POST' ? { status: 201, body: { ...JSON.parse(request.body), metadata: { name: 'job-1', uid: 'uid-1' } } } : { body: { items: [{ metadata: { name: 'item' } }] } });
    const root = folder(); writeFileSync(join(root, 'config'), kubeconfig({ server: `${server}/`, 'insecure-skip-tls-verify': true }, { token: 'tok' }, 'runs ns'));
    vi.stubEnv('KUBECONFIG', join(root, 'config'));
    const client = await connectKubernetes({});
    expect(client.namespace).toBe('runs ns');
    await client.createSecret({ metadata: { name: 'job-1-token' }, type: 'Opaque', stringData: { token: 't' } });
    await client.patchSecret('job-1-token', { ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: 'job-1', uid: 'uid-1' }] });
    await client.patchSecret('job-1-token', { stringData: { token: 'new' } });
    expect(await client.createJob({ metadata: { name: 'job-1' }, spec: { template: { spec: { containers: [] } } } })).toMatchObject({ metadata: { uid: 'uid-1' } });
    expect(await client.listJobs('aiws/run=run_1')).toEqual([{ metadata: { name: 'item' } }]);
    await client.listPods('a=b,c=d');
    await client.listEvents('involvedObject.kind=Pod,involvedObject.name=p', 50);
    await client.deleteJob('job-1');
    await client.deleteSecret('job-1-token');
    const ns = '/namespaces/runs%20ns';
    expect(seen.map(({ method, url }) => `${method} ${url}`)).toEqual([
      `POST /api/v1${ns}/secrets`,
      `PATCH /api/v1${ns}/secrets/job-1-token`,
      `PATCH /api/v1${ns}/secrets/job-1-token`,
      `POST /apis/batch/v1${ns}/jobs`,
      `GET /apis/batch/v1${ns}/jobs?labelSelector=aiws%2Frun%3Drun_1`,
      `GET /api/v1${ns}/pods?labelSelector=a%3Db%2Cc%3Dd`,
      `GET /api/v1${ns}/events?fieldSelector=involvedObject.kind%3DPod%2CinvolvedObject.name%3Dp&limit=50`,
      `DELETE /apis/batch/v1${ns}/jobs/job-1?propagationPolicy=Background`,
      `DELETE /api/v1${ns}/secrets/job-1-token`,
    ]);
    expect(seen.every(({ headers }) => headers.authorization === 'Bearer tok' && headers.accept === 'application/json')).toBe(true);
    expect(seen.map(({ headers }) => headers['content-type'])).toEqual(['application/json', 'application/merge-patch+json', 'application/merge-patch+json', 'application/json', undefined, undefined, undefined, undefined, undefined]);
    expect(seen.slice(0, 3).map(({ body }) => JSON.parse(body))).toEqual([{ metadata: { name: 'job-1-token' }, type: 'Opaque', stringData: { token: 't' } },
      { metadata: { ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: 'job-1', uid: 'uid-1' }] } }, { stringData: { token: 'new' } }]);
  });

  it('words refusals from the Status object, ignores deleting what is gone, and needs TLS unless verification is skipped', async () => {
    const status = (code: number, reason: string, message: string) => ({ status: code, body: { kind: 'Status', status: 'Failure', reason, message, code } });
    const { server } = await api((request) => request.method === 'DELETE' ? status(404, 'NotFound', 'jobs "gone" not found')
      : request.method === 'POST' ? status(409, 'AlreadyExists', 'jobs "job-1" already exists') : { status: 500, body: 'not json' });
    const root = folder(); writeFileSync(join(root, 'config'), kubeconfig({ server, 'insecure-skip-tls-verify': true }));
    vi.stubEnv('KUBECONFIG', join(root, 'config'));
    const client = await connectKubernetes({});
    await expect(client.deleteJob('gone')).resolves.toBeUndefined();
    await expect(client.deleteSecret('gone')).resolves.toBeUndefined();
    await expect(client.createJob({ metadata: { name: 'job-1' } })).rejects.toMatchObject({ code: 409, message: 'Kubernetes refused to create job job-1 (409 AlreadyExists): jobs "job-1" already exists' });
    await expect(client.listPods('a=b')).rejects.toMatchObject({ code: 500, message: 'Kubernetes refused to list pods (500 Internal Server Error)' });
    writeFileSync(join(root, 'config'), kubeconfig({ server }));
    await expect((await connectKubernetes({})).listPods('a=b')).rejects.toThrow('HTTP protocol is not allowed when skipTLSVerify is not set or false');
  });

  it('watches the exact pod-list snapshot and cancels a quiet connection', async () => {
    const watches: URL[] = [];
    let closed = 0;
    const port = await listen(createServer((request, response) => {
      const url = new URL(request.url!, 'http://localhost');
      if (!url.searchParams.has('watch')) {
        response.end(JSON.stringify({ metadata: { resourceVersion: 'v+1' }, items: [{ metadata: { resourceVersion: 'old' } }] }));
        return;
      }
      watches.push(url);
      response.on('close', () => { closed++; });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.flushHeaders();
      if (watches.length === 1) response.write('{"type":"MODIFIED"}\n');
    }));
    const root = folder(); writeFileSync(join(root, 'config'), kubeconfig({ server: `http://127.0.0.1:${port}`, 'insecure-skip-tls-verify': true }));
    vi.stubEnv('KUBECONFIG', join(root, 'config'));
    const client = await connectKubernetes({});
    let version = '';
    await client.listPods('job=a', value => { version = value; });
    const controller = new AbortController();
    await client.waitForPodChange!('job=a', version, controller.signal);
    expect(watches[0]!.searchParams.get('resourceVersion')).toBe('v+1');
    expect(watches[0]!.searchParams.get('labelSelector')).toBe('job=a');
    expect(Number(watches[0]!.searchParams.get('timeoutSeconds'))).toBeGreaterThan(0);
    const pending = client.waitForPodChange!('job=a', version, controller.signal);
    await vi.waitFor(() => expect(watches).toHaveLength(2));
    controller.abort();
    await expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(closed).toBe(2));
  });

  it('reads and follows a container log', async () => {
    let follow: ((text: string) => void) | undefined, finish: (() => void) | undefined;
    const seen: string[] = [];
    const port = await listen(createServer((request, response) => {
      seen.push(request.url!);
      response.writeHead(200, { 'content-type': 'text/plain' });
      if (!request.url!.includes('follow=true')) { response.end('line 1\nline 2\n'); return; }
      response.write('2026-12-19T10:00:00.000000001Z first\n');
      follow = (text) => response.write(text); finish = () => response.end();
    }));
    const root = folder(); writeFileSync(join(root, 'config'), kubeconfig({ server: `http://127.0.0.1:${port}`, 'insecure-skip-tls-verify': true }));
    vi.stubEnv('KUBECONFIG', join(root, 'config'));
    const client = await connectKubernetes({});
    expect(await client.readLog('pod-1', 'download', 50)).toBe('line 1\nline 2\n');
    let received = '';
    const ended = new Promise<Error | undefined>((resolve) => client.followLog('pod-1', 'agent', '2026-12-19T09:59:00Z', { data: (text) => { received += text; }, end: resolve }));
    await vi.waitFor(() => expect(follow).toBeDefined());
    follow!('2026-12-19T10:00:01Z second\n'); finish!();
    expect(await ended).toBeUndefined();
    expect(received).toBe('2026-12-19T10:00:00.000000001Z first\n2026-12-19T10:00:01Z second\n');
    expect(seen).toEqual(['/api/v1/namespaces/aiws-runs/pods/pod-1/log?container=download&tailLines=50',
      '/api/v1/namespaces/aiws-runs/pods/pod-1/log?container=agent&follow=true&timestamps=true&sinceTime=2026-12-19T09%3A59%3A00Z']);
  });

  it('reaches the API server through an HTTP CONNECT or a SOCKS5 proxy', async () => {
    const { server, seen } = await api();
    const target = new URL(server);
    const tunnels: string[] = [];
    const http = createServer();
    http.on('connect', (request: IncomingMessage, socket: Socket) => {
      tunnels.push(`connect ${request.url} ${request.headers['proxy-authorization'] ?? ''}`);
      const [host, port] = request.url!.split(':');
      const upstream = netConnect(Number(port), host, () => { socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); upstream.pipe(socket); socket.pipe(upstream); });
    });
    const httpPort = await listen(http);
    const socksPort = await listen(createNetServer((socket) => {
      socket.once('data', (greeting) => {
        expect([...greeting]).toEqual([5, 1, 0]);
        socket.write(Buffer.from([5, 0]));
        socket.once('data', (request) => {
          const host = request[3] === 1 ? [...request.subarray(4, 8)].join('.') : request.subarray(5, 5 + request[4]!).toString();
          const port = request.readUInt16BE(request.length - 2);
          tunnels.push(`socks ${host}:${port}`);
          const upstream = netConnect(port, host, () => { socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0])); upstream.pipe(socket); socket.pipe(upstream); });
        });
      });
    }));
    const root = folder();
    for (const proxy of [`http://user:p%40ss@127.0.0.1:${httpPort}`, `socks5://127.0.0.1:${socksPort}`]) {
      writeFileSync(join(root, 'config'), kubeconfig({ server, 'insecure-skip-tls-verify': true, 'proxy-url': proxy }));
      vi.stubEnv('KUBECONFIG', join(root, 'config'));
      expect(await (await connectKubernetes({})).listPods('a=b')).toEqual([]);
    }
    expect(tunnels).toEqual([`connect ${target.host} Basic ${Buffer.from('user:p@ss').toString('base64')}`, `socks ${target.host}`]);
    expect(seen).toHaveLength(2);
  });

  it.skipIf(!hasOpenssl())('verifies the API server against the kubeconfig CA and presents a client certificate', async () => {
    const root = folder(), pem = (name: string) => readFileSync(join(root, name));
    for (const name of ['server', 'client']) {
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', `/CN=${name}`, '-addext', 'subjectAltName=IP:127.0.0.1',
        '-keyout', join(root, `${name}.key`), '-out', join(root, `${name}.crt`)], { stdio: 'ignore' });
    }
    const clients: Array<string | undefined> = [];
    const port = await listen(createHttpsServer({ key: pem('server.key'), cert: pem('server.crt'), ca: pem('client.crt'), requestCert: true, rejectUnauthorized: false }, (request, response) => {
      clients.push((request.socket as import('node:tls').TLSSocket).getPeerCertificate().subject?.CN);
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"items":[]}');
    }) as unknown as Server);
    const server = `https://127.0.0.1:${port}`, config = join(root, 'config');
    vi.stubEnv('KUBECONFIG', config);
    writeFileSync(config, kubeconfig({ server, 'certificate-authority': 'server.crt' }, { 'client-certificate': 'client.crt', 'client-key': 'client.key' }));
    expect(await (await connectKubernetes({})).listPods('a=b')).toEqual([]);
    writeFileSync(config, kubeconfig({ server }, { token: 'tok' }));
    await expect((await connectKubernetes({})).listPods('a=b')).rejects.toThrow(/self[- ]signed/);
    writeFileSync(config, kubeconfig({ server, 'insecure-skip-tls-verify': true }, { token: 'tok' }));
    expect(await (await connectKubernetes({})).listPods('a=b')).toEqual([]);
    expect(clients).toEqual(['client', undefined]);
  });
});

function hasOpenssl(): boolean {
  try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

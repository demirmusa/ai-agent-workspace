import { lookup } from 'node:dns/promises';
import { Agent as HttpAgent, request as httpRequest, STATUS_CODES, type ClientRequestArgs, type IncomingMessage } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { connect as netConnect, isIPv4, isIPv6, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { connect as tlsConnect } from 'node:tls';
import { checkTransport, kubernetesTarget, type KubernetesConnection, type KubernetesTarget } from './kubernetes-config.js';

export type { KubernetesConnection } from './kubernetes-config.js';

/*
 * The Kubernetes objects the backend writes and reads, with only the fields it uses; names and shapes are those of the
 * Kubernetes API (core/v1, batch/v1). Times are RFC 3339 strings, as the API sends them.
 */
export interface V1OwnerReference { apiVersion: string; kind: string; name: string; uid: string }
export interface V1ObjectMeta {
  name?: string; uid?: string; labels?: Record<string, string>; ownerReferences?: V1OwnerReference[];
  creationTimestamp?: string; deletionTimestamp?: string;
}
export interface V1Secret { apiVersion?: string; kind?: string; metadata?: V1ObjectMeta; type?: string; stringData?: Record<string, string> }
export interface V1EnvVar { name: string; value?: string; valueFrom?: { secretKeyRef?: { name: string; key: string; optional?: boolean } } }
export interface V1Container {
  name: string; image?: string; imagePullPolicy?: string; command?: string[]; workingDir?: string; env?: V1EnvVar[];
  resources?: { requests?: Record<string, string>; limits?: Record<string, string> };
  securityContext?: { allowPrivilegeEscalation?: boolean; runAsNonRoot?: boolean; capabilities?: { drop?: string[] } };
  volumeMounts?: Array<{ name: string; mountPath: string; readOnly?: boolean }>;
}
export interface V1Volume {
  name: string; emptyDir?: Record<string, never>;
  secret?: { secretName: string; defaultMode?: number; items?: Array<{ key: string; path: string }> };
}
export interface V1PodSpec {
  restartPolicy?: string; automountServiceAccountToken?: boolean; enableServiceLinks?: boolean; terminationGracePeriodSeconds?: number; nodeName?: string;
  securityContext?: { runAsUser?: number; runAsGroup?: number; fsGroup?: number; seccompProfile?: { type: string } };
  initContainers?: V1Container[]; containers: V1Container[]; volumes?: V1Volume[];
}
export interface V1Condition { type: string; status: string; reason?: string; message?: string }
export interface V1ContainerStatus {
  name: string; restartCount?: number; ready?: boolean;
  state?: {
    running?: { startedAt?: string };
    waiting?: { reason?: string; message?: string };
    terminated?: { exitCode: number; reason?: string; message?: string; startedAt?: string; finishedAt?: string };
  };
}
export interface V1Pod {
  metadata?: V1ObjectMeta; spec?: V1PodSpec;
  status?: { phase?: string; reason?: string; message?: string; startTime?: string; conditions?: V1Condition[]; initContainerStatuses?: V1ContainerStatus[]; containerStatuses?: V1ContainerStatus[] };
}
export interface V1Job {
  apiVersion?: string; kind?: string; metadata?: V1ObjectMeta;
  spec?: { backoffLimit?: number; activeDeadlineSeconds?: number; ttlSecondsAfterFinished?: number; template: { metadata?: V1ObjectMeta; spec?: V1PodSpec } };
  status?: { conditions?: V1Condition[] };
}
export interface CoreV1Event {
  metadata?: V1ObjectMeta; involvedObject: { kind?: string; name?: string }; type?: string; reason?: string; message?: string; count?: number;
  series?: { count?: number; lastObservedTime?: string }; lastTimestamp?: string; eventTime?: string; firstTimestamp?: string;
}

/**
 * The part of the Kubernetes API the Kubernetes execution backend uses, in one namespace. The backend talks only to
 * this interface, so tests give it a fake cluster; `connectKubernetes` is the real one. A request the API refuses
 * rejects with an Error whose `code` is the HTTP status and whose message is `kubernetesRefusal`'s.
 */
export interface KubernetesClient {
  /** The namespace every object below lives in. */
  readonly namespace: string;
  createSecret(secret: V1Secret): Promise<void>;
  /** Merges `patch` into a Secret: new `stringData` values or owner references. */
  patchSecret(name: string, patch: { stringData?: Record<string, string>; ownerReferences?: V1OwnerReference[] }): Promise<void>;
  /** Deletes a Secret; one that is already gone is fine. */
  deleteSecret(name: string): Promise<void>;
  createJob(job: V1Job): Promise<V1Job>;
  listJobs(labelSelector: string): Promise<V1Job[]>;
  /** Deletes a Job and, in the background, its pods; one that is already gone is fine. */
  deleteJob(name: string): Promise<void>;
  /** The version is the list snapshot's, not the last change of any individual pod. */
  listPods(labelSelector: string, version?: (resourceVersion: string) => void): Promise<V1Pod[]>;
  /** Wake a running worker on the next pod change or watch timeout. */
  waitForPodChange?(labelSelector: string, resourceVersion: string, signal: AbortSignal): Promise<void>;
  /**
   * At most `limit` events whose fields match `fieldSelector`, such as `involvedObject.kind=Pod,involvedObject.name=<pod>`;
   * for the workers screen (needs list on events). Kubernetes returns them in name order, which follows their creation.
   */
  listEvents(fieldSelector: string, limit: number): Promise<CoreV1Event[]>;
  /** The last `tailLines` lines a container wrote. */
  readLog(pod: string, container: string, tailLines: number): Promise<string>;
  /**
   * Follows a container's log with an RFC 3339 timestamp before each line, from `sinceTime` when given. `end` is called
   * once, when the container stopped writing or the connection broke. Returns a function that stops following.
   */
  followLog(pod: string, container: string, sinceTime: string | undefined, sink: LogSink): () => void;
}
export interface LogSink { data(text: string): void; end(error?: Error): void }

/**
 * One line for a request the Kubernetes API refused: the request, the HTTP status, and the reason and message of the
 * Status object the API answered with, such as `Kubernetes refused to list events (403 Forbidden): events is forbidden:
 * User "..." cannot list resource "events" ...`. Never the response headers or the raw body, which the admin warning
 * and the service log would otherwise carry.
 */
export function kubernetesRefusal(request: string, code: number, body: unknown): Error {
  let status = body;
  if (typeof body === 'string') try { status = JSON.parse(body); } catch { status = undefined; }
  const { reason, message } = (status && typeof status === 'object' ? status : {}) as { reason?: unknown; message?: unknown };
  const why = [code, typeof reason === 'string' && reason ? reason : STATUS_CODES[code]].filter(Boolean).join(' ');
  return Object.assign(new Error(`Kubernetes refused to ${request} (${why})${typeof message === 'string' && message ? `: ${message}` : ''}`), { code });
}
const ignoreMissing = (error: unknown): void => { if ((error as { code?: number }).code !== 404) throw error; };

/** How long a request may wait for the API (no answer, no data); a followed log has no limit. */
const API_TIMEOUT_MS = 300_000;
/** How long opening a connection may take. */
const CONNECT_TIMEOUT_MS = 10_000;
/** How long an idle kept-alive connection stays open. */
const IDLE_SOCKET_MS = 60_000;
const WATCH_SECONDS = 45;
/** How much of a refusal's body is read for its Status message. */
const REFUSAL_BODY_LIMIT = 64 * 1024;
const USER_AGENT = 'ai-agent-workspace';

const bareHost = (host: string): string => host.replace(/^\[(.*)\]$/, '$1');
/** Reads exactly the bytes a proxy handshake expects next; `release` hands the socket on. */
function reader(socket: Socket): { read(size: number): Promise<Buffer>; release(): void } {
  let buffered = Buffer.alloc(0), waiting: { size: number; resolve(value: Buffer): void; reject(error: Error): void } | undefined, failure: Error | undefined;
  const settle = (): void => {
    if (!waiting) return;
    if (buffered.length >= waiting.size) { const { size, resolve } = waiting; waiting = undefined; const value = buffered.subarray(0, size); buffered = buffered.subarray(size); resolve(value); }
    else if (failure) { const { reject } = waiting; waiting = undefined; reject(failure); }
  };
  const onData = (chunk: Buffer): void => { buffered = Buffer.concat([buffered, chunk]); settle(); };
  const onEnd = (error?: Error): void => { failure = error ?? new Error('The proxy closed the connection.'); settle(); };
  const onClose = (): void => onEnd();
  socket.on('data', onData).on('error', onEnd).on('close', onClose);
  return {
    read: (size) => new Promise((resolve, reject) => { waiting = { size, resolve, reject }; settle(); }),
    release: () => { socket.off('data', onData).off('error', onEnd).off('close', onClose); },
  };
}
/** A connection to `host:port` through a SOCKS proxy (`socks4`, `socks4a`, `socks5`, `socks5h`, `socks`: 5 with names resolved by the proxy). */
async function socksTunnel(proxy: URL, host: string, port: number): Promise<Socket> {
  const socket = netConnect({ host: bareHost(proxy.hostname), port: Number(proxy.port) || 1080 });
  const silent = (): void => { socket.destroy(new Error(`The SOCKS proxy ${proxy.host} did not answer.`)); };
  socket.setTimeout(CONNECT_TIMEOUT_MS).on('timeout', silent);
  const { read, release } = reader(socket), user = decodeURIComponent(proxy.username), password = decodeURIComponent(proxy.password);
  const refused = (why: string): never => { socket.destroy(); throw new Error(`The SOCKS proxy ${proxy.host} refused the connection to ${host}:${port}: ${why}.`); };
  const portBytes = Buffer.from([port >> 8, port & 0xff]);
  try {
    if (proxy.protocol.startsWith('socks4')) {
      const ip = isIPv4(host) ? host : proxy.protocol === 'socks4:' ? (await lookup(host, { family: 4 })).address : undefined;
      socket.write(Buffer.concat([Buffer.from([4, 1]), portBytes, Buffer.from(ip ? ip.split('.').map(Number) : [0, 0, 0, 1]), Buffer.from(`${user}\0${ip ? '' : `${host}\0`}`)]));
      const reply = await read(8);
      if (reply[1] !== 0x5a) refused(`code ${reply[1]}`);
    } else {
      socket.write(Buffer.from(user ? [5, 2, 0, 2] : [5, 1, 0]));
      const [, method] = await read(2);
      if (method === 2) {
        socket.write(Buffer.concat([Buffer.from([1, Buffer.byteLength(user)]), Buffer.from(user), Buffer.from([Buffer.byteLength(password)]), Buffer.from(password)]));
        if ((await read(2))[1] !== 0) refused('the user name or password is wrong');
      } else if (method !== 0) refused('no supported authentication method');
      // An IPv4 address as such; a name (or an IPv6 address) for the proxy to resolve.
      const address = isIPv4(host) ? Buffer.from([1, ...host.split('.').map(Number)]) : Buffer.concat([Buffer.from([3, Buffer.byteLength(host)]), Buffer.from(host)]);
      socket.write(Buffer.concat([Buffer.from([5, 1, 0]), address, portBytes]));
      const head = await read(4);
      if (head[1] !== 0) refused(`code ${head[1]}`);
      await read(head[3] === 1 ? 6 : head[3] === 4 ? 18 : (await read(1))[0]! + 2);
    }
  } catch (error) { socket.destroy(); throw error; }
  socket.setTimeout(0).off('timeout', silent);
  release();
  return socket;
}
/** A connection to `host:port` through the cluster's `proxy-url`: an HTTP(S) proxy's CONNECT, or a SOCKS proxy. */
function tunnel(proxyUrl: string, host: string, port: number): Promise<Socket> {
  const proxy = new URL(proxyUrl);
  if (proxy.protocol.startsWith('socks')) return socksTunnel(proxy, host, port);
  if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') return Promise.reject(new Error('Unsupported proxy type'));
  return new Promise((resolve, reject) => {
    const authority = `${isIPv6(host) ? `[${host}]` : host}:${port}`;
    const credentials = proxy.username ? { 'Proxy-Authorization': `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}` } : {};
    const request = (proxy.protocol === 'https:' ? httpsRequest : httpRequest)({ host: bareHost(proxy.hostname), port: Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT', path: authority, headers: { Host: authority, ...credentials }, agent: false, timeout: CONNECT_TIMEOUT_MS });
    request.once('connect', (response, socket) => {
      if (response.statusCode === 200) { resolve((socket as Socket).setTimeout(0)); return; }
      socket.destroy(); reject(new Error(`The proxy ${proxy.host} refused the connection to ${authority} (${response.statusCode}).`));
    });
    request.once('timeout', () => request.destroy(new Error(`The proxy ${proxy.host} did not answer.`)));
    request.once('error', reject);
    request.end();
  });
}
/** A kept-alive agent for the API server: direct, or through `proxyUrl`. Requests pass their TLS material, which the agent keys its connections by. */
function apiAgent(secure: boolean, proxyUrl: string | undefined): HttpAgent {
  const options = { keepAlive: true, timeout: IDLE_SOCKET_MS }, agent = secure ? new HttpsAgent(options) : new HttpAgent(options);
  if (!proxyUrl) return agent;
  // The agent waits for the callback when createConnection returns no socket.
  agent.createConnection = (args: ClientRequestArgs, callback?: (error: Error | null, stream: Duplex) => void): undefined => {
    tunnel(proxyUrl, bareHost(args.host ?? 'localhost'), Number(args.port)).then(
      (socket) => callback?.(null, secure ? tlsConnect({ ...(args as object), socket }) : socket), (error: Error) => callback?.(error, undefined as never));
    return undefined;
  };
  return agent;
}

/** A request to the API server: path below the server URL, what it does (for errors), body, its content type, time limit. */
interface ApiRequest { method: string; path: string; what: string; body?: unknown; contentType?: string; timeoutMs?: number; signal?: AbortSignal }

/** Sends requests to the target's API server; a 2xx answer resolves with the response, any other rejects with `kubernetesRefusal`'s error. */
function kubernetesTransport(target: KubernetesTarget): (request: ApiRequest) => Promise<IncomingMessage> {
  const secure = target.server.startsWith('https:'), agent = apiAgent(secure, target.proxyUrl);
  return async ({ method, path, what, body, contentType = 'application/json', timeoutMs, signal }) => {
    const { headers, ...tls } = await target.credentials();
    checkTransport(target.server, { headers, ...tls });
    const url = new URL(`${target.server}${path}`), payload = body === undefined ? undefined : JSON.stringify(body);
    return await new Promise<IncomingMessage>((resolve, reject) => {
      const request = (secure ? httpsRequest : httpRequest)(url, { method, agent, ...(signal ? { signal } : {}), ...(secure ? tls : {}), ...(timeoutMs ? { timeout: timeoutMs } : {}),
        headers: { Accept: 'application/json', 'User-Agent': USER_AGENT, ...headers, ...(payload === undefined ? {} : { 'Content-Type': contentType, 'Content-Length': Buffer.byteLength(payload) }) } }, (response) => {
        const status = response.statusCode ?? 0;
        if (status >= 200 && status < 300) { resolve(response); return; }
        let text = ''; response.setEncoding('utf8');
        response.on('data', (chunk: string) => { if (text.length < REFUSAL_BODY_LIMIT) text += chunk; });
        response.on('end', () => reject(kubernetesRefusal(what, status, text)));
        response.on('error', reject);
      });
      request.once('socket', (socket: Socket) => {
        if (!socket.connecting) return;
        const timer = setTimeout(() => request.destroy(new Error(`Could not connect to the Kubernetes API at ${url.host} within ${CONNECT_TIMEOUT_MS / 1000} seconds.`)), CONNECT_TIMEOUT_MS);
        socket.once('connect', () => clearTimeout(timer)).once('close', () => clearTimeout(timer));
      });
      if (timeoutMs) request.on('timeout', () => request.destroy(new Error(`The Kubernetes API did not answer the request to ${what} within ${timeoutMs / 1000} seconds.`)));
      request.on('error', reject);
      request.end(payload);
    });
  };
}

const text = async (response: IncomingMessage): Promise<string> => {
  let value = ''; response.setEncoding('utf8');
  for await (const chunk of response) value += chunk as string;
  return value;
};

/**
 * Connects to the cluster of the kubeconfig (KUBECONFIG, ~/.kube/config) or, inside a pod, of its service account
 * (`kubernetes-config.ts`), through the few API calls the backend makes over `node:http(s)`: no client library, whose
 * generated models and dependencies would cost the service tens of megabytes of memory.
 */
export async function connectKubernetes(connection: KubernetesConnection): Promise<KubernetesClient> {
  const target = kubernetesTarget(connection), { namespace } = target, send = kubernetesTransport(target);
  const core = `/api/v1/namespaces/${encodeURIComponent(namespace)}`, batch = `/apis/batch/v1/namespaces/${encodeURIComponent(namespace)}`;
  const call = async <T>(request: Omit<ApiRequest, 'timeoutMs'>): Promise<T> => JSON.parse(await text(await send({ ...request, timeoutMs: API_TIMEOUT_MS }))) as T;
  const query = (values: Record<string, string | number | undefined>): string => `?${new URLSearchParams(Object.entries(values).filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)]))}`;
  const name = (value: string): string => encodeURIComponent(value);
  const logRequest = (pod: string, values: Record<string, string>, options: Pick<ApiRequest, 'timeoutMs' | 'signal'>): Promise<IncomingMessage> =>
    send({ method: 'GET', path: `${core}/pods/${name(pod)}/log${query(values)}`, what: `read the log of pod ${pod}`, ...options });
  return {
    namespace,
    async createSecret(secret) { await call({ method: 'POST', path: `${core}/secrets`, what: `create secret ${secret.metadata?.name}`, body: secret }); },
    async patchSecret(secret, patch) {
      const { ownerReferences, ...body } = patch;
      await call({ method: 'PATCH', path: `${core}/secrets/${name(secret)}`, what: `patch secret ${secret}`, contentType: 'application/merge-patch+json',
        body: { ...body, ...(ownerReferences ? { metadata: { ownerReferences } } : {}) } });
    },
    async deleteSecret(secret) { await call({ method: 'DELETE', path: `${core}/secrets/${name(secret)}`, what: `delete secret ${secret}` }).catch(ignoreMissing); },
    async createJob(job) { return await call<V1Job>({ method: 'POST', path: `${batch}/jobs`, what: `create job ${job.metadata?.name}`, body: job }); },
    async listJobs(labelSelector) { return (await call<{ items?: V1Job[] }>({ method: 'GET', path: `${batch}/jobs${query({ labelSelector })}`, what: 'list jobs' })).items ?? []; },
    async deleteJob(job) {
      await call({ method: 'DELETE', path: `${batch}/jobs/${name(job)}${query({ propagationPolicy: 'Background' })}`, what: `delete job ${job}` }).catch(ignoreMissing);
    },
    async listPods(labelSelector, version) {
      const page = await call<{ items?: V1Pod[]; metadata?: { resourceVersion?: string } }>({ method: 'GET', path: `${core}/pods${query({ labelSelector })}`, what: 'list pods' });
      if (page.metadata?.resourceVersion) version?.(page.metadata.resourceVersion);
      return page.items ?? [];
    },
    async waitForPodChange(labelSelector, resourceVersion, signal) {
      const path = `${core}/pods${query({ labelSelector, resourceVersion, watch: 'true', timeoutSeconds: WATCH_SECONDS })}`;
      const response = await send({ method: 'GET', path, what: 'watch pods', signal, timeoutMs: WATCH_SECONDS * 1000 + CONNECT_TIMEOUT_MS });
      // Any event, including a watch error, warrants a fresh list. Read no more
      // than one chunk and let the existing pod selection and exit logic decide.
      for await (const _ of response) break;
    },
    async listEvents(fieldSelector, limit) {
      return (await call<{ items?: CoreV1Event[] }>({ method: 'GET', path: `${core}/events${query({ fieldSelector, limit })}`, what: 'list events' })).items ?? [];
    },
    async readLog(pod, container, tailLines) { return await text(await logRequest(pod, { container, tailLines: String(tailLines) }, { timeoutMs: API_TIMEOUT_MS })); },
    followLog(pod, container, sinceTime, sink) {
      const controller = new AbortController(), { signal } = controller;
      let ended = false;
      const end = (error?: Error): void => { if (ended) return; ended = true; if (!signal.aborted) sink.end(error); };
      void logRequest(pod, { container, follow: 'true', timestamps: 'true', ...(sinceTime ? { sinceTime } : {}) }, { signal }).then((opened) => {
        if (signal.aborted) { opened.destroy(); return; }
        opened.setEncoding('utf8');
        opened.on('data', (chunk: string) => { if (!signal.aborted) sink.data(chunk); });
        opened.on('end', () => end());
        opened.on('error', (error) => end(error));
        opened.on('close', () => end());
      }, (error: Error) => end(error));
      return () => controller.abort();
    },
  };
}

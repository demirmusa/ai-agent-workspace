import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { ControlError } from '../types.js';
import { NATIVE_CONTRACT } from '../../shared/contract/native-contract.js';

/** HTTP plumbing shared by the control server, its routes and the voice WebSocket: guards, JSON bodies and replies. */
export const LOOPBACK_HOSTS: readonly string[] = NATIVE_CONTRACT.http.loopbackHosts;
export const DEFAULT_BODY_BYTES = 2 * 1024 * 1024;

/** Every response carries these; the UI loads only its own scripts and is never framed or embedded by another site. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = NATIVE_CONTRACT.http.securityHeaders;
/** More host names a service on loopback answers to (comma-separated), beyond its own. */
export const ALLOWED_HOSTS_ENV = NATIVE_CONTRACT.http.allowedHostsEnv;
/** The reverse proxies whose `X-Forwarded-For` names the client (addresses and CIDR ranges, comma-separated). */
export const TRUSTED_PROXIES_ENV = NATIVE_CONTRACT.http.trustedProxiesEnv;

/** Starts listening and returns the server's address for people and clients (127.0.0.1 for a wildcard listen address). */
export async function listen(server: Server, host: string, port: number): Promise<string> {
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => { server.off('error', reject); resolve(); }); });
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No HTTP listening address.');
  return `http://${host === '0.0.0.0' ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host}:${address.port}`;
}

/** Constant-time token comparison. */
export function tokenMatches(actual: string | undefined, expected: string): boolean {
  if (!actual) return false;
  const left = Buffer.from(actual), right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** The request's `Authorization: Bearer` value, or undefined. */
export function bearerToken(request: IncomingMessage): string | undefined {
  const header = request.headers.authorization;
  return header?.startsWith('Bearer ') ? header.slice(7) : undefined;
}

/** The value of one cookie of the request, or undefined. */
export function readCookie(request: IncomingMessage, name: string): string | undefined {
  for (const part of (request.headers.cookie ?? '').split(';')) {
    const split = part.indexOf('=');
    if (split > 0 && part.slice(0, split).trim() === name) return part.slice(split + 1).trim() || undefined;
  }
  return undefined;
}
export interface CookieOptions { maxAgeSeconds?: number; secure: boolean }
/** Adds a Set-Cookie header: always HttpOnly, SameSite=Lax and Path=/; `maxAgeSeconds: 0` deletes the cookie. */
export function setCookie(response: ServerResponse, name: string, value: string, options: CookieOptions): void {
  const cookie = [`${name}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', ...(options.secure ? ['Secure'] : []), ...(options.maxAgeSeconds === undefined ? [] : [`Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`])].join('; ');
  const previous = response.getHeader('Set-Cookie');
  response.setHeader('Set-Cookie', [...(Array.isArray(previous) ? previous : previous === undefined ? [] : [String(previous)]), cookie]);
}
/** The request URL for a log line: values of parameters that may carry a credential (OAuth code and state, tokens) are left out. */
export function loggedUrl(url: string | undefined): string {
  const parsed = new URL(url ?? '/', 'http://localhost');
  for (const name of [...parsed.searchParams.keys()]) if (/^(?:code|state|token|id_token|access_token)$/i.test(name)) parsed.searchParams.set(name, '[redacted]');
  return `${parsed.pathname}${parsed.search}`;
}

/**
 * Rejects requests a browser makes on behalf of another site. On loopback the Host must be a known name (DNS rebinding
 * points a foreign name at 127.0.0.1); API calls must come from this origin (CSRF), and a browser-reported cross-site
 * fetch is refused even for reads. `knownHosts` are host names of addresses the operator configured for the service:
 * the public URL people sign in at (behind a proxy) and the agent URL Docker workers call (host.docker.internal).
 * A request that carries `proxySecret` was forwarded by the separate UI server, which checked the Host itself (its own
 * guard): its Host is the name people open the UI at, so it is not compared with this service's names. The UI server
 * guards its Host the same way (`shared/contract/vectors/host-guard.json` holds the cases both run).
 */
export function requestGuard(listenHost: string, extraHosts = process.env[ALLOWED_HOSTS_ENV] ?? '', knownHosts: Array<string | undefined> = [], proxySecret?: string) {
  const loopback = LOOPBACK_HOSTS.includes(listenHost);
  const allowed = new Set([...LOOPBACK_HOSTS, listenHost, ...extraHosts.split(',').map((value) => value.trim()).filter(Boolean), ...knownHosts.filter((value): value is string => Boolean(value))]);
  return {
    host(request: IncomingMessage, url: URL): void {
      if (loopback && !allowed.has(url.hostname.replace(/^\[|\]$/g, '')) && !fromUiServer(request, proxySecret)) throw new ControlError('Unexpected Host header.', 403);
    },
    origin(request: IncomingMessage): void {
      const origin = request.headers.origin, site = request.headers['sec-fetch-site'];
      if (origin && origin !== `http://${request.headers.host}` && origin !== `https://${request.headers.host}`) throw new ControlError('Cross-origin API requests are not allowed.', 403);
      if (site && site !== 'same-origin' && site !== 'none') throw new ControlError('Cross-site API requests are not allowed.', 403);
    },
  };
}
export type RequestGuard = ReturnType<typeof requestGuard>;

/** Who sent a request: its address, and whether it came straight from this computer (loopback, through no proxy). */
export interface RequestClient { address: string; local: boolean }
/** Headers by which a proxy names the client it forwards; a separate UI server replaces them with the client it resolved. */
export const FORWARDING_HEADERS: readonly string[] = NATIVE_CONTRACT.http.forwardingHeaders;
/** An address as a socket or an `X-Forwarded-For` hop gives it, without brackets, port or the IPv4-mapped IPv6 prefix. */
function plainAddress(value: string): string {
  let address = value.trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(address);
  if (bracketed) address = bracketed[1]!;
  else if (/^[\d.]+:\d+$/.test(address)) address = address.slice(0, address.lastIndexOf(':'));
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  return (mapped ? mapped[1]! : address).slice(0, 100);
}
const inList = (list: BlockList, address: string): boolean => { const family = isIP(address); return family !== 0 && list.check(address, family === 4 ? 'ipv4' : 'ipv6'); };
const isLoopback = (address: string): boolean => /^127\.\d+\.\d+\.\d+$/.test(address) || address === '::1';

/**
 * The reverse proxies (`TRUSTED_PROXIES_ENV`: IP addresses and CIDR ranges, comma-separated) whose `X-Forwarded-For`
 * names the client; undefined when none is configured.
 */
export function trustedProxies(value: string | undefined): BlockList | undefined {
  const entries = (value ?? '').split(/[,\s]+/).filter(Boolean);
  if (!entries.length) return undefined;
  const list = new BlockList();
  for (const entry of entries) {
    const [address = '', bits, extra] = entry.split('/'), family = isIP(address), prefix = bits === undefined ? undefined : Number(bits);
    if (!family || extra !== undefined || (prefix !== undefined && !(/^\d+$/.test(bits!) && prefix <= (family === 4 ? 32 : 128)))) throw new ControlError(`${TRUSTED_PROXIES_ENV} has an entry that is not an IP address or a CIDR range: ${entry}`);
    if (prefix === undefined) list.addAddress(address, family === 4 ? 'ipv4' : 'ipv6'); else list.addSubnet(address, prefix, family === 4 ? 'ipv4' : 'ipv6');
  }
  return list;
}

/**
 * Who may name the client of a request in `X-Forwarded-For`: reverse proxies by their address (`addresses`, from
 * TRUSTED_PROXIES_ENV) and the separate UI server (`aiws control ui`), which proves itself with the shared secret
 * `secret` (AIWS_CONTROL_PROXY_SECRET) in PROXY_SECRET_HEADER wherever its pods run.
 */
export interface ProxyTrust { addresses?: BlockList | undefined; secret?: string | undefined }
export const PROXY_SECRET_HEADER = NATIVE_CONTRACT.http.proxySecret.header;
/** The variable of the shared proxy secret; a service secret, never passed to agents (auth/provider-credentials.ts). */
export const PROXY_SECRET_ENV = NATIVE_CONTRACT.http.proxySecret.env;
/** The shortest proxy secret the service and the UI server accept: it stands in for an address only the operator controls. */
export const PROXY_SECRET_MIN_LENGTH = NATIVE_CONTRACT.http.proxySecret.minLength;
/** The proxy trust of the environment: TRUSTED_PROXIES_ENV and PROXY_SECRET_ENV; a short secret is refused. */
export function proxyTrust(env: NodeJS.ProcessEnv = process.env): ProxyTrust {
  const secret = env[PROXY_SECRET_ENV]?.trim() || undefined;
  if (secret && secret.length < PROXY_SECRET_MIN_LENGTH) throw new ControlError(`${PROXY_SECRET_ENV} must be at least ${PROXY_SECRET_MIN_LENGTH} characters long.`);
  return { addresses: trustedProxies(env[TRUSTED_PROXIES_ENV]), secret };
}

/** Whether a request carries the shared proxy secret, so the separate UI server forwarded it. */
export function fromUiServer(request: IncomingMessage, secret: string | undefined): boolean {
  const sent = request.headers[PROXY_SECRET_HEADER];
  return Boolean(secret && tokenMatches(typeof sent === 'string' ? sent : undefined, secret));
}

/**
 * The client of a request. Behind a trusted proxy it is the right-most `X-Forwarded-For` hop that is not a trusted proxy
 * itself (a client cannot forge that hop: its proxy appends it); otherwise the socket's peer. Only a loopback peer whose
 * request carries no forwarding header is local, so a proxy on the same computer does not make its clients local.
 * The separate UI server resolves its clients the same way (`shared/contract/vectors/request-client.json` holds the
 * cases both run).
 */
export function requestClient(request: IncomingMessage, trust: ProxyTrust = {}): RequestClient {
  const peer = plainAddress(request.socket.remoteAddress ?? '') || 'unknown';
  const trusted = (address: string): boolean => Boolean(trust.addresses && inList(trust.addresses, address));
  if (trusted(peer) || fromUiServer(request, trust.secret)) {
    const hops = String(request.headers['x-forwarded-for'] ?? '').split(',').map(plainAddress).filter(Boolean);
    for (let index = hops.length - 1; index >= 0; index--) if (index === 0 || !trusted(hops[index]!)) return { address: hops[index]!, local: false };
  }
  return { address: peer, local: isLoopback(peer) && FORWARDING_HEADERS.every((name) => request.headers[name] === undefined) };
}

/**
 * The request URL; a malformed percent-encoding is a client error, not a server failure. The UI server reads paths the
 * same way (`shared/contract/vectors/request-path.json`).
 */
export function requestPath(url: URL): string {
  try { return decodeURIComponent(url.pathname); } catch { throw new ControlError('Invalid request path.', 400); }
}

/**
 * Requests that sent `Expect: 100-continue` (the native binary's uploads do) and wait for leave to send their body. The
 * server's `checkContinue` handler holds them; a reader gives leave only once it accepts the body, so a refused upload
 * is answered before any of it is sent, and its client reads that answer instead of a connection closed mid-upload.
 */
const heldBodies = new WeakMap<IncomingMessage, ServerResponse>();
export function holdBody(request: IncomingMessage, response: ServerResponse): void { heldBodies.set(request, response); }
function releaseBody(request: IncomingMessage): void {
  const response = heldBodies.get(request);
  if (response) { heldBodies.delete(request); response.writeContinue(); }
}

/** The request body as it arrived, at most `maximum` bytes; a larger one is refused (413) without reading the rest. */
export async function readRawBody(request: IncomingMessage, maximum = DEFAULT_BODY_BYTES): Promise<Buffer> {
  if (Number(request.headers['content-length']) > maximum) throw new ControlError('Request body is too large.', 413);
  releaseBody(request);
  let size = 0; const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk as Uint8Array); size += buffer.length;
    if (size > maximum) throw new ControlError('Request body is too large.', 413); chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/** A JSON request body of at most `maximum` bytes; `__proto__` keys are dropped so a body can never reach a prototype. */
export async function readJsonBody(request: IncomingMessage, maximum = DEFAULT_BODY_BYTES): Promise<unknown> {
  const type = request.headers['content-type'];
  if (type && !type.startsWith('application/json')) throw new ControlError('Use application/json for API requests.', 415);
  const body = await readRawBody(request, maximum);
  if (!body.length) return {};
  try { return JSON.parse(body.toString('utf8'), (key, value: unknown) => key === '__proto__' ? undefined : value) as unknown; }
  catch { throw new ControlError('Invalid JSON request body.'); }
}

/**
 * Writes a binary request body of one of `types` to a new file at `path`, streaming: at most `maximum` bytes, received
 * within `timeoutMs` in all. A larger body is refused (413), a slower one (408) and an interrupted one (400); the reply
 * then closes the connection, and the caller removes the partial file. Returns the number of bytes written.
 */
export async function receiveFile(request: IncomingMessage, response: ServerResponse, path: string, options: { maximum: number; timeoutMs: number; types: readonly string[] }): Promise<number> {
  const type = (request.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
  const tooLarge = (): ControlError => new ControlError(`The upload is larger than the limit of ${Math.round(options.maximum / 1024 / 1024)} MiB.`, 413);
  // The rest of a refused body is never read: the reply closes the connection.
  const refuse = (error: unknown): never => { response.setHeader('Connection', 'close'); throw error; };
  if (!options.types.includes(type)) refuse(new ControlError(`Use ${options.types.join(' or ')} for this upload.`, 415));
  if (Number(request.headers['content-length']) > options.maximum) refuse(tooLarge());
  releaseBody(request);
  const chunks = request[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  let size = 0, timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new ControlError(`The upload did not finish within ${Math.round(options.timeoutMs / 1000)} seconds.`, 408)), options.timeoutMs); });
  async function* body(): AsyncGenerator<Buffer> {
    for (;;) {
      const next = await Promise.race([chunks.next().catch(() => { throw new ControlError('The upload was interrupted.', 400); }), expired]);
      if (next.done) return;
      size += next.value.length;
      if (size > options.maximum) throw tooLarge();
      yield next.value;
    }
  }
  try { await pipeline(body, createWriteStream(path, { flags: 'wx', mode: 0o600 })); return size; }
  catch (error) { return error instanceof ControlError ? refuse(error) : Promise.reject(error); }
  finally { clearTimeout(timer); }
}
/**
 * Sends a file as the reply, streaming it from disk. Sending that takes longer than `timeoutMs` closes the connection
 * (408); a client that goes away ends it (400). Neither is a service error.
 */
export async function sendFile(response: ServerResponse, path: string, size: number, headers: Record<string, string>, timeoutMs: number): Promise<void> {
  response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size), 'Cache-Control': 'no-store', ...headers });
  return sendStream(response, createReadStream(path), timeoutMs);
}

/** The most a player gets in one reply. It asks for the next part when it needs it, so a paused one keeps no connection open. */
const PLAYER_PART_BYTES = 4 * 1024 * 1024;
/**
 * The bytes of a file a `Range` header asks for: 'none' when they lie outside the file, undefined without a header and for a
 * form not served in parts (several ranges), which gets the whole file.
 */
export function byteRange(header: string | undefined, size: number): { start: number; end: number } | 'none' | undefined {
  const [, first, last] = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '') ?? [];
  if (!first && !last) return undefined;
  const start = first ? Number(first) : Math.max(0, size - Number(last)), end = first && last ? Math.min(Number(last), size - 1) : size - 1;
  if (first && last && Number(last) < Number(first)) return undefined;
  return start > end ? 'none' : { start, end };
}
/** Sends the part of a video or sound its player asks for, at most PLAYER_PART_BYTES of it; without a range the whole file. */
export async function sendFilePart(request: IncomingMessage, response: ServerResponse, path: string, size: number, headers: Record<string, string>, timeoutMs: number): Promise<void> {
  const range = byteRange(request.headers.range, size), shared = { 'Accept-Ranges': 'bytes', ...headers };
  if (!range) return sendFile(response, path, size, shared, timeoutMs);
  if (range === 'none') { response.writeHead(416, { ...shared, 'Content-Range': `bytes */${size}` }); response.end(); return; }
  const { start } = range, end = Math.min(range.end, start + PLAYER_PART_BYTES - 1);
  response.writeHead(206, { 'Cache-Control': 'no-store', ...shared, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) });
  return sendStream(response, createReadStream(path, { start, end }), timeoutMs);
}

/** Bound the lifetime of streamed files and SQLite read snapshots, including on a stalled socket. */
export async function sendStream(response: ServerResponse, source: AsyncIterable<string | Buffer>, timeoutMs: number): Promise<void> {
  let expired = false;
  const timer = setTimeout(() => { expired = true; response.destroy(); }, timeoutMs);
  try { await pipeline(source, response); }
  catch { throw expired ? new ControlError(`Sending did not finish within ${Math.round(timeoutMs / 1000)} seconds.`, 408) : new ControlError('The download was interrupted.', 400); }
  finally { clearTimeout(timer); }
}

export const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
export function sendJson(response: ServerResponse, code: number, value: unknown, headers: Readonly<Record<string, string>> = {}): void {
  response.writeHead(code, { ...JSON_HEADERS, ...headers }); response.end(JSON.stringify(value));
}

/** Replies with the error as JSON; a stream that already started is just ended. */
export function sendError(response: ServerResponse, error: unknown): void {
  if (response.headersSent) { response.end(); return; }
  if (error instanceof ControlError) { sendJson(response, error.statusCode, { error: error.message }, error.headers); return; }
  sendJson(response, 500, { error: (error as Error)?.message || 'Internal service error.' });
}

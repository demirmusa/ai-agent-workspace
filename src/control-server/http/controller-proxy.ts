import { Agent as HttpAgent, request as httpRequest, type ClientRequest, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import type { Duplex } from 'node:stream';
import { ControlError } from '../types.js';
import { FORWARDING_HEADERS, PROXY_SECRET_HEADER, sendError, type RequestClient } from './request.js';
import { NATIVE_CONTRACT } from '../../shared/contract/native-contract.js';

/** Headers of one connection only (RFC 9110 7.6.1); they are never passed on. */
const HOP_BY_HOP = new Set(NATIVE_CONTRACT.http.hopByHopHeaders);
/**
 * How long a new connection to the controller may take before the request answers 502. A controller that is away can
 * drop the connection attempt instead of refusing it (a Kubernetes Service without endpoints, a vanished pod or node),
 * and the operating system gives up only after about two minutes. Only connecting is timed: an open connection may stay
 * quiet as long as it likes (the event stream, the voice WebSocket, a long API call).
 */
export const CONTROLLER_CONNECT_TIMEOUT_MS = NATIVE_CONTRACT.uiServer.controllerConnectTimeoutMs;

/**
 * Forwards requests of the UI server (ui-server.ts) to the control service, so the browser sees one origin: the UI's
 * files and the service's API, sign-in pages, plugin files and WebSockets at the same address. Bodies and replies are
 * streamed as they come (uploads, downloads, the event stream). The Host header, cookies and the Authorization header
 * pass unchanged, so the service's own Host, Origin, session and CSRF checks judge the browser's request. The client is
 * the one the UI server resolved (`requestClient` with its own trusted proxies): forwarding headers the client sent are
 * dropped and `X-Forwarded-For` names that client alone, with the shared proxy secret that lets the service believe it.
 */
export class ControllerProxy {
  readonly target: URL;
  private readonly agent: HttpAgent;
  /** Joined WebSocket connections, ended by close(). */
  private readonly sockets = new Set<Duplex>();

  constructor(controllerUrl: string, readonly secret?: string, private readonly connectTimeoutMs = CONTROLLER_CONNECT_TIMEOUT_MS) {
    let target: URL;
    try { target = new URL(controllerUrl); } catch { throw new ControlError(`The controller URL is not valid: ${controllerUrl}`); }
    if ((target.protocol !== 'http:' && target.protocol !== 'https:') || target.pathname !== '/' || target.search || target.hash || target.username || target.password) throw new ControlError(`The controller URL must be an http or https origin without path or credentials, such as http://127.0.0.1:4317, not ${controllerUrl}`);
    this.target = target;
    this.agent = target.protocol === 'https:' ? new HttpsAgent({ keepAlive: true }) : new HttpAgent({ keepAlive: true });
  }

  /** The address people see in messages: the controller's origin. */
  get origin(): string { return this.target.origin; }

  /** Forwards one HTTP request and streams the reply back; a controller that cannot be reached is a 502 with a clear message. */
  forward(request: IncomingMessage, response: ServerResponse, client: RequestClient): void {
    const upstream = this.open(request, client, false);
    upstream.on('response', (reply) => {
      response.writeHead(reply.statusCode ?? 502, passed(reply.headers));
      // An event stream starts with its headers; the browser opens it before the first event.
      response.flushHeaders();
      reply.pipe(response);
      reply.on('error', () => response.destroy());
    });
    upstream.on('error', (error) => {
      if (response.headersSent) { response.destroy(); return; }
      sendError(response, new ControlError(this.unreachable(error), 502));
    });
    // The browser went away: stop the request and the reply it was waiting for (an event stream ends only so).
    response.on('close', () => { if (!response.writableFinished) upstream.destroy(); });
    request.pipe(upstream);
  }

  /**
   * Forwards a WebSocket upgrade (the voice relay). The controller's 101 joins the two sockets; any other answer (401,
   * 429 with Retry-After) is passed to the browser as it is.
   */
  upgrade(request: IncomingMessage, socket: Duplex, head: Buffer, client: RequestClient): void {
    const upstream = this.open(request, client, true);
    const close = (): void => { socket.destroy(); upstream.destroy(); };
    this.sockets.add(socket); socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', close);
    upstream.on('upgrade', (reply, remote, remoteHead) => {
      socket.write(head101(reply.rawHeaders));
      if (remoteHead.length) socket.write(remoteHead);
      if (head.length) remote.write(head);
      remote.on('error', close); socket.on('close', () => remote.destroy()); remote.on('close', () => socket.destroy());
      remote.pipe(socket).pipe(remote);
    });
    upstream.on('response', (reply) => {
      // The connection ends with the body: this socket carries nothing after the refusal.
      socket.write(statusHead(reply.statusCode ?? 502, reply.statusMessage ?? '', [...headerLines(reply.rawHeaders, true), 'Connection: close']));
      reply.pipe(socket);
    });
    upstream.on('error', (error) => {
      const body = JSON.stringify({ error: this.unreachable(error) });
      socket.end(statusHead(502, 'Bad Gateway', ['Content-Type: application/json; charset=utf-8', `Content-Length: ${Buffer.byteLength(body)}`, 'Connection: close']) + body);
    });
    upstream.end();
  }

  /** Ends the joined WebSocket connections and the kept-alive connections to the controller. */
  close(): void { for (const socket of this.sockets) socket.destroy(); this.agent.destroy(); }

  private open(request: IncomingMessage, client: RequestClient, upgrade: boolean) {
    const headers: OutgoingHttpHeaders = passed(request.headers);
    for (const name of FORWARDING_HEADERS) delete headers[name];
    delete headers[PROXY_SECRET_HEADER];
    headers['x-forwarded-for'] = client.address;
    if (this.secret) headers[PROXY_SECRET_HEADER] = this.secret;
    if (upgrade) { headers.connection = 'Upgrade'; headers.upgrade = request.headers.upgrade ?? 'websocket'; }
    const send = this.target.protocol === 'https:' ? httpsRequest : httpRequest;
    const upstream = send({ protocol: this.target.protocol, hostname: this.target.hostname.replace(/^\[|\]$/g, ''), port: this.target.port || (this.target.protocol === 'https:' ? 443 : 80),
      method: request.method, path: request.url ?? '/', headers, agent: upgrade ? false : this.agent,
      // The service checks the browser's own address (its Host and Origin), so the TLS name is the controller's.
      ...(this.target.protocol === 'https:' ? { servername: this.target.hostname } : {}) });
    this.limitConnecting(upstream);
    return upstream;
  }

  /** Ends the request with an error when its new connection is not made within the connect timeout; a kept-alive one is already open. */
  private limitConnecting(upstream: ClientRequest): void {
    upstream.on('socket', (socket) => {
      if (!socket.connecting) return;
      const timer = setTimeout(() => upstream.destroy(new Error(`no connection within ${this.connectTimeoutMs / 1000} s`)), this.connectTimeoutMs);
      const settled = (): void => clearTimeout(timer);
      socket.once('connect', settled); socket.once('close', settled);
    });
  }

  private unreachable(error: Error): string {
    const reason = (error as NodeJS.ErrnoException).code ?? error.message;
    return `The UI server cannot reach the controller at ${this.origin} (${reason}). Start it (aiws control serve) or check the controller URL of the UI server.`;
  }
}

/** The headers of a message without the hop-by-hop ones and those its Connection header names. */
function passed(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const named = new Set(String(headers.connection ?? '').split(',').map((value) => value.trim().toLowerCase()).filter(Boolean));
  const result: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) if (value !== undefined && !HOP_BY_HOP.has(name) && !named.has(name)) result[name] = value;
  return result;
}
/** `Name: value` lines of raw headers; `dropHopByHop` leaves out those of one connection only. */
function headerLines(raw: string[], dropHopByHop: boolean): string[] {
  const lines: string[] = [];
  for (let index = 0; index < raw.length; index += 2) if (!dropHopByHop || !HOP_BY_HOP.has(raw[index]!.toLowerCase())) lines.push(`${raw[index]}: ${raw[index + 1]}`);
  return lines;
}
/** The controller's 101 with its own headers (Connection, Upgrade and the WebSocket accept key belong to the joined connection). */
const head101 = (raw: string[]): string => statusHead(101, 'Switching Protocols', headerLines(raw, false));
function statusHead(status: number, message: string, lines: string[]): string {
  return [`HTTP/1.1 ${status} ${message}`, ...lines, '', ''].join('\r\n');
}

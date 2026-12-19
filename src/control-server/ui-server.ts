import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { DEFAULT_CONTROL_URL, DEFAULT_UI_PORT } from '../shared/core/control-endpoint.js';
import { ControlError } from './types.js';
import { ControllerProxy } from './http/controller-proxy.js';
import { LOOPBACK_HOSTS, PROXY_SECRET_ENV, PROXY_SECRET_MIN_LENGTH, SECURITY_HEADERS, listen, proxyTrust, requestClient, requestGuard, requestPath, sendError, sendJson } from './http/request.js';
import { isServicePath, uiAssets } from './http/static-assets.js';
import { NATIVE_CONTRACT } from '../shared/contract/native-contract.js';

export { DEFAULT_UI_PORT };
/** The UI server's own health: it answers without asking the controller, so a stopped controller does not restart the UI. */
export const UI_HEALTH_PATH = NATIVE_CONTRACT.uiServer.healthPath;
/** How long a confirmed credential check holds: a controller restarted without a credential is refused within this time. */
export const CREDENTIAL_CHECK_MS = NATIVE_CONTRACT.uiServer.credentialCheckMs;

/**
 * `controllerUrl` is the control service the UI talks to (AIWS_UI_CONTROLLER_URL, default http://127.0.0.1:4317);
 * `proxySecret` the shared secret that lets the service believe the client this server names (AIWS_CONTROL_PROXY_SECRET);
 * `connectTimeoutMs` how long a new connection to the controller may take (CONTROLLER_CONNECT_TIMEOUT_MS by default).
 */
export interface UiServerOptions { host?: string; port?: number; controllerUrl?: string; proxySecret?: string; connectTimeoutMs?: number; staticDir?: string; uiBundleDir?: string }
/** `warnings`: what the operator should fix at start, such as a missing proxy secret (the CLI prints them). */
export interface RunningUiServer { server: Server; url: string; controller: string; warnings: string[]; close(): Promise<void> }

/**
 * The UI on its own (`aiws control ui`): serves the UI's files and forwards everything of the control service (its API,
 * WebSockets, sign-in pages and plugin files, static-assets.ts isServicePath) to the controller through ControllerProxy,
 * so the browser talks to one origin and tokens, cookies and streams work as with the combined service. It keeps no
 * state and opens no data directory; it can be started, stopped and scaled while the controller keeps running. Clients
 * are resolved with AIWS_CONTROL_TRUSTED_PROXIES (the proxies in front of this server) and named to the controller.
 */
export async function startUiServer(options: UiServerOptions = {}): Promise<RunningUiServer> {
  const host = options.host ?? process.env.AIWS_UI_HOST ?? '127.0.0.1';
  const port = options.port ?? Number(process.env.AIWS_UI_PORT ?? DEFAULT_UI_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ControlError('Invalid UI server port.');
  const trust = proxyTrust();
  const proxy = new ControllerProxy(options.controllerUrl ?? process.env.AIWS_UI_CONTROLLER_URL ?? DEFAULT_CONTROL_URL, options.proxySecret ?? trust.secret, options.connectTimeoutMs);
  const network = !LOOPBACK_HOSTS.includes(host), localController = LOOPBACK_HOSTS.includes(proxy.target.hostname.replace(/^\[|\]$/g, ''));
  // Asked at start and again before forwarding once the last answer is CREDENTIAL_CHECK_MS old.
  const credential = network && localController ? credentialCheck(proxy) : undefined;
  try { await credential?.(); } catch (error) { proxy.close(); throw error; }
  const warnings = network && !proxy.secret ? [
    `Without ${PROXY_SECRET_ENV} the controller sees every browser of this UI server as one client: wrong access keys from one browser lock out the others. Give the UI server and the controller the same ${PROXY_SECRET_ENV} (at least ${PROXY_SECRET_MIN_LENGTH} characters).`,
    ...(localController ? [`The controller at ${proxy.origin} listens on loopback and accepts only its own host names; without ${PROXY_SECRET_ENV} it refuses (403 Unexpected Host header) the name people open this UI at unless that name is in the controller's AIWS_CONTROL_ALLOWED_HOSTS.`] : []),
  ] : [];
  const assets = await uiAssets(options, () => Promise.reject(new ControlError('Plugin files come from the controller.', 404)));
  const guard = requestGuard(host);
  const client = (request: IncomingMessage) => requestClient(request, { addresses: trust.addresses });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
    guard.host(request, url);
    const path = requestPath(url);
    // The controller's replies carry its own security headers.
    if (isServicePath(path)) { await credential?.(); proxy.forward(request, response, client(request)); return; }
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.setHeader(name, value);
    if (path === UI_HEALTH_PATH) { sendJson(response, 200, { ok: true, service: 'aiws-ui', controller: proxy.origin }); return; }
    await assets.serve(request, response, path, url.searchParams.has('v'));
  }
  const server = createServer((request, response) => { void handle(request, response).catch((error: unknown) => sendError(response, error)); });
  server.on('upgrade', (request: IncomingMessage, socket, head: Buffer) => {
    try {
      const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
      guard.host(request, url);
      // Only the API has WebSockets (the voice relay); the controller judges the rest of the request itself.
      if (!requestPath(url).startsWith('/api/')) { socket.destroy(); return; }
      void Promise.resolve(credential?.()).then(() => proxy.upgrade(request, socket, head, client(request))).catch(() => socket.destroy());
    } catch { socket.destroy(); }
  });
  let url: string;
  try { url = await listen(server, host, port); } catch (error) { proxy.close(); throw error; }
  let closing: Promise<void> | undefined;
  return { server, url, controller: proxy.origin, warnings, close: () => {
    closing ??= (async () => {
      const stopped = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      // Event streams never end on their own.
      server.closeAllConnections(); proxy.close(); await stopped;
    })(); return closing;
  } };
}

/**
 * A UI listening beyond loopback in front of a controller on this computer's loopback would hand the network whatever
 * the controller grants a local request: without a control token or sign-in that is everything. So the controller must
 * require a credential. It is asked at start and, since it may be restarted without one, again before forwarding once
 * the last confirmed answer is CREDENTIAL_CHECK_MS old (one question at a time; a refusal is asked again next time).
 */
function credentialCheck(proxy: ControllerProxy): () => Promise<void> {
  let confirmed = -Infinity, pending: Promise<void> | undefined;
  return () => {
    if (Date.now() - confirmed < CREDENTIAL_CHECK_MS) return Promise.resolve();
    pending ??= requireCredential(proxy).then(() => { confirmed = Date.now(); }).finally(() => { pending = undefined; });
    return pending;
  };
}
async function requireCredential(proxy: ControllerProxy): Promise<void> {
  let mode: unknown;
  try { mode = ((await (await fetch(`${proxy.origin}/api/auth/config`)).json()) as { mode?: unknown }).mode; }
  catch (error) { throw new ControlError(`The UI server listens beyond loopback, so it checks that the controller at ${proxy.origin} requires a credential, but cannot reach it (${(error as Error).message}). Start the controller first.`, 502); }
  if (mode !== 'token' && mode !== 'sign-in') throw new ControlError(`The controller at ${proxy.origin} accepts requests from this computer without a credential, and a UI server listening beyond loopback would pass the network's requests to it. Give the controller AIWS_CONTROL_TOKEN or sign-in (AIWS_AUTH_*), or let the UI server listen on loopback.`, 503);
}

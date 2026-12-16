import { PLUGIN_API_VERSION, PLUGIN_INSTALL_BODY_BYTES } from '../../plugins.js';
import { jsonObject } from '../../validation.js';
import { SECURITY_HEADERS } from '../request.js';
import { route, type Route, type RouteContext } from './context.js';

/** Plugin API: install/update/remove, settings, storage, logs, the plugins' own server routes and the development skill. */
// A plugin route may choose its body and content type, never weaken the headers that keep the UI isolated.
const PROTECTED_HEADERS = new Set([...Object.keys(SECURITY_HEADERS), 'Set-Cookie', 'Access-Control-Allow-Origin', 'Access-Control-Allow-Credentials'].map((name) => name.toLowerCase()));
// The control token and cookies stay with the server; plugin code sees the rest of the request headers.
const PRIVATE_REQUEST_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization']);
/** The methods a plugin route can answer. */
const PLUGIN_ROUTE_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

/** A plugin's own server route: /api/plugins/:plugin/routes/<its path>. */
async function pluginRoute(c: RouteContext): Promise<void> {
  const headers = Object.fromEntries(Object.entries(c.request.headers).filter(([name]) => !PRIVATE_REQUEST_HEADERS.has(name)));
  const result = await c.app.plugins.route(c.args.plugin!, c.method, c.args['*']!, { query: c.params(), body: ['GET', 'HEAD'].includes(c.method) ? undefined : await c.body(), headers });
  const own = Object.fromEntries(Object.entries(result.headers).filter(([name]) => !PROTECTED_HEADERS.has(name.toLowerCase())));
  const typed = Object.keys(own).some((name) => name.toLowerCase() === 'content-type');
  c.response.writeHead(result.status, { ...(typed ? {} : { 'Content-Type': 'application/json; charset=utf-8' }), 'Cache-Control': 'no-store', ...own });
  c.response.end(result.status === 204 || c.method === 'HEAD' ? undefined : typed && (typeof result.body === 'string' || Buffer.isBuffer(result.body)) ? result.body : JSON.stringify(result.body));
}

export const pluginRoutes: readonly Route[] = [
  route('GET', 'plugins', async (c) => c.send(200, { apiVersion: PLUGIN_API_VERSION, directory: c.app.plugins.directory, plugins: await c.app.plugins.list() })),
  route('POST', 'plugins', async (c) => c.send(201, await c.app.plugins.install(await c.body(PLUGIN_INSTALL_BODY_BYTES)))),
  route('GET', 'plugins/:plugin', async (c) => c.send(200, await c.app.plugins.info(c.args.plugin!))),
  route('PATCH', 'plugins/:plugin', async (c) => c.send(200, await c.app.plugins.update(c.args.plugin!, await c.body()))),
  route('DELETE', 'plugins/:plugin', async (c) => { await c.app.plugins.uninstall(c.args.plugin!); return c.ok(); }),
  route('GET', 'plugins/:plugin/logs', async (c) => c.send(200, { logs: await c.app.plugins.pluginLogs(c.args.plugin!) })),
  route('GET', 'plugins/:plugin/storage', async (c) => c.send(200, { values: await c.app.plugins.storage(c.args.plugin!) })),
  route('GET', 'plugins/:plugin/storage/:key', async (c) => c.send(200, { value: await c.app.plugins.storage(c.args.plugin!, c.args.key!) })),
  route('PUT', 'plugins/:plugin/storage/:key', async (c) => { await c.app.plugins.setStorage(c.args.plugin!, c.args.key!, jsonObject(await c.body()).value); return c.ok(); }),
  route('DELETE', 'plugins/:plugin/storage/:key', async (c) => { await c.app.plugins.setStorage(c.args.plugin!, c.args.key!, null); return c.ok(); }),
  ...PLUGIN_ROUTE_METHODS.map((method) => route(method, 'plugins/:plugin/routes/*', pluginRoute)),
  route('GET', 'plugin-skill', async (c) => c.send(200, await c.app.pluginSkill(false))),
  route('POST', 'plugin-skill', async (c) => c.send(200, await c.app.pluginSkill(true, jsonObject(await c.body()).force === true))),
];

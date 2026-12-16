import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { packageResource } from '../shared/core/assets.js';
import { DEFAULT_CONTROL_PORT } from '../shared/core/control-endpoint.js';
import { ControlService, type ControlServiceOptions } from './service.js';
import { ControlError } from './types.js';
import { TokenUsageMonitor, type TokenUsageOptions } from './token-usage.js';
import { ProviderDetector, type ProviderDetectionOptions } from './provider-detection.js';
import { attachVoiceRelay, VoiceRelay } from './voice.js';
import { PluginManager } from './plugins.js';
import { agentSkillTargets, manageAgentSkills, syncProjectManagerSkill } from '../shared/core/agent-skills.js';
import { LOOPBACK_HOSTS, SECURITY_HEADERS, loggedUrl, requestGuard, requestPath, sendError, sendJson } from './http/request.js';
import { StaticAssets } from './http/static-assets.js';
import { EventStreams } from './http/event-stream.js';
import { StatePatches } from './http/state-patches.js';
import type { DirtyRecords } from './state-changes.js';
import { RouteContext, type RouteHandler, type RouteServices } from './http/routes/context.js';
import { RunTokens, tokenAllows } from './run-tokens.js';
import { Authentication, signInOptionsFromEnv, type SignInOptions } from './auth/authentication.js';
import { Directory } from './auth/directory.js';
import { randomSecret } from '../shared/core/hash.js';
import { ErrorLog } from './error-log.js';
import { systemRoutes } from './http/routes/system.js';
import { catalogRoutes } from './http/routes/catalog.js';
import { pluginRoutes } from './http/routes/plugins.js';
import { projectRoutes } from './http/routes/projects.js';
import { taskRunRoutes } from './http/routes/tasks.js';
import { PUBLIC_AUTH_REQUESTS, authNavigation, authRoutes } from './http/routes/auth.js';
import { directoryRoutes } from './http/routes/directory.js';

/**
 * The local control server: wires the service, plugins and voice relay to HTTP, guards every request and dispatches /api routes.
 * `uiBundleDir` is the UI's production bundle; by default `dist/ui-bundle` of the package, unless `staticDir` names other UI files.
 * `signIn` turns on multi-user sign-in (by default from the AIWS_AUTH_* environment; `null` keeps single-user mode); `fetch` is
 * how sign-in reaches the identity provider.
 */
export interface ControlServerOptions extends ControlServiceOptions { host?: string; port?: number; staticDir?: string; uiBundleDir?: string; tokenUsage?: TokenUsageOptions; providerDetection?: ProviderDetectionOptions; signIn?: SignInOptions | null; fetch?: typeof fetch }
export interface RunningControlServer { server: Server; service: ControlService; plugins: PluginManager; auth: Authentication; url: string; close(): Promise<void> }

/** /api/<resource> → its routes; every resource has exactly one owner module. */
const ROUTES: Record<string, RouteHandler> = { ...systemRoutes, ...catalogRoutes, ...pluginRoutes, ...projectRoutes, ...taskRunRoutes, ...authRoutes, ...directoryRoutes };

export async function startControlServer(options: ControlServerOptions = {}): Promise<RunningControlServer> {
  const host = options.host ?? process.env.AIWS_CONTROL_HOST ?? '127.0.0.1';
  const port = options.port ?? Number(process.env.AIWS_CONTROL_PORT ?? DEFAULT_CONTROL_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ControlError('Invalid control server port.');
  const signIn = options.signIn === undefined ? signInOptionsFromEnv() : options.signIn ?? undefined;
  // With sign-in, the service's own agents and terminals still need a credential: without a configured control token they get one for this process only.
  const token = options.token ?? process.env.AIWS_CONTROL_TOKEN ?? (signIn ? randomSecret() : undefined);
  if (!LOOPBACK_HOSTS.includes(host) && !token) throw new ControlError('AIWS_CONTROL_TOKEN or sign-in (AIWS_AUTH_*) is required when listening beyond loopback.');
  const service = await ControlService.open({ ...options, ...(token ? { token } : {}),
    ...(options.dataDir ? {} : process.env.AIWS_CONTROL_DATA ? { dataDir: process.env.AIWS_CONTROL_DATA } : {}),
    ...(options.projectsRoot ? {} : process.env.AIWS_CONTROL_PROJECTS_ROOT ? { projectsRoot: process.env.AIWS_CONTROL_PROJECTS_ROOT } : {}) });
  const errorLog = new ErrorLog(service.store.directory);
  let auth: Authentication;
  try {
    auth = new Authentication(signIn, { directory: service.store.directory, controlToken: token, codeHost: (id) => service.codeHosts.get(id), audit: (type, message, data) => service.audit(type, message, data), ...(options.fetch ? { fetch: options.fetch } : {}) });
  } catch (error) { await service.close(); throw error; }
  try {
    await syncProjectManagerSkill(options.skills?.home);
    service.skillDiscovery.invalidate();
  } catch (error) { errorLog.error(error, 'Synchronizing the bundled AIWS project management skill'); }
  const tokenUsage = new TokenUsageMonitor(options.tokenUsage);
  // Quota triggers may ask the provider API: local data alone can hold a reset time that already passed. Providers check it only when stale.
  service.usageSource = async () => (await tokenUsage.scan(true)).providers;
  const plugins = new PluginManager(service.store.directory, { state: () => service.publicState(false), tasks: () => service.store.state.tasks, runs: () => service.store.state.runs, task: (taskId) => service.task(taskId),
    saveTask: (input, taskId) => service.saveTask(input, taskId), sendTaskMessage: (taskId, input) => service.sendTaskMessage(taskId, input),
    registerCodeHost: (pluginId, provider) => { const remove = service.codeHosts.register(pluginId, provider); service.pluginsChanged(); return () => { remove(); service.pluginsChanged(); }; },
    onChange: (listener) => { service.on('change', listener); return () => { service.off('change', listener); }; } });
  service.pluginPrompt = (task, run) => plugins.promptContributions(task, run);
  service.pluginEnabled = (id) => plugins.isEnabled(id);
  await plugins.start();
  const directory = auth.store && new Directory(auth.store, { methods: () => auth.methods(), projects: () => service.store.state.projects, project: (projectId) => service.project(projectId), setProjectTeam: (projectId, teamId) => service.setProjectTeam(projectId, teamId), audit: (type, message, data) => service.audit(type, message, data) });
  const app: RouteServices = { service, errorLog, plugins, tokenUsage, auth, directory, providerDetector: new ProviderDetector(options.providerDetection),
    // The plugin development skill is installed for Codex and Claude Code at user scope, like `aiws agent-skills install --skill aiws-plugin-development`.
    async pluginSkill(install, force = false) {
      const targets = agentSkillTargets('aiws-plugin-development', 'all', 'user', process.cwd(), options.skills?.home);
      let result; try { result = await manageAgentSkills('aiws-plugin-development', targets, { install, force }); } catch (error) { throw new ControlError((error as Error).message, 409); }
      if (install) service.skillDiscovery.invalidate();
      return { skill: 'aiws-plugin-development', targets: result, installed: result.every((target) => target.files.every((file) => file.state === 'current')), modified: result.some((target) => target.files.some((file) => file.state === 'modified')) };
    } };
  // AIWS_UI_BUNDLE=off serves the individual UI files even when a current bundle exists.
  const bundleDir = process.env.AIWS_UI_BUNDLE === 'off' ? undefined : options.uiBundleDir ?? (options.staticDir ? undefined : await packageResource('dist', 'ui-bundle'));
  const assets = new StaticAssets(resolve(options.staticDir ?? await packageResource('control-ui')), (id, path) => plugins.asset(id, path), bundleDir && resolve(bundleDir));
  const streams = new EventStreams(), patches = new StatePatches(service.metrics.recorder), guard = requestGuard(host, undefined, auth.publicUrl && new URL(auth.publicUrl).hostname);

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.setHeader(name, value);
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
    guard.host(request, url);
    const path = requestPath(url), method = request.method ?? 'GET';
    if (path === '/api/health') { sendJson(response, 200, { ok: true, service: 'aiws-control', schemaVersion: 1 }); return; }
    if (path.startsWith('/auth/') && await authNavigation(auth, request, response, url, path)) return;
    if (!path.startsWith('/api/')) { await assets.serve(request, response, path, url.searchParams.has('v')); return; }
    guard.origin(request);
    // EventSource cannot send headers, so only the event stream accepts the token as a query parameter.
    const bearer = request.headers.authorization?.startsWith('Bearer ') ? request.headers.authorization.slice(7) : undefined;
    const context = new RouteContext(request, response, url, path, method, app);
    // A run token reaches only its own run's requests, also on a service without a control token; an ended or unknown one is refused.
    if (RunTokens.looksLike(bearer)) {
      const grant = service.runTokens.verify(bearer);
      if (!grant) throw new ControlError('The run token is not valid: its run or process has ended, or it expired.', 401);
      if (!await tokenAllows(grant, { method, parts: context.parts, body: () => context.body(), questionRun: (id) => service.store.state.questions.find((question) => question.id === id)?.runId })) throw new ControlError('A run token reaches only its own run.', 403);
      context.principal = { kind: 'run', grant };
    } else if (!PUBLIC_AUTH_REQUESTS.has(`${method} ${path}`)) context.principal = auth.authenticate(request, method, bearer ?? (path === '/api/events' ? url.searchParams.get('token') ?? undefined : undefined));
    if (path === '/api/events' && method === 'GET') { patches.reset(); streams.open(request, response, { type: 'state', state: service.publicState(), revision: service.stateRevision() }); return; }
    const routes = context.resource && Object.hasOwn(ROUTES, context.resource) ? ROUTES[context.resource] : undefined;
    if (!routes || !await routes(context)) throw new ControlError('API endpoint not found.', 404);
  }
  const server = createServer((request, response) => { void handle(request, response).catch((error: unknown) => { if (!(error instanceof ControlError) || error.statusCode >= 500) errorLog.error(error, `${request.method} ${loggedUrl(request.url)}`); sendError(response, error); }); });
  const voiceRelay = new VoiceRelay({ authorize(request, url) { guard.host(request, url); guard.origin(request); auth.authenticate(request, 'GET', url.searchParams.get('token') ?? undefined); } });
  attachVoiceRelay(server, voiceRelay);

  // Broadcasts are patches against the previous one; a client applies them to the full state it received on connect.
  service.on('change', (state: Record<string, unknown>, delta?: unknown, dirty?: DirtyRecords) => { if (streams.size) streams.send('state', { ...patches.next(state, dirty), revision: service.stateRevision(), ...(delta ? { delta } : {}) }); else patches.reset(); });
  for (const type of ['terminal', 'shells', 'files', 'update', 'draft', 'organize'] as const) service.on(type, (value: object) => streams.send(type, value));
  plugins.on('plugins', (value: { id: string }) => { streams.send('plugins', value); service.pluginsChanged(); });
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => { server.off('error', reject); resolve(); }); });
  } catch (error) { await plugins.close(); await service.close(); await auth.close(); throw error; }
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No HTTP listening address.');
  const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host}:${address.port}`;
  service.setConnection(options.controlUrl ?? url, token);
  service.store.advertise(url);
  let closing: Promise<void> | undefined;
  return { server, service, plugins, auth, url, close: () => {
    closing ??= (async () => {
      streams.close(); voiceRelay.close();
      const stopped = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      server.closeIdleConnections(); await plugins.close(); await service.close(); await auth.close(); await stopped;
    })(); return closing;
  } };
}

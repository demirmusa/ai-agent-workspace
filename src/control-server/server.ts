import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { configuredAgentUrl, CONTROL_DATA_ENV, CONTROL_TOKEN_ENV, DEFAULT_CONTROL_PORT } from '../shared/core/control-endpoint.js';
import { ControlService, type ControlServiceOptions } from './service.js';
import { transferLimitsFromEnv } from './service/run-transfer.js';
import { ControlError, type ControlState } from './types.js';
import { providerNotAdded } from './provider-args.js';
import { executionBackends } from './execution-backends/index.js';
import { TokenUsageMonitor, type TokenUsageOptions } from './token-usage.js';
import { ProviderDetector, type ProviderDetectionOptions } from './provider-detection.js';
import { attachVoiceRelay, VoiceRelay, VOICE_ROUTE } from './voice.js';
import { PluginManager } from './plugins.js';
import { agentSkillTargets, manageAgentSkills, syncProjectManagerSkill } from '../shared/core/agent-skills.js';
import { LOOPBACK_HOSTS, SECURITY_HEADERS, bearerToken, holdBody, listen, loggedUrl, proxyTrust, requestGuard, requestPath, sendError, sendJson } from './http/request.js';
import { isServicePath, uiAssets } from './http/static-assets.js';
import { StateStream } from './http/state-stream.js';
import type { BroadcastChanges } from './db/change-capture.js';
import type { JournalCursor, JournalEntries } from './store-journal.js';
import type { RecordViews } from './service/state-view.js';
import { RouteContext, routeKey, type RouteServices } from './http/routes/context.js';
import { Router } from './http/routes/index.js';
import { ROUTE_PERMISSIONS } from './http/routes/permissions.js';
import { auditSubject, recordRequest, ROUTE_AUDIT } from './http/routes/audit-rules.js';
import { auditActor, auditOrigin, requestSource } from './audit-log.js';
import { INVALID_RUN_TOKEN, RunTokens } from './run-tokens.js';
import { Authentication, signInOptionsFromEnv, type SignInOptions } from './auth/authentication.js';
import { ApiTokens } from './auth/api-tokens.js';
import { Directory } from './auth/directory.js';
import { ProviderCredentials } from './auth/provider-credentials.js';
import { Permissions } from './auth/permissions.js';
import { randomSecret } from '../shared/core/hash.js';
import { ErrorLog } from './error-log.js';
import { authNavigation } from './http/routes/auth.js';

/**
 * The local control server: wires the service, plugins and voice relay to HTTP, guards every request and dispatches /api routes.
 * `uiBundleDir` is the UI's production bundle; by default `dist/ui-bundle` of the package, unless `staticDir` names other UI files.
 * `ui: false` (AIWS_CONTROL_UI=off) runs the service without its UI: only the API, sign-in pages and plugin files, for a
 * separate UI server (`aiws control ui`, rust/crates/aiws-ui) or none at all.
 * `signIn` turns on multi-user sign-in (by default from the AIWS_AUTH_* environment; `null` keeps single-user mode); `fetch` is
 * how sign-in reaches the identity provider.
 */
export interface ControlServerOptions extends ControlServiceOptions { host?: string; port?: number; ui?: boolean; staticDir?: string; uiBundleDir?: string; tokenUsage?: TokenUsageOptions; providerDetection?: ProviderDetectionOptions; signIn?: SignInOptions | null; fetch?: typeof fetch }
export interface RunningControlServer { server: Server; service: ControlService; plugins: PluginManager; auth: Authentication; url: string; close(): Promise<void> }

/** The answer of a service without its UI to a request for a UI page. */
const HEADLESS = 'This service runs without its UI (AIWS_CONTROL_UI=off): open the UI server (aiws control ui) or use the CLI.';
/** AIWS_CONTROL_UI: `off` runs the service without its UI; empty or `on` serves it. */
export function uiFromEnv(value = process.env.AIWS_CONTROL_UI): boolean {
  const setting = value?.trim().toLowerCase() ?? '';
  if (setting !== '' && setting !== 'on' && setting !== 'off') throw new ControlError('AIWS_CONTROL_UI must be on or off.');
  return setting !== 'off';
}

export async function startControlServer(options: ControlServerOptions = {}): Promise<RunningControlServer> {
  const host = options.host ?? process.env.AIWS_CONTROL_HOST ?? '127.0.0.1';
  const port = options.port ?? Number(process.env.AIWS_CONTROL_PORT ?? DEFAULT_CONTROL_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ControlError('Invalid control server port.');
  const signIn = options.signIn === undefined ? signInOptionsFromEnv() : options.signIn ?? undefined;
  const proxies = proxyTrust(), ui = options.ui ?? uiFromEnv();
  // Agents call the service at the agent URL, so its host name passes the Host check (a Docker worker sends host.docker.internal).
  const agentUrl = configuredAgentUrl();
  const agentHost = agentUrl ? (() => { try { return new URL(agentUrl).hostname.replace(/^\[|\]$/g, ''); } catch { throw new ControlError('AIWS_CONTROL_AGENT_URL is not a valid URL.'); } })() : undefined;
  // With sign-in, the service's own agents and terminals still need a credential: without a configured control token they get one for this process only.
  const token = options.token ?? process.env[CONTROL_TOKEN_ENV] ?? (signIn ? randomSecret() : undefined);
  if (!LOOPBACK_HOSTS.includes(host) && !token) throw new ControlError('AIWS_CONTROL_TOKEN or sign-in (AIWS_AUTH_*) is required when listening beyond loopback.');
  // A client connects to a multi-user service with its API token in AIWS_CONTROL_TOKEN; that value is not this service's own token.
  if (ApiTokens.looksLike(token)) throw new ControlError('AIWS_CONTROL_TOKEN holds an API token, with which the CLI and the desktop app connect to a service; a service needs a control token of its own. Unset it or give it another value to start a service.');
  const dataDir = process.env[CONTROL_DATA_ENV];
  const service = await ControlService.open({ ...options, ...(token ? { token } : {}), teams: Boolean(signIn),
    ...(options.dataDir ? {} : dataDir ? { dataDir } : {}),
    ...(options.projectsRoot ? {} : process.env.AIWS_CONTROL_PROJECTS_ROOT ? { projectsRoot: process.env.AIWS_CONTROL_PROJECTS_ROOT } : {}),
    ...(options.worktreesRoot ? {} : process.env.AIWS_CONTROL_WORKTREES_ROOT ? { worktreesRoot: process.env.AIWS_CONTROL_WORKTREES_ROOT } : {}),
    transfer: { ...transferLimitsFromEnv(), ...options.transfer } });
  const errorLog = new ErrorLog(service.store.directory);
  let auth: Authentication, directory: Directory | undefined, credentials: ProviderCredentials | undefined;
  try {
    auth = new Authentication(signIn, { directory: service.store.directory, controlToken: token, codeHost: (id) => service.codeHosts.get(id), audit: (type, message, data, person) => service.audit(type, message, data, person), proxies, ...(options.fetch ? { fetch: options.fetch } : {}) });
    // Before anything waits: the ready queue's first tick already counts the team limits.
    directory = auth.store && new Directory(auth.store, { methods: () => auth.methods(), projects: () => service.store.state.projects, project: (projectId) => service.project(projectId), setProjectTeam: (projectId, teamId) => service.setProjectTeam(projectId, teamId), codeHost: (id) => service.codeHosts.get(id), audit: (type, message, data) => service.audit(type, message, data),
      concurrencyLimit: (value) => executionBackends.concurrencyLimit(value, service.store.state.settings.executionMode, 'Team maxConcurrent'), teamsChanged: () => service.teamsChanged() });
    // Teams' own provider credentials; without sign-in there are no teams and every run gets the installation's.
    credentials = auth.store && directory && new ProviderCredentials(auth.store, directory, { directory: service.store.directory, audit: (type, message, data) => service.audit(type, message, data), state: () => service.store.state, records: () => service.store.records });
    if (directory) { const teams = directory; service.teamOf = (project) => teams.teamOf(project); service.projectTeam = (project) => teams.projectTeam(project); }
    service.teamCredentials = credentials;
  } catch (error) { await service.close(); throw error; }
  try {
    await syncProjectManagerSkill(options.skills?.home);
    service.skillDiscovery.invalidate();
  } catch (error) { errorLog.error(error, 'Synchronizing the bundled AIWS project management skill'); }
  const tokenUsage = new TokenUsageMonitor(options.tokenUsage);
  // Quota triggers may ask the provider API: local data alone can hold a reset time that already passed. Providers check it only when stale.
  service.usageSource = async () => (await tokenUsage.scan(true)).providers;
  const plugins = new PluginManager(service.store.directory, { state: () => service.publicState(false), tasks: () => service.allTasks(), runs: () => service.allRuns(), taskPage: (query) => service.taskPage(query), runPage: (query) => service.runPage(query), task: (taskId) => service.task(taskId),
    saveTask: (input, taskId) => service.saveTask(input, taskId), sendTaskMessage: (taskId, input) => service.sendTaskMessage(taskId, input),
    registerCodeHost: (pluginId, provider) => { const remove = service.codeHosts.register(pluginId, provider); service.pluginsChanged(); return () => { remove(); service.pluginsChanged(); }; },
    findTask: (taskId) => service.store.records.task(taskId), findRun: (runId) => service.store.records.run(runId),
    onChange: (listener) => { const changed = (_state: unknown, _delta: unknown, changes: BroadcastChanges): void => listener(changes); service.on('change', changed); return () => { service.off('change', changed); }; } });
  service.pluginPrompt = (task, run) => plugins.promptContributions(task, run);
  service.pluginEnabled = (id) => plugins.isEnabled(id);
  await plugins.start();
  service.pluginsStarted();
  const permissions = new Permissions({ state: () => service.store.state, records: () => service.store.records, directory });
  // Code host triggers act as the person their account is linked to, with that person's roles.
  service.codeHostTrigger = (project, host, account, action) => permissions.codeHostTrigger(project, host, account, action);
  const stream = new StateStream({ service, permissions, auth, metrics: service.metrics.recorder });
  const app: RouteServices = { service, errorLog, plugins, tokenUsage, auth, directory, credentials, permissions, stream, providerDetector: new ProviderDetector(options.providerDetection),
    // The plugin development skill is installed for Codex and Claude Code at user scope, like `aiws agent-skills install --skill aiws-plugin-development`.
    async pluginSkill(install, force = false) {
      const targets = agentSkillTargets('aiws-plugin-development', 'all', 'user', process.cwd(), options.skills?.home);
      let result; try { result = await manageAgentSkills('aiws-plugin-development', targets, { install, force }); } catch (error) { throw new ControlError((error as Error).message, 409); }
      if (install) service.skillDiscovery.invalidate();
      return { skill: 'aiws-plugin-development', targets: result, installed: result.every((target) => target.files.every((file) => file.state === 'current')), modified: result.some((target) => target.files.some((file) => file.state === 'modified')) };
    } };
  const assets = await uiAssets(options, (id, path) => plugins.asset(id, path));
  const router = new Router(), guard = requestGuard(host, undefined, [auth.publicUrl && new URL(auth.publicUrl).hostname, agentHost], proxies.secret);
  // Before a request is authenticated nobody is known: a wrong token is recorded as coming from someone not signed in.
  const authenticate = (request: IncomingMessage, method: string, credential: string | undefined) => auditOrigin({ actor: auditActor({ kind: 'anonymous' }), source: requestSource(request, { kind: 'anonymous' }) }, () => auth.authenticate(request, method, credential));

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.setHeader(name, value);
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
    guard.host(request, url);
    const path = requestPath(url), method = request.method ?? 'GET';
    if (path === '/api/health') { sendJson(response, 200, { ok: true, service: 'aiws-control', schemaVersion: 1 }); return; }
    // Sign-in pages are opened in the browser: their records come from the app.
    if (path.startsWith('/auth/') && await auditOrigin({ actor: auditActor({ kind: 'anonymous' }), source: 'ui' }, () => authNavigation(auth, request, response, url, path))) return;
    if (!path.startsWith('/api/')) {
      if (!ui && !isServicePath(path)) throw new ControlError(HEADLESS, 404);
      await assets.serve(request, response, path, url.searchParams.has('v')); return;
    }
    guard.origin(request);
    // EventSource cannot send headers, so only the event stream accepts the token as a query parameter.
    const bearer = bearerToken(request);
    const context = new RouteContext(request, response, url, path, method, app);
    const found = router.find(method, context.parts.slice(1)), permission = found && ROUTE_PERMISSIONS[routeKey(found.route)];
    // A run token is checked against its grant (run-tokens.ts), also on a service without a control token; an ended or unknown one is refused.
    if (RunTokens.looksLike(bearer)) {
      const grant = service.runTokens.verify(bearer);
      if (!grant) throw new ControlError(INVALID_RUN_TOKEN, 401);
      context.principal = { kind: 'run', grant };
    } else if (permission !== 'public') context.principal = authenticate(request, method, bearer ?? (path === '/api/events' ? url.searchParams.get('token') ?? undefined : undefined));
    if (!found) throw new ControlError('API endpoint not found.', 404);
    context.args = found.args;
    // Every route passes the one permission check first (auth/permissions.ts); a route without a declared permission is refused.
    await permissions.authorize(context.principal, permission, context);
    // Everything the request causes is recorded with its principal and client (audit-log.ts); the route's audit rule records the request itself once it succeeded.
    const rule = ROUTE_AUDIT[routeKey(found.route)], subject = rule && auditSubject(service.store.state, service.store.records, context.args);
    await auditOrigin({ actor: auditActor(context.principal), source: requestSource(request, context.principal) }, async () => {
      await found.route.handle(context);
      if (rule && subject && response.statusCode < 400) await recordRequest(service.auditLog, context, rule, subject);
    });
  }
  const server = createServer((request, response) => { void handle(request, response).catch((error: unknown) => { if (!(error instanceof ControlError) || error.statusCode >= 500) errorLog.error(error, `${request.method} ${loggedUrl(request.url)}`); sendError(response, error); }); });
  // A body sent with `Expect: 100-continue` waits until the route reads it (http/request.ts), not until it arrives.
  server.on('checkContinue', (request: IncomingMessage, response: ServerResponse) => { holdBody(request, response); server.emit('request', request, response); });
  const voiceRelay = new VoiceRelay({ async authorize(request, url) {
    guard.host(request, url); guard.origin(request);
    const principal = authenticate(request, 'GET', url.searchParams.get('token') ?? undefined);
    await permissions.authorize(principal, ROUTE_PERMISSIONS[VOICE_ROUTE], { method: 'GET', parts: requestPath(url).split('/').filter(Boolean), args: {}, query: url.searchParams, body: async () => undefined });
    // Dictation uses one of the AI providers, so only an added one.
    if (providerNotAdded(service.store.state.settings, url.searchParams.get('provider'))) throw new ControlError('The voice provider is not added in work settings.', 409);
  } });
  attachVoiceRelay(server, voiceRelay);

  // Broadcasts are patches against the previous one; a client applies them to the full state it received on connect.
  service.on('change', (state: ControlState, delta: JournalEntries | undefined, changes: BroadcastChanges, cursor: JournalCursor, records: RecordViews | undefined) => stream.change(state, delta, changes, cursor, records));
  service.on('update', (value: object, cursor?: JournalCursor) => stream.send('update', value, cursor));
  for (const type of ['terminal', 'shells', 'files', 'draft', 'organize'] as const) service.on(type, (value: object) => stream.send(type, value));
  plugins.on('plugins', (value: { id: string }) => { stream.send('plugins', value); service.pluginsChanged(); });
  let url: string;
  try { url = await listen(server, host, port); } catch (error) { await plugins.close(); await service.close(); await auth.close(); throw error; }
  service.setConnection(options.controlUrl ?? url, token);
  service.store.advertise(url);
  let closing: Promise<void> | undefined;
  return { server, service, plugins, auth, url, close: () => {
    closing ??= (async () => {
      stream.close(); voiceRelay.close();
      const stopped = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      server.closeIdleConnections(); await plugins.close(); await service.close(); await auth.close(); await stopped;
    })(); return closing;
  } };
}

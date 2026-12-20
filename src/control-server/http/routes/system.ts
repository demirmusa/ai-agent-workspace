import { ControlError } from '../../types.js';
import { QUESTION_POLL_QUERY } from '../../service/questions.js';
import { dashboardQuery, questionPageQuery } from '../page-query.js';
import { aiProviders } from '../../ai-providers/index.js';
import { listAgentTemplates } from '../../agent-templates.js';
import { browseDirectories } from '../../directories.js';
import { MAX_ATTACHMENT_BODY } from '../../attachments.js';
import { GENERAL_WORKSPACE_ID } from '../../service/common.js';
import { WEBHOOK_BODY_BYTES } from '../../service/code-host-webhooks.js';
import { readRawBody } from '../request.js';
import { personOf } from '../../auth/permissions.js';
import { route, type Route, type RouteContext } from './context.js';

/** Control-center wide API: state, metrics, settings, providers, attachments, live sessions, code hosts, repository and questions. */
const refresh = (c: RouteContext): boolean => c.query.get('refresh') === '1';

/** A provider of the accounts and models routes; unknown names are not found. */
const provider = (c: RouteContext): string => { const id = c.args.provider!; if (!/^[a-z]+$/.test(id)) throw new ControlError('API endpoint not found.', 404); return id; };
/** The provider's account manager: its accounts, installing and uninstalling it, adding the current login, switching the default login and removing one. */
function accounts(c: RouteContext): NonNullable<ReturnType<typeof aiProviders.require>['accounts']> {
  const item = aiProviders.require(provider(c));
  if (!item.accounts) throw new ControlError(`${item.name} has no accounts to manage.`, 404);
  return item.accounts;
}

export const systemRoutes: readonly Route[] = [
  /** ?refresh=1 allows a throttled remote check, ?refresh=force (the dialog's Yenile) skips the throttle; ?provider= scans one provider. Only added providers are listed. */
  route('GET', 'token-usage', async (c) => {
    const mode = c.query.get('refresh'), settings = c.service.store.state.settings, scanned = aiProviders.list().find((item) => item.id === c.query.get('provider'))?.id;
    return c.send(200, await c.app.tokenUsage.scan(mode === '1' || mode === 'force', settings.usageFooter?.hidden ?? [], { force: mode === 'force', only: settings.addedProviders, ...(scanned ? { provider: scanned } : {}) }));
  }),
  route('GET', 'providers', (c) => c.send(200, aiProviders.info())),
  route('GET', 'providers/detect', async (c) => c.send(200, await c.app.providerDetector.detect(c.service.store.state.settings.customProviders, refresh(c)))),
  route('GET', 'providers/:provider/accounts', async (c) => c.send(200, await accounts(c).status(refresh(c) ? 0 : 60_000))),
  route('POST', 'providers/:provider/accounts/install', async (c) => { const manager = accounts(c); await c.body(); return c.send(200, await manager.install()); }),
  route('POST', 'providers/:provider/accounts/uninstall', async (c) => { const manager = accounts(c); await c.body(); return c.send(200, await manager.uninstall()); }),
  route('POST', 'providers/:provider/accounts/current', async (c) => { const manager = accounts(c); await c.body(); return c.send(200, await manager.addCurrent()); }),
  route('POST', 'providers/:provider/accounts/:account/switch', async (c) => { const manager = accounts(c); await c.body(); return c.send(200, await manager.switch(c.args.account!)); }),
  route('DELETE', 'providers/:provider/accounts/:account', async (c) => c.send(200, await accounts(c).remove(c.args.account!))),
  route('POST', 'providers/:provider/models/refresh', async (c) => { const id = provider(c); await c.body(); return c.send(200, await c.service.refreshProviderModels(id)); }),
  /** The control UI reports its uncaught errors and error banners here so their stack traces reach the log file. */
  route('POST', 'client-errors', async (c) => {
    const body = await c.body() as Record<string, unknown>, text = (value: unknown): string => typeof value === 'string' ? value : '';
    c.app.errorLog.write({ source: 'ui', message: text(body.message), stack: text(body.stack), context: text(body.context) });
    return c.ok();
  }),
  /** The unsaved new-task form, so it survives a crash or restart of the app; each signed-in person has their own. */
  route('GET', 'task-draft', (c) => c.send(200, { draft: c.service.taskDraft.get(personOf(c.principal)) })),
  route('PUT', 'task-draft', async (c) => c.send(200, { draft: c.service.taskDraft.save(await c.body(), personOf(c.principal)) })),
  route('DELETE', 'task-draft', (c) => { c.service.taskDraft.clear(personOf(c.principal)); return c.ok(); }),
  /** Read-only rolling measurements of the service (event-loop delay, broadcasts, saves, terminal traffic, PTYs) for `npm run perf:snapshot`. */
  route('GET', 'system/metrics', (c) => c.send(200, c.service.metricsReport())),
  /** The Jobs and pods of the active execution mode's workers, leftovers included (execution-backends/types.ts WorkersReport); 409 without such workers. */
  route('GET', 'system/workers', async (c) => c.send(200, await c.service.workers())),
  /** Returns the database's free space to the file system now. */
  route('POST', 'system/vacuum', async (c) => { await c.body(); return c.send(200, await c.service.store.vacuum()); }),
  /** The live state (service/state-view.ts liveRecords); `?all=1` holds every task, run and question as well, for older clients. */
  route('GET', 'state', (c) => c.send(200, { ...c.app.permissions.visibleState(c.service.publicState(c.query.get('journal') !== '0', c.query.get('all') === '1' || c.query.get('all') === 'true'), c.access), revision: c.service.stateRevision() })),
  /** The Server-Sent Events feed: the state the listener may see, then its changes. EventSource cannot send headers, so it may carry the token as ?token=. */
  route('GET', 'events', (c) => { c.app.stream.open(c.request, c.response, c.principal); }),
  route('PUT', 'events', async (c) => { c.app.stream.subscribe(c.access.key, await c.body()); return c.ok(); }),
  route('GET', 'settings', (c) => c.send(200, c.service.publicState(false).settings)),
  route('PATCH', 'settings', async (c) => c.send(200, c.service.updateSettings(await c.body()))),
  route('POST', 'attachments', async (c) => c.send(201, await c.service.uploadAttachment(await c.body(MAX_ATTACHMENT_BODY)))),
  route('GET', 'attachments/:attachment', async (c) => {
    const file = await c.service.attachments.read(c.args.attachment!);
    c.response.writeHead(200, { 'Content-Type': file.type, ...(file.type.startsWith('image/') ? {} : { 'Content-Disposition': 'attachment' }), 'Cache-Control': 'private, no-store' }); c.response.end(file.data);
  }),
  /** ?scope=managed: only the service's own runs (their provider session names), without the machine-wide scan for sessions started outside the app. */
  route('GET', 'live-sessions', async (c) => c.send(200, await c.service.liveSessionsPage(c.query.get('scope') !== 'managed'))),
  route('GET', 'live-sessions/:session', async (c) => { const source = await c.service.liveSessions.scope(c.args.session!); return c.send(200, { ...await c.service.history.readPointer(source.pointer, c.params()), session: source.item }); }),
  route('GET', 'live-sessions/:session/agents', async (c) => { const source = await c.service.liveSessions.scope(c.args.session!); return c.send(200, await c.service.agentGraph.tree(source.project, { sourceId: c.args.session! })); }),
  route('GET', 'live-sessions/:session/agents/:agent/transcript', async (c) => { const source = await c.service.liveSessions.scope(c.args.session!); return c.send(200, await c.service.agentGraph.transcript(source.project, { sourceId: c.args.session! }, c.args.agent!, c.params())); }),
  route('GET', 'directories', async (c) => c.send(200, await browseDirectories(c.service.store.state.projects.map((project) => project.repositoryPath), c.params()))),
  route('GET', 'terminal-agents', async (c) => c.send(200, await c.service.projectTerminals.agents(refresh(c)))),
  route('GET', 'agent-templates', async (c) => c.send(200, await listAgentTemplates())),
  route('POST', 'repository/branches', async (c) => c.send(200, c.service.repositoryBranches(await c.body()))),
  route('POST', 'repository/detect', async (c) => c.send(200, await c.service.detectRepository(await c.body()))),
  /** Registered code hosts, and the sign-in of one. */
  route('GET', 'code-hosts', (c) => c.send(200, c.service.codeHosts.info())),
  route('GET', 'code-hosts/polling', (c) => c.send(200, c.service.codeHostPolling())),
  route('GET', 'code-hosts/:host/auth', async (c) => c.send(200, await c.service.codeHostAuth(c.args.host!))),
  route('POST', 'code-hosts/:host/authorize', async (c) => { await c.body(); return c.send(200, await c.service.authorizeCodeHost(c.args.host!)); }),
  route('GET', 'code-hosts/:host/repositories', async (c) => c.send(200, await c.service.codeHostRepositories(c.args.host!))),
  /**
   * A code host's webhook delivery. Public (no session, token or CSRF header): the host's signature over the raw body is
   * the only credential, checked before anything reads the body as JSON. The host is checked before the body is read.
   */
  route('POST', 'code-hosts/:host/webhook', async (c) => {
    const host = c.service.codeHostWebhookHost(c.args.host!);
    const body = await readRawBody(c.request, WEBHOOK_BODY_BYTES);
    return c.send(202, { ok: true, ...await c.service.receiveCodeHostWebhook(host, { headers: { ...c.request.headers }, body }) });
  }),
  route('GET', 'workspace', (c) => c.send(200, c.service.project(GENERAL_WORKSPACE_ID))),
  /** A page of questions, newest first (`{ items, nextCursor, total }`, http/page-query.ts). */
  route('GET', 'questions', (c) => c.send(200, c.service.questionPage(questionPageQuery(c)))),
  route('GET', 'dashboard', (c) => c.send(200, c.service.dashboard(dashboardQuery(c)))),
  route('GET', 'questions/:question', (c) => {
    const { store } = c.service, question = store.records.question(c.args.question!);
    if (!question) throw new ControlError('Question not found.', 404);
    // A pending worker poll needs only the current statuses, with no page count, save or full run payload.
    const polling = c.query.get(QUESTION_POLL_QUERY) === '1';
    if (!polling || question.status !== 'pending') store.commitPending();
    if (!polling) return c.send(200, question);
    const { status, answer } = question;
    if (status !== 'pending') return c.send(200, { status, answer });
    const run = store.records.run(question.runId);
    if (!run || run.taskId !== question.taskId) throw new ControlError('Run not found.', 404);
    return c.send(200, { status, answer, runStatus: run.status });
  }),
  route('POST', 'questions/:question/answer', async (c) => c.send(200, c.service.answer(c.args.question!, await c.body()))),
];

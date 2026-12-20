import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { ControlError } from '../../types.js';
import { agentImagePath, MAX_ATTACHMENT_BODY } from '../../attachments.js';
import { BUNDLE_CONTENT_TYPE, RESULT_BUNDLE_TYPES, SOURCE_HEADERS } from '../../service/run-transfer-protocol.js';
import { receiveFile, sendFile } from '../request.js';
import { route, type Route, type RouteContext } from './context.js';
import { runPageQuery, TASK_PAGE_PARAMETERS, taskPageQuery } from '../page-query.js';

/** Task and run API: task CRUD, runs and their terminals, history, changes, sending messages and agent graphs (the journal is in journal.ts). */
const task = (c: RouteContext): string => c.args.task!;
const run = (c: RouteContext): string => c.args.run!;

async function taskSearch(c: RouteContext): Promise<unknown> {
  const query = c.query, optional = (name: string) => query.has(name) ? { [name]: query.get(name)! } : {};
  return c.send(200, await c.service.searchTasks({ projectId: query.get('projectId') ?? '', q: query.get('q') ?? '', ...optional('excludeTaskId'), ...(query.has('limit') ? { limit: Number(query.get('limit')) } : {}), ...optional('cursor') }));
}

const taskRoutes: Route[] = [
  route('POST', 'tasks/archive', async (c) => c.send(200, c.service.setTasksArchived(await c.body()))),
  route('POST', 'tasks/reorder', async (c) => c.send(200, c.service.reorderReadyTasks(await c.body()))),
  route('GET', 'tasks/search', taskSearch),
  /** A page of tasks (`{ items, nextCursor, total }`, http/page-query.ts); without paging parameters every task, as before paging. */
  route('GET', 'tasks', (c) => {
    if (TASK_PAGE_PARAMETERS.some((name) => c.query.has(name))) return c.send(200, c.service.taskPage(taskPageQuery(c)));
    const projectId = c.query.get('projectId');
    return c.send(200, c.access.inProjects(c.service.publicState(false, true).tasks.filter((item) => projectId === null || item.projectId === projectId)));
  }),
  route('POST', 'tasks', async (c) => c.send(201, await c.service.saveTask(await c.body()))),
  route('GET', 'tasks/:task', (c) => c.send(200, c.service.task(task(c)))),
  route('PATCH', 'tasks/:task', async (c) => c.send(200, await c.service.saveTask(await c.body(), task(c)))),
  route('DELETE', 'tasks/:task', async (c) => { if (c.query.get('deleteIssue') === 'true') await c.service.deleteTaskWithIssue(task(c)); else c.service.deleteTask(task(c)); return c.ok(); }),
  route('GET', 'tasks/:task/history', async (c) => { const { project, sourceId } = c.service.taskHistoryContext(task(c)); return c.send(200, await c.service.history.detail(project, sourceId, c.params())); }),
  route('GET', 'tasks/:task/history/agents', async (c) => { const { project, sourceId } = c.service.taskHistoryContext(task(c)); return c.send(200, await c.service.agentGraph.tree(project, { sourceId })); }),
  route('GET', 'tasks/:task/history/agents/:agent/transcript', async (c) => { const { project, sourceId } = c.service.taskHistoryContext(task(c)); return c.send(200, await c.service.agentGraph.transcript(project, { sourceId }, c.args.agent!, c.params())); }),
  route('POST', 'tasks/:task/fork', async (c) => c.send(201, await c.service.forkTask(task(c), await c.body()))),
  route('POST', 'tasks/:task/run', async (c) => {
    const input = await c.body() as { queueIfBusy?: unknown };
    return c.send(201, input?.queueIfBusy === true ? await c.service.startTaskOrQueue(task(c), input) : await c.service.startQueuedTask(task(c), input));
  }),
  route('POST', 'tasks/:task/restart', (c) => c.send(201, c.service.restartTask(task(c)))),
  route('POST', 'tasks/:task/transfer-session', async (c) => c.send(201, await c.service.transferTaskSession(task(c), await c.body()))),
  route('POST', 'tasks/:task/handoff', async (c) => c.send(201, await c.service.handoffTask(task(c), await c.body()))),
  route('POST', 'tasks/:task/handoff/dismiss', async (c) => { await c.body(); return c.send(200, c.service.dismissHandoff(task(c))); }),
  route('POST', 'tasks/:task/resume-session', async (c) => c.send(201, await c.service.resumeTaskSession(task(c), await c.body()))),
  route('GET', 'tasks/:task/changes', async (c) => c.send(200, c.query.has('file') ? await c.service.changeFile({ taskId: task(c) }, c.query.get('file')) : await c.service.taskChanges(task(c)))),
  route('POST', 'tasks/:task/changes', async (c) => { const input = await c.body() as { file?: unknown; action?: unknown }; return c.send(200, await c.service.changeFile({ taskId: task(c) }, input?.file, input?.action)); }),
  route('POST', 'tasks/:task/messages', async (c) => c.send(201, await c.service.sendTaskMessage(task(c), await c.body()))),
];

/** Run actions answered with the service's result; the body is passed on where the action takes input. */
const RUN_ACTIONS: Record<string, (c: RouteContext, runId: string) => Promise<unknown>> = {
  complete: async (c, runId) => c.service.complete(runId, await c.body()),
  reply: async (c, runId) => c.service.reply(runId, await c.body()),
  session: async (c, runId) => c.service.reportSession(runId, await c.body()),
  pause: (c, runId) => c.service.pause(runId),
  resume: (c, runId) => c.service.resume(runId),
  stop: (c, runId) => c.service.stop(runId),
  interrupt: async (c, runId) => c.service.interrupt(runId),
  'deliver-now': async (c, runId) => c.service.deliverNow(runId),
  command: async (c, runId) => c.service.command(runId, await c.body()),
  'session-terminal': async (c, runId) => { await c.body(); return c.service.openRunSessionTerminal(runId); },
};
/** Terminal actions of a run, also under runs/:run/terminal/. */
const TERMINAL_ACTIONS: Record<string, (c: RouteContext, runId: string) => Promise<void>> = {
  input: async (c, runId) => { c.service.input(runId, await c.body()); },
  clear: async (c, runId) => { c.service.clearTerminal(runId); },
  resize: async (c, runId) => { c.service.resize(runId, await c.body()); },
};

const runRoutes: Route[] = [
  route('POST', 'runs/:run/images', async (c) => {
    const { service } = c, item = service.run(run(c));
    if (!item.inputDirectory || item.terminalMode !== 'pty' || !['running', 'waiting'].includes(item.status)) throw new ControlError('An active terminal is required.', 409);
    const image = await service.attachments.upload(await c.body(MAX_ATTACHMENT_BODY));
    const paths = service.agentPaths(item);
    await service.attachments.materialize(image.url, item.inputDirectory, paths);
    return c.send(201, { ...image, path: agentImagePath(paths, image.id) });
  }),
  route('GET', 'runs/:run/agents', async (c) => { const item = c.service.run(run(c)); return c.send(200, await c.service.agentGraph.tree(c.service.runProject(item), { run: item, events: c.service.runEvents(item.id) })); }),
  route('GET', 'runs/:run/agents/:agent/transcript', async (c) => { const item = c.service.run(run(c)); return c.send(200, await c.service.agentGraph.transcript(c.service.runProject(item), { run: item, events: c.service.runEvents(item.id) }, c.args.agent!, c.params())); }),
  route('GET', 'runs/:run/context', async (c) => c.send(200, await c.service.runContext(run(c), c.query.get('agent') || undefined))),
  route('POST', 'runs/:run/context', async (c) => c.send(200, await c.service.openRunContextFile(run(c), await c.body()))),
  /** A page of runs, newest first (`{ items, nextCursor, total }`, http/page-query.ts). */
  route('GET', 'runs', (c) => c.send(200, c.service.runPage(runPageQuery(c)))),
  route('GET', 'runs/:run', (c) => c.send(200, c.service.run(run(c)))),
  /** The run's newest worker (execution-backends/types.ts RunWorkerReport); its output stays in `runs/:run/events`. 409 when its execution mode has no workers. */
  route('GET', 'runs/:run/worker', async (c) => c.send(200, await c.service.runWorker(run(c)))),
  // The bootstrap message only names the prompt file; this lets the console show what the agent was given.
  route('GET', 'runs/:run/prompt', async (c) => {
    const item = c.service.run(run(c)); if (!item.inputDirectory) throw new ControlError('This run has no prompt file.', 404);
    const path = resolve(item.inputDirectory, 'prompt.md'); const text = await readFile(path, 'utf8').catch(() => { throw new ControlError('Prompt file not found.', 404); });
    return c.send(200, { runId: item.id, path, text });
  }),
  // Workspace transfer of remote workers (service/run-transfer.ts): the run input, the source and the result.
  route('GET', 'runs/:run/workspace/input', (c) => {
    const archive = c.service.runTransfer.input(run(c));
    c.response.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(archive.length), 'Cache-Control': 'no-store' }); c.response.end(archive);
  }),
  route('GET', 'runs/:run/workspace/source', async (c) => {
    const transfer = c.service.runTransfer, bundle = await transfer.source(run(c));
    try { await sendFile(c.response, bundle.path, bundle.size, { 'Content-Type': BUNDLE_CONTENT_TYPE, [SOURCE_HEADERS.branch]: bundle.branch, [SOURCE_HEADERS.commit]: bundle.commit }, transfer.limits.timeoutMs); }
    finally { bundle.remove(); }
  }),
  route('POST', 'runs/:run/workspace/result', async (c) => {
    const transfer = c.service.runTransfer, principal = c.principal;
    // A worker's run token must still be valid when the branch moves, not only when the upload started.
    const holds = principal.kind === 'run' ? () => c.service.runTokens.holds(principal.grant) : () => true;
    return c.send(200, await transfer.receiveResult(run(c), c.query.get('base'), (path) => receiveFile(c.request, c.response, path, { maximum: transfer.limits.maxBytes, timeoutMs: transfer.limits.timeoutMs, types: RESULT_BUNDLE_TYPES }), holds));
  }),
  route('GET', 'runs/:run/terminal', (c) => c.send(200, c.service.terminal(run(c)))),
  ...Object.entries(TERMINAL_ACTIONS).flatMap(([action, perform]) => [`runs/:run/${action}`, `runs/:run/terminal/${action}`].map((path) => route('POST', path, async (c) => { await perform(c, run(c)); return c.ok(); }))),
  route('POST', 'runs/:run/questions', async (c) => c.send(201, c.service.ask(run(c), await c.body()))),
  ...Object.entries(RUN_ACTIONS).map(([action, perform]) => route('POST', `runs/:run/${action}`, async (c) => c.send(200, await perform(c, run(c))))),
];

export const taskRunRoutes: readonly Route[] = [...taskRoutes, ...runRoutes];

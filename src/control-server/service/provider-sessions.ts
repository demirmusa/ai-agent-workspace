import { homedir } from 'node:os';
import { titleText } from '../history-records.js';
import { compactedContext } from '../agent-handoff.js';
import { aiProviders } from '../ai-providers/index.js';
import { executionBackends } from '../execution-backends/index.js';
import { compactConversation } from '../history-compact.js';
import type { HistoricalSession, HistoryProvider, Project, Run, Task, TerminalMode } from '../types.js';
import { ControlError } from '../types.js';
import type { HistoryTaskImporter } from '../history-import.js';
import type { SessionHistory } from '../history.js';
import type { LiveSessions } from '../live-sessions.js';
import { TERMINAL_TASK_MESSAGE, type ProjectTerminal, type ProjectTerminals } from '../project-terminals.js';
import { jsonObject } from '../validation.js';
import { text } from './common.js';
import type { ControlContext } from './context.js';
import { readSessionTranscript } from './provider-history.js';
import type { Conversations } from './conversations.js';

export interface ProviderSessionDependencies {
  history: SessionHistory;
  liveSessions: LiveSessions;
  historyImporter: HistoryTaskImporter;
  projectTerminals: ProjectTerminals;
  conversations: Conversations;
  createTask(input: unknown): Task;
  sendTaskMessage(taskId: string, input: unknown): Promise<unknown>;
  resumeTaskSession(taskId: string, input: unknown): Promise<{ task: Task; run?: Run }>;
}

/** Provider sessions outside AIWS tasks: live sessions, resuming a session from history, and agent terminals that become tasks. */
export class ProviderSessions {
  constructor(private readonly ctx: ControlContext, private readonly deps: ProviderSessionDependencies) {}

  taskHistoryContext(taskId: string): { project: Project; sourceId: string } {
    const task = this.ctx.task(taskId), source = task.externalHistory ?? task.historyResume;
    if (!source?.sourceId) throw new ControlError('This task has no source session history.', 404);
    // Imported history belongs to the original project; a managed continuation
    // belongs to the workspace where its provider session was verified.
    return { project: task.externalHistory ? this.ctx.project(task.projectId) : this.ctx.taskWorkspace(task), sourceId: source.sourceId };
  }
  /** `external` false: only the service's own runs, for a task console, without the machine-wide scan or the imported-task reconciliation that needs it. */
  async liveSessionsPage(external = true): Promise<Awaited<ReturnType<LiveSessions['state']>>> {
    const state = this.ctx.state, { history, historyImporter } = this.deps;
    const before = new Map(this.ctx.records.runs({ unfinished: true }).map((run) => [run.id, JSON.stringify(run.executionInfo)]));
    const page = await this.deps.liveSessions.state(external);
    const updated = [...before.keys()].flatMap((id) => { const run = this.ctx.records.run(id); return run && before.get(id) !== JSON.stringify(run.executionInfo) ? [run] : []; });
    if (updated.length) this.ctx.changed({ runs: updated });
    if (!external) return page;
    const pages = this.ctx.store.pages();
    for (const project of state.projects) {
      const sessions: HistoricalSession[] = [];
      for (const id of pages.importedSources(project.id, 100)) { try { sessions.push((await history.resolve(project, id)).session); } catch { /* A removed session file is reconciled as missing. */ } }
      if (sessions.length) await historyImporter.reconcile(project, sessions);
    }
    return page;
  }
  async terminalHistory(projectId: string, provider: unknown, { sourceId, cursor }: { sourceId?: string; cursor?: string | null } = {}) {
    const project = this.ctx.project(projectId);
    if (!aiProviders.has(provider)) throw new ControlError('Unknown terminal provider.');
    const agent = aiProviders.require(provider);
    if (aiProviders.isHistoryProvider(provider)) {
      const history = this.deps.history;
      const page = sourceId ? { items: [(await history.resolve(project, sourceId)).session], nextCursor: null } : await history.list(project, { provider, cursor, refresh: !cursor });
      return { items: page.items.filter(item => item.canResume && item.provider === provider), nextCursor: page.nextCursor };
    }
    const items = await agent.terminalHistory?.(agent.homeDirectory(process.env, homedir()), project.repositoryPath, sourceId) ?? [];
    return { nextCursor: null, items: items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(item => ({
      ...item, id: item.sessionId, cwd: project.repositoryPath, title: titleText(item.title) || `${agent.name} · ${item.sessionId.slice(0, 8)}`,
    })) };
  }
  async createTerminal(projectId: string, input: unknown): Promise<ProjectTerminal> {
    const { ctx, deps } = this, project = ctx.project(projectId), value = jsonObject(input);
    if (value.historyId === undefined) return deps.projectTerminals.create(project, value);
    const provider = value.provider;
    if (value.kind !== 'agent' || !aiProviders.has(provider) || typeof value.historyId !== 'string' || !value.historyId) throw new ControlError('Invalid terminal history selection.');
    const { items: [session] } = await this.terminalHistory(projectId, provider, { sourceId: value.historyId });
    if (!session) throw new ControlError('Session not found in this project.', 404);
    const { sessionId, cwd, title } = session;
    await deps.projectTerminals.waitForSessionRelease(projectId, provider, sessionId);
    const open = deps.projectTerminals.list(projectId).find(run => run.provider === provider && run.sessionId === sessionId && run.status === 'running');
    if (open) return open;
    if (aiProviders.isHistoryProvider(provider)) await this.checkSessionAvailable(project, provider, sessionId);
    return deps.projectTerminals.create(project, { kind: 'agent', provider, title }, { sessionId, workspacePath: cwd });
  }
  private async checkSessionAvailable(project: Project, provider: HistoryProvider, sessionId: string) {
    const { ctx, deps } = this;
    if (await deps.liveSessions.activity(project, provider, sessionId, { fresh: true }) !== null) throw new ControlError('This provider session is open in another native terminal. Watch it in Live Sessions and continue there until that terminal closes.', 409);
    const matching = ctx.records.tasks({ resumedSession: { provider, sessionId } });
    const duplicate = matching.find((task) => ctx.project(task.projectId).repositoryPath === project.repositoryPath && (task.status === 'ready' || Boolean(task.currentRunId && ctx.busy(ctx.run(task.currentRunId)))));
    if (duplicate) throw new ControlError(`This session is already queued or open in task ${duplicate.id}${duplicate.currentRunId ? `, run ${duplicate.currentRunId}` : ''}. Open that task instead.`, 409);
    return matching;
  }
  async resumeSession(projectId: string, sourceId: string, input: unknown): Promise<{ task: Task; run?: Run }> {
    const { ctx, deps } = this, state = ctx.state;
    const value = jsonObject(input); const project = ctx.project(projectId); const pointer = await deps.history.resolve(project, sourceId);
    if (ctx.closing) throw new ControlError('Service is shutting down.', 409);
    if (!executionBackends.capabilities(state.settings.executionMode).host) throw new ControlError('Historical host sessions can currently resume in native execution mode. Switch execution mode to native on the machine that owns this provider history.', 409);
    const message = text(value.message, 'message', 100000, '').trim(); const terminalMode = value.terminalMode ?? 'pty';
    if (!['pty', 'stream'].includes(String(terminalMode))) throw new ControlError('terminalMode must be stream or pty.');
    if (terminalMode === 'stream' && !message) throw new ControlError('A new message is required to continue a session in stream mode. Use native terminal mode to open it without starting a new turn.');
    const { provider, sessionId } = pointer.session;
    const matching = await this.checkSessionAvailable(project, provider, sessionId);
    // Continuing the same session again reuses its record, so its runs stay together.
    const previous = matching.find((task) => task.projectId === projectId && !task.archivedAt && task.sessionContinuation);
    // A terminal opened as one of the provider's accounts continues as that account.
    const account = typeof value.account === 'string' && value.account ? value.account : undefined;
    if (previous) {
      previous.terminalMode = terminalMode as TerminalMode;
      if (account) previous.account = account; else delete previous.account;
      return deps.resumeTaskSession(previous.id, { message });
    }
    const title = text(value.title, 'title', 500, '').trim() || `Continue ${aiProviders.require(provider).name} session ${sessionId.slice(0, 8)}`;
    const task = deps.createTask({ projectId, title, description: message, provider, terminalMode, autoMerge: false, status: 'backlog', ...(account ? { account } : {}) });
    const stored = ctx.task(task.id); stored.historyResume = { provider, sessionId, sourceId, initialMessage: message }; stored.sessionContinuation = true; stored.status = 'ready';
    ctx.changed({ tasks: [stored] });
    return deps.conversations.startOrQueue(stored);
  }
  /**
   * Compacts a past provider session with a (smaller) summary model and continues it in a new
   * session: the new task starts with the summary instead of resuming the long conversation.
   */
  async compactSession(projectId: string, sourceId: string, input: unknown): Promise<{ task: Task; run?: Run }> {
    const { ctx, deps } = this;
    const value = jsonObject(input); const project = ctx.project(projectId); const pointer = await deps.history.resolve(project, sourceId);
    if (ctx.closing) throw new ControlError('Service is shutting down.', 409);
    const session = pointer.session;
    const optional = (field: string): string | undefined => value[field] === undefined || value[field] === null || value[field] === '' ? undefined : text(value[field], field, 200).trim() || undefined;
    const provider = optional('provider') ?? session.provider;
    if (!aiProviders.has(provider)) throw new ControlError('Select a provider to continue with.');
    const summaryProvider = optional('summaryProvider') ?? provider, summaryModel = optional('summaryModel'), model = optional('model');
    if (!aiProviders.has(summaryProvider)) throw new ControlError('Select a provider to write the summary.');
    const message = text(value.message, 'message', 100000, '').trim();
    const terminalMode = value.terminalMode ?? 'stream';
    if (!['pty', 'stream'].includes(String(terminalMode))) throw new ControlError('terminalMode must be stream or pty.');
    const records: string[] = [];
    if (!await readSessionTranscript(deps.history, pointer, (record) => records.push(record))) throw new ControlError('The session history is too long to read completely.', 409);
    const summary = await compactConversation({ provider: summaryProvider, ...(summaryModel ? { model: summaryModel } : {}), workspacePath: session.cwd || project.repositoryPath, transcript: records.join('\n') });
    const summarizer = `${summaryProvider}${summaryModel ? ` (${summaryModel})` : ''}`;
    const title = text(value.title, 'title', 500, '').trim() || `Continue: ${(session.title || session.sessionId).slice(0, 200)}`;
    const description = message || 'Continue the work from the compacted conversation summary: check the current state of the repository first, then finish what is left without repeating completed work.';
    const task = deps.createTask({ projectId, title, description, provider, terminalMode, autoMerge: false, status: 'backlog', ...(model ? { model } : {}), ...(value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}) });
    const stored = ctx.task(task.id);
    stored.conversationContext = compactedContext(`CONTINUED SESSION: This task continues the ${aiProviders.require(session.provider).name} session ${session.sessionId}${session.cwd ? ` that worked in ${session.cwd}` : ''}. Its conversation is not included.`, summarizer, summary);
    stored.status = 'ready'; ctx.changed({ tasks: [stored] });
    return deps.conversations.startOrQueue(stored);
  }
  /** Continues an agent terminal's conversation as a running task: the terminal closes and AIWS resumes the same provider session. */
  /** Reopens a run's provider session in an agent terminal of its workspace, so the user can talk to it without continuing the task. */
  async openRunSessionTerminal(runId: string): Promise<ProjectTerminal> {
    const { ctx, deps } = this, run = ctx.run(runId), task = ctx.task(run.taskId);
    if (!run.sessionId || !aiProviders.has(run.provider)) throw new ControlError('This run has no provider session to open.', 409);
    if (['running', 'waiting', 'paused'].includes(run.status)) throw new ControlError('The agent is still using this session. Stop the run first.', 409);
    if (!executionBackends.capabilities(ctx.state.settings.executionMode).host) throw new ControlError('Sessions open in a terminal in native execution mode only.', 409);
    const title = `${aiProviders.require(run.provider).name} · ${run.sessionId.slice(0, 8)}`;
    return deps.projectTerminals.create(ctx.project(task.projectId), { kind: 'agent', provider: run.provider, title, ...(task.account ? { account: task.account } : {}) }, { sessionId: run.sessionId, workspacePath: ctx.runProject(run).repositoryPath });
  }
  async convertTerminalToTask(projectId: string, terminalId: string): Promise<{ task: Task; run?: Run }> {
    const { ctx, deps } = this;
    const project = ctx.project(projectId), { run: terminal } = deps.projectTerminals.get(projectId, terminalId), provider = terminal.provider;
    if (terminal.terminalKind !== 'agent' || !aiProviders.isHistoryProvider(provider)) throw new ControlError(`Only ${aiProviders.list().filter((item) => item.history).map((item) => item.name).join(' or ')} terminals can become tasks.`, 409);
    if (terminal.resumeSessionId) throw new ControlError('This terminal reopens an existing session; continue its task instead.', 409);
    if (terminal.status !== 'running') throw new ControlError('The agent in this terminal has exited. Restart it or continue the session from project Sessions.', 409);
    if (!executionBackends.capabilities(ctx.state.settings.executionMode).host) throw new ControlError('Terminal sessions can become tasks in native execution mode only.', 409);
    const pointer = await this.terminalSession(project, terminal, provider);
    await deps.projectTerminals.remove(projectId, terminalId); deps.liveSessions.invalidate();
    return this.resumeSession(projectId, pointer.session.id, { message: TERMINAL_TASK_MESSAGE, terminalMode: 'pty', title: pointer.session.title.slice(0, 200), ...(terminal.account ? { account: terminal.account } : {}) });
  }
  /** CLIs that choose their own ID may have saved a conversation before shutdown. Never guess between terminals. */
  async recoverTerminalSession(project: Project, terminal: ProjectTerminal): Promise<string | undefined> {
    if (!aiProviders.isHistoryProvider(terminal.provider)) return;
    const pointer = await this.terminalSession(project, terminal, terminal.provider, true);
    return pointer.session.sessionId;
  }
  /** The provider session an agent terminal writes: its assigned ID, or the only new session of that provider in the project. */
  private async terminalSession(project: Project, terminal: ProjectTerminal, provider: HistoryProvider, restoring = false) {
    const { history } = this.deps;
    const missing = new ControlError('The agent has not saved this conversation yet. Send it a message first, then turn it into a task.', 409);
    if (terminal.sessionId) { const pointer = await history.findSession(project, provider, terminal.sessionId); if (!pointer) throw missing; return history.resolve(project, pointer.session.id); }
    const since = Date.parse(terminal.startedAt) - (restoring ? 0 : 5000);
    const until = restoring && terminal.finishedAt ? Date.parse(terminal.finishedAt) : Infinity;
    const peers = restoring ? this.deps.projectTerminals.list(project.id) : [];
    const page = await history.list(project, { provider, refresh: true, sort: 'created', limit: 100 });
    const recent = page.items.filter((item) => Date.parse(item.createdAt) >= since && Date.parse(item.createdAt) <= until);
    if (restoring && page.nextCursor && Date.parse(page.items.at(-1)!.createdAt) >= since) throw missing;
    const known = this.ctx.records.runSessionIds(recent.map((item) => item.sessionId));
    const candidates = recent.filter((item) => !known.has(item.sessionId.toLowerCase()));
    if (candidates.length > 1) throw new ControlError(`Several ${aiProviders.require(provider).name} sessions started in this project after the terminal opened, so its conversation cannot be identified. Continue it from project Sessions instead.`, 409);
    if (!candidates[0]) throw missing;
    const candidate = candidates[0];
    if (restoring) {
      const created = Date.parse(candidate.createdAt);
      const claimed = peers.some(other =>
        other.id !== terminal.id && other.terminalKind === 'agent' && other.provider === provider &&
        (other.sessionId ? other.sessionId === candidate.sessionId :
          Date.parse(other.startedAt) <= created && (!other.finishedAt || Date.parse(other.finishedAt) >= created)));
      if (claimed || !candidate.canResume) throw missing;
    }
    return history.resolve(project, candidate.id);
  }
}

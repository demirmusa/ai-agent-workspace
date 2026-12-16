import { basename, isAbsolute } from 'node:path';
import type { Attachments } from '../attachments.js';
import { MissingRemote, triggeredRequest, type CodeHostAuthorization, type CodeHostAuthStatus, type CodeHostComment, type CodeHostProvider, type CodeHostRepository, type CodeHosts, type MilestoneSync } from '../code-hosts.js';
import { gitAsync, gitAuthUrl } from '../git.js';
import { labelKey, mergeLabels } from '../labels.js';
import { ControlError, type CodeHostWatch, type Project, type ProjectMilestone, type Question, type Run, type Task, type TaskMessage } from '../types.js';
import { jsonObject } from '../validation.js';
import { now, runEnded, text } from './common.js';
import type { ControlContext } from './context.js';
import type { AuditActor, AuditLog } from '../audit-log.js';

/** The person behind a code host comment, as the audit log names them. */
const commenter = (host: CodeHostProvider, comment: CodeHostComment): AuditActor => ({ kind: 'code-host', name: `@${comment.author} on ${host.name}` });

export interface CodeHostSyncDependencies {
  attachments: Attachments;
  /** Code host triggers that start work or answer agents are audited with the code host as their source. */
  audit: AuditLog;
  learnLabels(projectId: string, tags: string[]): void;
  /** Applies the milestones a sync returned; `before` are the project's milestones when the sync started. */
  applyMilestones(project: Project, before: ProjectMilestone[], result: MilestoneSync, host: CodeHostProvider): void;
  dependencySatisfied(task: Task): boolean;
  hasMergeTarget(task: Task): boolean;
  answer(questionId: string, input: unknown): Question;
  /** Answers a native CLI dialog of a terminal run by typing into it. */
  answerNativePrompt(question: Question, reply: string): void;
  postMessage(taskId: string, input: unknown): TaskMessage;
  sendTaskMessage(taskId: string, input: unknown): Promise<TaskMessage | null>;
  updateProject(projectId: string, input: unknown): Project;
  importLabels(projectId: string, input: unknown): Promise<unknown>;
  exportLabels(projectId: string): Promise<unknown>;
}

/** Most repositories one listing returns to the clone picker. */
const MAX_LISTED_REPOSITORIES = 2_000;

/** What the last successful sync left behind, so a poll can tell whether anything moved since. */
interface SyncMark { remote: string | null; since: string; tasks: number; dirty: boolean; at: number }
/** Changes the cheap probe cannot see (deleted work items or milestones, external blockers) still arrive within this time. */
export const FULL_SYNC_MS = 5 * 60_000;

/**
 * Connects projects to their code host through the code host extension point (code-hosts.ts): repository detection and
 * sign-in, work item synchronization, comments that answer agents or start requests, and run outcomes posted back.
 * Journal events carry the host's id as their prefix, such as `github.sync`.
 */
export class CodeHostSync {
  private syncingProjects = new Set<string>();
  private polling = new Set<string>();
  private lastCheck = new Map<string, number>();
  private marks = new Map<string, SyncMark>();
  /** Work items of each project that the last sync left out, so the event is recorded once and not on every sync. */
  private leftOut = new Map<string, string>();
  constructor(private readonly ctx: ControlContext, private readonly hosts: CodeHosts, private readonly deps: CodeHostSyncDependencies) {}

  /** The project's host when its plugin is on, so its sync work may run. */
  activeHost(project: Project | undefined): CodeHostProvider | undefined { const host = this.hosts.ofProject(project); return host && this.hosts.enabled(host) ? host : undefined; }
  /** True once the service closes or the host's plugin is turned off. Checked after every network wait, so nothing that was in flight is applied afterwards. */
  private stopped(host: CodeHostProvider): boolean { return this.ctx.closing || !this.hosts.enabled(host); }
  syncing(projectId: string): boolean { return this.syncingProjects.has(projectId); }
  forget(projectId: string): void { this.lastCheck.delete(projectId); this.marks.delete(projectId); this.leftOut.delete(projectId); }
  /** Checks connected projects every `autoSyncSeconds` and synchronizes those that changed on their host or locally. */
  tick(current: number): void {
    const seconds = this.ctx.state.settings.autoSyncSeconds;
    if (seconds) for (const project of this.ctx.state.projects) {
      if (this.activeHost(project)?.workItems && !this.syncingProjects.has(project.id) && !this.polling.has(project.id) && current - (this.lastCheck.get(project.id) ?? 0) >= seconds * 1_000) void this.poll(project.id);
    }
  }
  /** One cheap query decides whether the full sync runs; local edits and the periodic full sync always run it. */
  private async poll(projectId: string): Promise<void> {
    this.polling.add(projectId);
    try {
      const project = this.ctx.project(projectId), mark = this.marks.get(projectId), host = this.activeHost(project);
      if (!host) return;
      const remote = host.changes ? await host.changes.mark(project).catch(() => null) : null;
      if (this.stopped(host) || !this.ctx.state.projects.includes(project) || this.hosts.ofProject(project) !== host || this.syncingProjects.has(projectId)) return;
      if (mark && remote !== null && remote === mark.remote && !this.localChanged(project, mark) && Date.now() - mark.at < FULL_SYNC_MS) return;
      await this.sync(projectId, remote);
    } catch { /* sync() records the error event. */ }
    finally { this.polling.delete(projectId); this.lastCheck.set(projectId, Date.now()); }
  }
  private localChanged(project: Project, mark: SyncMark): boolean {
    const tasks = this.ctx.state.tasks.filter((task) => task.projectId === project.id);
    return mark.dirty || tasks.length !== mark.tasks || project.updatedAt > mark.since || tasks.some((task) => task.updatedAt > mark.since);
  }
  /** The repository of a folder on the host its remote belongs to (or the requested `host`), and what it can be connected to. */
  async detectRepository(input: unknown): Promise<unknown> {
    const value = jsonObject(input), path = text(value.path, 'path', 4096); if (!isAbsolute(path)) throw new ControlError('Path must be absolute.');
    const host = typeof value.host === 'string' ? this.hosts.get(value.host)
      : this.hosts.fromRemotes(await gitAsync(path, ['remote', '-v'], 10_000).catch(() => ''))?.provider ?? this.hosts.preferred('repositories');
    if (!host?.repositories) return { repository: null, canCreateRepository: false, suggestedName: basename(path), warning: 'No code host plugin can read this repository.' };
    try { return { ...await host.repositories.detect(path), host: host.id }; }
    catch (error) { if (error instanceof MissingRemote) return { repository: null, host: host.id, canCreateRepository: !!host.connections, suggestedName: basename(path), warning: error.message }; throw error; }
  }
  async connectProject(projectId: string, input: unknown): Promise<Project> {
    const { host: hostId, importLabels, exportLabels, ...options } = jsonObject(input), project = this.ctx.project(projectId);
    // Without a named host, the one the folder's remote belongs to connects it.
    const remote = hostId === undefined ? await this.hosts.ofFolder({ connection: null, repositoryPath: project.repositoryPath }) : undefined;
    const host = remote?.connections ? remote : this.hosts.forConnection(hostId);
    this.hosts.requireEnabled(host);
    if (project.general) throw new ControlError(`The general workspace cannot connect to ${host.name}.`, 409);
    if ((importLabels !== undefined && typeof importLabels !== 'boolean') || (exportLabels !== undefined && typeof exportLabels !== 'boolean')) throw new ControlError('importLabels and exportLabels must be boolean.');
    const connection = await host.connections!.connect(structuredClone(project), options, (created) => this.ctx.event(null, null, `${host.id}.repository`, `Created ${host.name} repository ${created.repository}.${created.warning ? ` ${created.warning}` : ''}`, { projectId, url: created.url, pushed: created.pushed }));
    const connected = this.deps.updateProject(projectId, { connection });
    // The connection is saved first; a label failure is reported without undoing it.
    try {
      if (importLabels) await this.deps.importLabels(projectId, { overwrite: false });
      if (exportLabels) await this.deps.exportLabels(projectId);
    } catch (error) { this.ctx.event(null, null, `${host.id}.error`, `Labels: ${(error as Error).message}`, { projectId }); this.ctx.changed({}); }
    return importLabels || exportLabels ? structuredClone(this.ctx.project(projectId)) : connected;
  }
  private identity(hostId: string): NonNullable<CodeHostProvider['identity']> {
    const host = this.hosts.get(hostId);
    if (!host) throw new ControlError(`Unknown code host ${hostId}.`, 404);
    if (!host.identity) throw new ControlError(`${host.name} has no sign-in.`, 409);
    return host.identity;
  }
  authStatus(hostId: string): Promise<CodeHostAuthStatus> { return this.identity(hostId).status(); }
  /** The repositories a host lists for "clone from URL"; entries without a name or an HTTPS URL are left out. */
  async repositories(hostId: string): Promise<CodeHostRepository[]> {
    const host = this.hosts.get(hostId);
    if (!host) throw new ControlError(`Unknown code host ${hostId}.`, 404);
    if (!host.repositories?.list) throw new ControlError(`${host.name} cannot list repositories.`, 409);
    const listed = await host.repositories.list();
    return (Array.isArray(listed) ? listed : []).filter((item) => typeof item?.repository === 'string' && item.repository && typeof item.url === 'string' && gitAuthUrl(item.url))
      .slice(0, MAX_LISTED_REPOSITORIES).map((item) => ({ repository: item.repository, url: item.url, ...(typeof item.private === 'boolean' ? { private: item.private } : {}) }));
  }
  /** Starts the host's sign-in on this computer, or says which command to run. */
  async authorize(hostId: string): Promise<CodeHostAuthorization> {
    const identity = this.identity(hostId);
    if (!identity.authorize) throw new ControlError('This code host cannot start a sign-in from AIWS.', 409);
    return identity.authorize();
  }
  /** `remoteMark` is the change mark read just before this sync; without one the next poll synchronizes again. */
  async sync(projectId: string, remoteMark: string | null = null): Promise<Project> {
    const { ctx } = this, state = ctx.state;
    const project = ctx.project(projectId), host = this.hosts.ofProject(project);
    if (!host) throw new ControlError(project.connection ? `The code host ${project.connection.host} of this project is not installed.` : 'Project is not connected to a code host.', project.connection ? 409 : 400);
    this.hosts.requireEnabled(host);
    if (!host.workItems) throw new ControlError(`${host.name} does not sync work items.`, 409);
    if (this.syncingProjects.has(projectId)) throw new ControlError('Project sync is already running.', 409);
    this.syncingProjects.add(projectId);
    const before = state.tasks.filter((task) => task.projectId === projectId).map((task) => structuredClone(task)), milestonesBefore = structuredClone(project.milestones ?? []);
    const projectUpdatedAt = project.updatedAt; let dirty = false;
    const started = new Date(Date.now() - 60_000).toISOString();
    state.codeHostWatch ??= {};
    const watch = state.codeHostWatch[projectId] ??= { connectedAt: now(), issuesSince: now(), commentsSince: now(), seenComments: [] };
    try {
      const result = await host.workItems.sync(structuredClone(project), before, { defaultProvider: ctx.providerSettings(projectId).defaultProvider, intakeSince: watch.issuesSince, connectedAt: watch.connectedAt, ignored: state.ignoredWorkItems?.[projectId] ?? [], images: this.deps.attachments });
      if (this.stopped(host)) return structuredClone(project);
      // Preserve edits that arrived while network requests were in flight, but retain remote IDs.
      const previous = new Map(before.map((task) => [task.id, task])), opened = new Set(result.opened ?? []);
      for (const remote of result.tasks) {
        if (remote.workItem && state.ignoredWorkItems?.[projectId]?.includes(remote.workItem.number)) continue;
        const current = state.tasks.find((task) => task.id === remote.id || (remote.workItem && task.projectId === projectId && task.workItem?.number === remote.workItem.number));
        if (current) {
          const original = previous.get(current.id);
          if (original && current.updatedAt !== original.updatedAt) { dirty = true; if (remote.workItem) current.workItem = remote.workItem; }
          else {
            const active = ctx.running(current);
            const deliveryPending = !!current.currentRunId && ['review', 'completing', 'failed'].includes(current.status) && this.deps.hasMergeTarget(current) && !this.deps.dependencySatisfied(current);
            const activeStatus = current.status; Object.assign(current, remote); if (active || deliveryPending) current.status = activeStatus;
            if (!remote.milestoneId) delete current.milestoneId;
          }
        } else {
          const added = { ...remote, projectId };
          // The pushed status reaches the host on the next sync, which the dirty mark brings forward.
          if (added.workItem && opened.has(added.workItem.number) && this.startIntake(project, host, added)) dirty = true;
          state.tasks.push(added);
        }
      }
      const leftOut = (result.untrusted ?? []).map((number) => `#${number}`).join(', ');
      if (leftOut !== (this.leftOut.get(projectId) ?? '')) {
        this.leftOut.set(projectId, leftOut);
        if (leftOut) ctx.event(null, null, `${host.id}.issues.ignored`, `Left out board ${host.workItems.noun}(s) ${leftOut}: opened by people without write access. Only ${host.workItems.noun}s by owners, members and collaborators become tasks.`, { projectId, issues: result.untrusted });
      }
      if (result.milestones) this.deps.applyMilestones(project, milestonesBefore, result.milestones, host);
      const learned = mergeLabels(project.labels ?? [], result.labels ?? []);
      if (learned.added.length) project.labels = learned.labels;
      const tags = state.tasks.filter((item) => item.projectId === projectId && item.tags?.length).flatMap((task) => task.tags!);
      if (tags.length) this.deps.learnLabels(projectId, [...new Set(tags)]);
      // Edits that arrived during the sync were kept locally, so they still have to be pushed.
      if (project.updatedAt !== projectUpdatedAt) dirty = true;
      project.updatedAt = now(); this.lastCheck.set(projectId, Date.now());
      this.marks.set(projectId, { remote: remoteMark, since: project.updatedAt, tasks: state.tasks.filter((task) => task.projectId === projectId).length, dirty, at: Date.now() });
      if (started > watch.issuesSince) watch.issuesSince = started;
      if (host.comments) try {
        const comments = await host.comments.list(project, watch.commentsSince);
        if (this.stopped(host)) return structuredClone(project);
        await this.processComments(project, host, comments, watch);
        if (started > watch.commentsSince) watch.commentsSince = started;
      } catch (error) { if (!ctx.closing) ctx.event(null, null, `${host.id}.comments.error`, (error as Error).message, { projectId }); }
      ctx.event(null, null, `${host.id}.sync`, `Synchronized ${project.name}.`, { projectId }); ctx.changed(); return structuredClone(project);
    } catch (error) { if (!ctx.closing) { this.lastCheck.set(projectId, Date.now()); ctx.event(null, null, `${host.id}.error`, (error as Error).message, { projectId }); ctx.changed(); } throw error; }
    finally { this.syncingProjects.delete(projectId); }
  }
  /**
   * Imports every work item of the repository (open and closed) opened by people with write access that no task of the project holds yet. It needs no
   * connection: the host and repository come from the connection or the folder's remote, and nothing is written to the host.
   */
  async downloadWorkItems(projectId: string): Promise<{ imported: number; repository: string }> {
    const { ctx } = this, state = ctx.state, project = ctx.project(projectId);
    const host = (project.general ? this.hosts.ofProject(project) : await this.hosts.ofFolder(project)) ?? this.hosts.preferred('workItems');
    if (!host?.workItems) throw new ControlError('No code host plugin can import work items.', 409);
    this.hosts.requireEnabled(host);
    if (project.general) throw new ControlError(`The general workspace has no ${host.name} repository.`, 409);
    if (this.syncingProjects.has(projectId)) throw new ControlError('Project sync is already running.', 409);
    this.syncingProjects.add(projectId);
    try {
      const tasks = state.tasks.filter((task) => task.projectId === projectId);
      const result = await host.workItems.download(structuredClone(project), tasks.map((task) => structuredClone(task)), { defaultProvider: ctx.providerSettings(projectId).defaultProvider, images: this.deps.attachments });
      if (this.stopped(host)) return { imported: 0, repository: result.repository };
      const imported = result.tasks.map((task) => ({ ...task, projectId }));
      state.tasks.push(...imported);
      // Downloading a work item again also brings back one whose task was deleted earlier.
      const ignored = state.ignoredWorkItems?.[projectId];
      if (ignored) state.ignoredWorkItems![projectId] = ignored.filter((number) => !imported.some((task) => task.workItem?.number === number));
      const learned = mergeLabels(project.labels ?? [], result.labels);
      if (learned.added.length) { project.labels = learned.labels; project.updatedAt = now(); }
      ctx.event(null, null, `${host.id}.issues`, `Downloaded ${imported.length} ${host.workItems.noun}(s) from ${result.repository}.${result.untrusted ? ` Skipped ${result.untrusted} opened by people without write access.` : ''}`, { projectId, repository: result.repository, imported: imported.length, untrusted: result.untrusted });
      ctx.changed(); return { imported: imported.length, repository: result.repository };
    } finally { this.syncingProjects.delete(projectId); }
  }
  /** Mirror the outcome of a run on its work item: the explicit reply, else the agent's last message. */
  postRunReply(task: Task, run: Run, status: Run['status'], summary?: string): void {
    const project = this.ctx.state.projects.find((item) => item.id === task.projectId);
    if (!project || !this.activeHost(project)?.comments || !task.workItem?.number || task.externalDependency) return;
    const messages = this.ctx.state.messages; let last: string | undefined;
    for (let index = messages.length - 1; index >= 0 && last === undefined; index--) if (messages[index]!.runId === run.id && messages[index]!.authorType === 'agent') last = messages[index]!.text;
    const body = run.reply?.trim() || last?.trim() || summary?.trim() || '';
    const agent = run.executionSnapshot?.agent?.name ?? run.provider;
    const heading = status === 'completed' ? `✅ **AIWS · ${agent}** finished${task.status === 'review' ? ' — ready for review' : ''}.` : `❌ **AIWS · ${agent}** failed.`;
    this.postComment(project, task, `${heading}\n\n${body}`.trim(), run.id);
  }
  /** Comments go to a possibly public work item, so they carry no secrets the agent may have printed. */
  postComment(project: Project, task: Task, body: string, runId: string | null = null): void {
    const number = task.workItem?.number, host = this.activeHost(project); if (!number || !host?.comments) return;
    void host.comments.post(project, number, this.ctx.journal.redact(body), this.deps.attachments).then((comment) => {
      if (this.ctx.closing) return; this.ctx.event(runId, task.id, `${host.id}.comment`, `Posted a comment on ${host.workItems?.noun ?? 'work item'} #${number}.`, { url: comment.url }); this.ctx.changed();
    }).catch((error) => { if (!this.ctx.closing && this.ctx.state.tasks.includes(task)) { this.ctx.event(runId, task.id, `${host.id}.comment.error`, (error as Error).message); this.ctx.changed({}); } });
  }
  /**
   * Decides whether a new work item (one the sync reports as `opened`: opened after the connection by someone with write
   * access) joins the ready queue at once: when it addresses the agent with the trigger word, or when the project starts new
   * work items automatically and the item carries the project's label (any item when none is set). The queue then applies
   * dependencies, agent limits and its order. Only a Backlog item starts, so a status chosen on the host (such as Done) stays.
   */
  private startIntake(project: Project, host: CodeHostProvider, task: Task): boolean {
    if (task.status !== 'backlog' || task.externalDependency || !task.workItem) return false;
    const trigger = this.ctx.state.settings.agentTrigger, label = project.autoStartLabel;
    const triggered = triggeredRequest(`${task.title}\n${task.description}`, trigger) !== null;
    if (!triggered && !(project.autoStartWorkItems && (!label || (task.tags ?? []).some((tag) => labelKey(tag) === labelKey(label))))) return false;
    task.status = 'ready';
    const reason = triggered ? 'trigger' : label ? 'label' : 'automatic';
    const why = { trigger: `it addresses the agent with ${trigger}`, label: `it has the label ${label}`, automatic: 'the project starts new work items automatically' }[reason];
    this.ctx.event(null, task.id, `${host.id}.intake`, `${host.name} ${host.workItems?.noun ?? 'work item'} #${task.workItem.number} is ready: ${why}.`, { projectId: project.id, url: task.workItem.url, reason });
    this.deps.audit.record({ category: 'task', type: 'task.queued', source: 'code-host', actor: { kind: 'code-host', name: host.name }, message: `${host.name} queued task ${task.title}: ${why}.`, projectId: project.id, taskId: task.id, data: { url: task.workItem.url, reason } });
    return true;
  }
  /** Turn trusted comments into answers for pending agent questions, or into new agent requests when they use the trigger. */
  private async processComments(project: Project, host: CodeHostProvider, comments: CodeHostComment[], watch: CodeHostWatch): Promise<void> {
    const { ctx } = this, trigger = ctx.state.settings.agentTrigger;
    const react = (comment: CodeHostComment, reaction: 'seen' | 'failed'): void => { void host.comments?.react?.(project, comment.id, reaction).catch(() => {}); };
    for (const comment of comments) {
      if (this.stopped(host)) return;
      if (watch.seenComments.includes(comment.id)) continue;
      watch.seenComments = [...watch.seenComments, comment.id].slice(-1000);
      if (comment.own || comment.createdAt < watch.connectedAt) continue;
      const task = ctx.state.tasks.find((item) => item.projectId === project.id && !item.externalDependency && !item.archivedAt && item.workItem?.number === comment.workItem);
      if (!task) continue;
      const request = triggeredRequest(comment.body, trigger);
      const pending = ctx.state.questions.find((question) => question.taskId === task.id && question.status === 'pending');
      if ((pending || request !== null) && !comment.trusted) {
        ctx.event(null, task.id, `${host.id}.comment.ignored`, `Ignored a request from @${comment.author}${comment.association ? ` (${comment.association})` : ''}; only owners, members and collaborators may direct agents.`, { url: comment.url });
        continue;
      }
      try {
        if (pending) {
          const answer = (request ?? comment.body).trim() || comment.body.trim();
          if (pending.source === 'terminal') this.deps.answerNativePrompt(pending, answer); else this.deps.answer(pending.id, { answer });
          ctx.event(null, task.id, `${host.id}.answer`, `@${comment.author} answered from ${host.name}.`, { url: comment.url });
          this.deps.audit.record({ category: 'answer', type: 'question.answered', source: 'code-host', actor: commenter(host, comment), message: `@${comment.author} answered a question of task ${task.title} on ${host.name}.`, projectId: project.id, taskId: task.id, data: { url: comment.url } });
        } else if (request !== null) await this.request(task, host, request, comment);
        else continue;
        react(comment, 'seen');
      } catch (error) {
        const message = (error as Error).message.replace(/^HISTORY_FALLBACK_CONFIRMATION:\s*/, '');
        ctx.event(null, task.id, `${host.id}.request.error`, message, { url: comment.url });
        react(comment, 'failed');
        this.postComment(project, task, `⚠️ **AIWS could not start this request:** ${message}`);
      }
    }
  }
  private async request(task: Task, host: CodeHostProvider, request: string, comment: CodeHostComment): Promise<void> {
    const { ctx } = this, noun = host.workItems?.noun ?? 'work item';
    const instruction = `Request from @${comment.author} on ${host.name} ${noun} #${comment.workItem} (${comment.url}):\n${request || 'Report the current status of this task.'}\n\nAnswer it; record your answer with aiws control reply so it is posted back to the ${noun}.`;
    const previous = ctx.lastRun(task);
    ctx.event(null, task.id, `${host.id}.request`, `@${comment.author}: ${request}`, { url: comment.url });
    this.deps.audit.record({ category: 'task', type: 'task.requested', source: 'code-host', actor: commenter(host, comment), message: `@${comment.author} sent a request to task ${task.title} on ${host.name}.`, projectId: task.projectId, taskId: task.id, data: { url: comment.url } });
    if (previous && !runEnded(previous)) { this.deps.postMessage(task.id, { text: instruction, authorType: 'user' }); return; }
    if (previous) { await this.deps.sendTaskMessage(task.id, { text: instruction, continueSession: true, allowHistoryFallback: true }); return; }
    // Never-run tasks keep the request for their first run and join the queue.
    task.remoteInstructions = [...(task.remoteInstructions ?? []), instruction].slice(-20);
    ctx.addMessage(task.id, 'user', instruction);
    if (!['ready', 'running', 'waiting', 'paused'].includes(task.status)) task.status = 'ready';
    task.updatedAt = now(); ctx.changed({ tasks: [task] });
  }
}

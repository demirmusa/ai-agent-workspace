import { basename, isAbsolute } from 'node:path';
import type { Attachments } from '../attachments.js';
import { MissingRemote, triggeredRequest, type CodeHostAccount, type CodeHostAuthorization, type CodeHostAuthStatus, type CodeHostComment, type CodeHostProvider, type CodeHostRepository, type CodeHosts, type MilestoneSync } from '../code-hosts.js';
import { gitAsync, gitAuthUrl } from '../git.js';
import { labelKey, mergeLabels } from '../labels.js';
import { ControlError, type CodeHostWatch, type Project, type ProjectConnection, type ProjectMilestone, type Question, type Run, type RunTrigger, type Task, type TaskMessage } from '../types.js';
import { jsonObject } from '../validation.js';
import { now, runEnded, text } from './common.js';
import { CodeHostChangeFeed } from './code-host-changes.js';
import { CodeHostWebhookIntake } from './code-host-webhooks.js';
import { RepositoryClaims } from './code-host-claims.js';
import type { ControlContext } from './context.js';
import type { AuditActor, AuditLog } from '../audit-log.js';
import type { CodeHostTrigger } from '../auth/permissions.js';

/** Who asked on a code host: the account, and the AIWS user it is linked to. Recorded on the events, the audit log and the run it starts. */
interface Asker { trigger: RunTrigger; actor: AuditActor; label: string }
function askerOf(host: CodeHostProvider, account: CodeHostAccount | string | undefined, user: CodeHostTrigger['user']): Asker {
  const login = typeof account === 'string' ? account : account?.login;
  const label = user ? `${user.name}${login ? ` (@${login})` : ''}` : login ? `@${login}` : host.name;
  return {
    trigger: { host: host.id, hostName: host.name, account: login ?? '', ...(user ? { userId: user.id, name: user.name } : {}) },
    // The audit log names the AIWS user a linked account acts as; an account nobody linked is named as the host's.
    actor: user ? { kind: 'user', name: user.name, userId: user.id } : { kind: 'code-host', name: login ? `@${login} on ${host.name}` : host.name },
    label,
  };
}
const accountOf = (comment: CodeHostComment): CodeHostAccount | undefined => comment.authorId ? { id: comment.authorId, login: comment.author } : undefined;

export interface CodeHostSyncDependencies {
  attachments: Attachments;
  /** Code host triggers that start work or answer agents are audited with the code host as their source. */
  audit: AuditLog;
  /** Whether a trusted account's trigger may act in the project, and as which AIWS user (auth/permissions.ts `codeHostTrigger`). */
  trigger(project: Project, host: CodeHostProvider, account: CodeHostAccount | undefined, action: 'run' | 'answer'): CodeHostTrigger;
  learnLabels(projectId: string, tags: string[]): void;
  /** Applies the milestones a sync returned; `before` are the project's milestones when the sync started. */
  applyMilestones(project: Project, before: ProjectMilestone[], result: MilestoneSync, host: CodeHostProvider): Task[];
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

/**
 * Connects projects to their code host through the code host extension point (code-hosts.ts): repository detection and
 * sign-in, work item synchronization, comments that answer agents or start requests, and run outcomes posted back.
 * When automatic syncs run is decided by `changes` (code-host-changes.ts). Journal events carry the host's id as their
 * prefix, such as `github.sync`.
 */
export class CodeHostSync {
  private syncingProjects = new Set<string>();
  /** Work items of each project that the last sync left out, so the event is recorded once and not on every sync. */
  private leftOut = new Map<string, string>();
  /** Change detection: polling by scope or per project, and the changes webhooks report. */
  readonly changes: CodeHostChangeFeed;
  /** Webhook deliveries, verified and handed to `changes`. */
  readonly webhooks: CodeHostWebhookIntake;
  /** Which controller owns each connected repository; a repository another controller claims gets no sync work here. */
  readonly claims: RepositoryClaims;
  constructor(private readonly ctx: ControlContext, private readonly hosts: CodeHosts, private readonly deps: CodeHostSyncDependencies) {
    this.claims = new RepositoryClaims(ctx, hosts, (projectId) => this.changes.resume(projectId));
    this.changes = new CodeHostChangeFeed(ctx, hosts, { activeHost: (project) => this.activeHost(project), sync: (projectId, remoteMark) => this.sync(projectId, remoteMark), syncing: (projectId) => this.syncing(projectId) });
    this.webhooks = new CodeHostWebhookIntake(ctx, hosts, this.changes);
  }

  /**
   * The project's host when its plugin is on and no other controller claims the project's repository, so its sync work
   * may run here: automatic syncs, polling and webhook changes (CodeHostChangeFeed), comments and requests from the host.
   */
  activeHost(project: Project | undefined): CodeHostProvider | undefined { const host = this.hosts.ofProject(project); return host && this.hosts.enabled(host) && !this.claims.holder(project) ? host : undefined; }
  /**
   * The project's host when this controller may also act on it: `activeHost`, and this controller holds the repository
   * claim (RepositoryClaims.refusal). Comments, run replies and remote instructions go through it; a sync claims first.
   */
  workHost(project: Project | undefined): CodeHostProvider | undefined { const host = this.activeHost(project); return host && !this.claims.refusal(project) ? host : undefined; }
  /** True once the service closes or the host's plugin is turned off. Checked after every network wait, so nothing that was in flight is applied afterwards. */
  private stopped(host: CodeHostProvider): boolean { return this.ctx.closing || !this.hosts.enabled(host); }
  syncing(projectId: string): boolean { return this.syncingProjects.has(projectId); }
  forget(projectId: string): void { this.changes.forget(projectId); this.leftOut.delete(projectId); }
  /** Starts the automatic syncs that are due (every `autoSyncSeconds`). */
  tick(current: number): void { this.changes.tick(current); }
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
    const { host: hostId, importLabels, exportLabels, takeOver, ...options } = jsonObject(input), project = this.ctx.project(projectId);
    // Without a named host, the one the folder's remote belongs to connects it.
    const remote = hostId === undefined ? await this.hosts.ofFolder({ connection: null, repositoryPath: project.repositoryPath }) : undefined;
    const host = remote?.connections ? remote : this.hosts.forConnection(hostId);
    this.hosts.requireEnabled(host);
    if (project.general) throw new ControlError(`The general workspace cannot connect to ${host.name}.`, 409);
    if ((importLabels !== undefined && typeof importLabels !== 'boolean') || (exportLabels !== undefined && typeof exportLabels !== 'boolean') || (takeOver !== undefined && typeof takeOver !== 'boolean')) throw new ControlError('importLabels, exportLabels and takeOver must be boolean.');
    if (takeOver === true) this.claims.requireOn();
    // The repository the folder's remote names is claimed before anything changes on the host, so a repository another controller claims is refused untouched.
    const remoteRepository = host.claims && this.claims.on ? this.hosts.fromRemotes(await gitAsync(project.repositoryPath, ['remote', '-v'], 10_000).catch(() => '')) : undefined;
    const candidate = remoteRepository?.provider === host ? { ...structuredClone(project), connection: { host: host.id, repository: remoteRepository.repository } } : undefined;
    const claimedNow = candidate ? await this.claims.ensure(candidate, host, { takeOver: takeOver === true }) : false;
    // A claim made only for this connection is given back when the connection fails or names another repository.
    const giveBack = (repository?: string) => { if (claimedNow && candidate && repository !== candidate.connection.repository && project.connection?.repository !== candidate.connection.repository) this.claims.changed(candidate, null); };
    let connection: ProjectConnection;
    try {
      connection = await host.connections!.connect(structuredClone(project), options, (created) => this.ctx.event(null, null, `${host.id}.repository`, `Created ${host.name} repository ${created.repository}.${created.warning ? ` ${created.warning}` : ''}`, { projectId, url: created.url, pushed: created.pushed }));
      await this.claims.ensure({ ...structuredClone(project), connection }, host, { takeOver: takeOver === true });
    } catch (error) { giveBack(); throw error; }
    giveBack(connection.repository);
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
  /** The repositories a host lists for "clone from URL" and onboarding; entries without a name or an HTTPS URL are left out. */
  async repositories(hostId: string): Promise<CodeHostRepository[]> {
    const host = this.hosts.get(hostId);
    if (!host) throw new ControlError(`Unknown code host ${hostId}.`, 404);
    if (!host.repositories?.list) throw new ControlError(`${host.name} cannot list repositories.`, 409);
    const listed = await host.repositories.list();
    return (Array.isArray(listed) ? listed : []).filter((item) => typeof item?.repository === 'string' && item.repository && typeof item.url === 'string' && gitAuthUrl(item.url))
      .slice(0, MAX_LISTED_REPOSITORIES).map((item) => {
        const topics = Array.isArray(item.topics) ? item.topics.filter((topic): topic is string => typeof topic === 'string' && topic.length <= 100).slice(0, 50) : undefined;
        return { repository: item.repository, url: item.url, ...(typeof item.private === 'boolean' ? { private: item.private } : {}), ...(topics?.length ? { topics } : {}),
          ...(typeof item.pushedAt === 'string' && item.pushedAt.length <= 40 ? { pushedAt: item.pushedAt } : {}), ...(item.archived === true ? { archived: true } : {}) };
      });
  }
  /** Starts the host's sign-in on this computer, or says which command to run. */
  async authorize(hostId: string): Promise<CodeHostAuthorization> {
    const identity = this.identity(hostId);
    if (!identity.authorize) throw new ControlError('This code host cannot start a sign-in from AIWS.', 409);
    return identity.authorize();
  }
  /** `remoteMark` is the change mark read just before this sync; without one the next probe synchronizes again. */
  async sync(projectId: string, remoteMark: string | null = null): Promise<Project> {
    const { ctx } = this, state = ctx.state;
    const project = ctx.project(projectId), host = this.hosts.ofProject(project);
    if (!host) throw new ControlError(project.connection ? `The code host ${project.connection.host} of this project is not installed.` : 'Project is not connected to a code host.', project.connection ? 409 : 400);
    this.hosts.requireEnabled(host);
    if (!host.workItems) throw new ControlError(`${host.name} does not sync work items.`, 409);
    if (this.syncingProjects.has(projectId)) throw new ControlError('Project sync is already running.', 409);
    this.syncingProjects.add(projectId);
    const before = ctx.records.tasks({ projectId }).map((task) => structuredClone(task)), milestonesBefore = structuredClone(project.milestones ?? []);
    const projectUpdatedAt = project.updatedAt, startedAt = Date.now(), touched: Task[] = []; let dirty = false;
    const started = new Date(startedAt - 60_000).toISOString();
    state.codeHostWatch ??= {};
    const watch = state.codeHostWatch[projectId] ??= { connectedAt: now(), issuesSince: now(), commentsSince: now(), seenComments: [] };
    try {
      // Nothing is read from or written to the host for a repository another controller claims.
      await this.claims.ensure(project, host);
      const result = await host.workItems.sync(structuredClone(project), before, { defaultProvider: ctx.providerSettings(projectId).defaultProvider, intakeSince: watch.issuesSince, connectedAt: watch.connectedAt, ignored: state.ignoredWorkItems?.[projectId] ?? [], images: this.deps.attachments });
      if (this.stopped(host)) return structuredClone(project);
      // Preserve edits that arrived while network requests were in flight, but retain remote IDs.
      const previous = new Map(before.map((task) => [task.id, task])), opened = new Set(result.opened ?? []);
      for (const remote of result.tasks) {
        if (remote.workItem && state.ignoredWorkItems?.[projectId]?.includes(remote.workItem.number)) continue;
        const current = ctx.records.task(remote.id) ?? (remote.workItem ? ctx.records.tasks({ projectId, workItemNumber: remote.workItem.number })[0] : undefined);
        if (current) {
          touched.push(current);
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
          if (added.workItem && opened.has(added.workItem.number) && this.startIntake(project, host, added, result.openedBy?.[added.workItem.number])) dirty = true;
          ctx.records.addTasks(added); touched.push(added);
        }
      }
      const leftOut = (result.untrusted ?? []).map((number) => `#${number}`).join(', ');
      if (leftOut !== (this.leftOut.get(projectId) ?? '')) {
        this.leftOut.set(projectId, leftOut);
        if (leftOut) ctx.event(null, null, `${host.id}.issues.ignored`, `Left out board ${host.workItems.noun}(s) ${leftOut}: opened by people without write access. Only ${host.workItems.noun}s by owners, members and collaborators become tasks.`, { projectId, issues: result.untrusted });
      }
      if (result.milestones) touched.push(...this.deps.applyMilestones(project, milestonesBefore, result.milestones, host));
      const learned = mergeLabels(project.labels ?? [], result.labels ?? []);
      if (learned.added.length) project.labels = learned.labels;
      const tags = ctx.records.tasks({ projectId }).flatMap((task) => task.tags ?? []);
      if (tags.length) this.deps.learnLabels(projectId, [...new Set(tags)]);
      // Edits that arrived during the sync were kept locally, so they still have to be pushed.
      if (project.updatedAt !== projectUpdatedAt) dirty = true;
      project.updatedAt = now();
      this.changes.synced(projectId, { remote: remoteMark, since: project.updatedAt, tasks: ctx.records.tasks({ projectId }).length, dirty, at: Date.now(), startedAt });
      if (started > watch.issuesSince) watch.issuesSince = started;
      // A broadcast may commit while the comments load: mark what changed so far (without scheduling one).
      ctx.store.changes.mark({ projects: [project], tasks: touched });
      if (host.comments) try {
        const comments = await host.comments.list(project, watch.commentsSince);
        if (this.stopped(host)) return structuredClone(project);
        await this.processComments(project, host, comments, watch);
        if (started > watch.commentsSince) watch.commentsSince = started;
      } catch (error) { if (!ctx.closing) ctx.event(null, null, `${host.id}.comments.error`, (error as Error).message, { projectId }); }
      ctx.event(null, null, `${host.id}.sync`, `Synchronized ${project.name}.`, { projectId }); ctx.changed({ projects: [project], tasks: touched }); return structuredClone(project);
    } catch (error) { if (!ctx.closing) { this.changes.failed(projectId, error); ctx.event(null, null, `${host.id}.error`, (error as Error).message, { projectId }); ctx.changed({ projects: [project], tasks: touched }); } throw error; }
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
      if (this.hosts.ofProject(project) === host) await this.claims.ensure(project, host);
      const tasks = ctx.records.tasks({ projectId });
      const result = await host.workItems.download(structuredClone(project), tasks.map((task) => structuredClone(task)), { defaultProvider: ctx.providerSettings(projectId).defaultProvider, images: this.deps.attachments });
      if (this.stopped(host)) return { imported: 0, repository: result.repository };
      const imported = result.tasks.map((task) => ({ ...task, projectId }));
      ctx.records.addTasks(...imported);
      // Downloading a work item again also brings back one whose task was deleted earlier.
      const ignored = state.ignoredWorkItems?.[projectId];
      if (ignored) state.ignoredWorkItems![projectId] = ignored.filter((number) => !imported.some((task) => task.workItem?.number === number));
      const learned = mergeLabels(project.labels ?? [], result.labels);
      if (learned.added.length) { project.labels = learned.labels; project.updatedAt = now(); }
      ctx.event(null, null, `${host.id}.issues`, `Downloaded ${imported.length} ${host.workItems.noun}(s) from ${result.repository}.${result.untrusted ? ` Skipped ${result.untrusted} opened by people without write access.` : ''}`, { projectId, repository: result.repository, imported: imported.length, untrusted: result.untrusted });
      ctx.changed({ projects: [project] }); return { imported: imported.length, repository: result.repository };
    } finally { this.syncingProjects.delete(projectId); }
  }
  /** Mirror the outcome of a run on its work item: the explicit reply, else the agent's last message. */
  postRunReply(task: Task, run: Run, status: Run['status'], summary?: string): void {
    const project = this.ctx.state.projects.find((item) => item.id === task.projectId);
    if (!project || !this.workHost(project)?.comments || !task.workItem?.number || task.externalDependency) return;
    const last = this.ctx.store.journal.messagesOf({ runId: run.id }).filter((message) => message.authorType === 'agent').at(-1)?.text;
    const body = run.reply?.trim() || last?.trim() || summary?.trim() || '';
    const agent = run.executionSnapshot?.agent?.name ?? run.provider;
    const heading = status === 'completed' ? `✅ **AIWS · ${agent}** finished${task.status === 'review' ? ' — ready for review' : ''}.` : `❌ **AIWS · ${agent}** failed.`;
    this.postComment(project, task, `${heading}\n\n${body}`.trim(), run.id);
  }
  /** Comments go to a possibly public work item, so they carry no secrets the agent may have printed. */
  postComment(project: Project, task: Task, body: string, runId: string | null = null): void {
    const number = task.workItem?.number, host = this.workHost(project); if (!number || !host?.comments) return;
    void host.comments.post(project, number, this.ctx.journal.redact(body), this.deps.attachments).then((comment) => {
      if (this.ctx.closing) return; this.ctx.event(runId, task.id, `${host.id}.comment`, `Posted a comment on ${host.workItems?.noun ?? 'work item'} #${number}.`, { url: comment.url }); this.ctx.changed({});
    }).catch((error) => { if (!this.ctx.closing && this.ctx.records.has(task)) { this.ctx.event(runId, task.id, `${host.id}.comment.error`, (error as Error).message); this.ctx.changed({}); } });
  }
  /**
   * Decides whether a new work item (one the sync reports as `opened`: opened after the connection by someone with write
   * access) joins the ready queue at once: when it addresses the agent with the trigger word, or when the project starts new
   * work items automatically and the item carries the project's label (any item when none is set). The queue then applies
   * dependencies, agent limits and its order. Only a Backlog item starts, so a status chosen on the host (such as Done) stays.
   */
  private startIntake(project: Project, host: CodeHostProvider, task: Task, author: CodeHostAccount | undefined): boolean {
    if (task.status !== 'backlog' || task.externalDependency || !task.workItem) return false;
    const trigger = this.ctx.state.settings.agentTrigger, label = project.autoStartLabel;
    const triggered = triggeredRequest(`${task.title}\n${task.description}`, trigger) !== null;
    if (!triggered && !(project.autoStartWorkItems && (!label || (task.tags ?? []).some((tag) => labelKey(tag) === labelKey(label))))) return false;
    const noun = host.workItems?.noun ?? 'work item', access = this.deps.trigger(project, host, author, 'run'), asker = askerOf(host, author, access.user);
    if (access.refused) {
      // The work item stays in Backlog; someone allowed can still start it.
      this.refuse(project, host, task, asker, access.refused, 'run', task.workItem.url);
      return false;
    }
    task.status = 'ready'; task.triggeredBy = asker.trigger;
    const reason = triggered ? 'trigger' : label ? 'label' : 'automatic';
    const why = { trigger: `it addresses the agent with ${trigger}`, label: `it has the label ${label}`, automatic: 'the project starts new work items automatically' }[reason];
    const by = author ? ` ${asker.label} opened it.` : '';
    this.ctx.event(null, task.id, `${host.id}.intake`, `${host.name} ${noun} #${task.workItem.number} is ready: ${why}.${by}`, { projectId: project.id, url: task.workItem.url, reason, ...(author ? { triggeredBy: asker.trigger } : {}) });
    this.deps.audit.record({ category: 'task', type: 'task.queued', source: 'code-host', actor: author ? asker.actor : { kind: 'code-host', name: host.name }, message: `${host.name} queued task ${task.title}: ${why}.${by}`, projectId: project.id, taskId: task.id, data: { url: task.workItem.url, reason } });
    return true;
  }
  /**
   * A trigger the project does not let its author make: recorded with the full reason in the journal and the audit log,
   * marked as refused on the comment, and noticed on the work item. The work item may be public, so its comment names
   * only the account (`refused.notice`), never the AIWS user, role or team.
   */
  private refuse(project: Project, host: CodeHostProvider, task: Task, asker: Asker, refused: NonNullable<CodeHostTrigger['refused']>, action: 'run' | 'answer', url: string | undefined, comment?: CodeHostComment): void {
    const what = action === 'answer' ? 'take this answer' : 'start this request', { reason } = refused;
    this.ctx.event(null, task.id, `${host.id}.trigger.refused`, `Did not ${what} from ${asker.label}: ${reason}`, { projectId: project.id, url, action, triggeredBy: asker.trigger });
    this.deps.audit.record({ category: 'task', type: 'trigger.refused', source: 'code-host', actor: asker.actor, message: `${asker.label} on ${host.name} was not allowed to ${action === 'answer' ? 'answer an agent of' : 'start'} task ${task.title}.`, projectId: project.id, taskId: task.id, data: { url, action, reason } });
    if (comment) void host.comments?.react?.(project, comment.id, 'failed', comment.workItem).catch(() => {});
    this.postComment(project, task, `⚠️ **AIWS could not ${what}:** ${refused.notice}`);
  }
  /** Turn trusted comments into answers for pending agent questions, or into new agent requests when they use the trigger. */
  private async processComments(project: Project, host: CodeHostProvider, comments: CodeHostComment[], watch: CodeHostWatch): Promise<void> {
    const { ctx } = this, trigger = ctx.state.settings.agentTrigger;
    const react = (comment: CodeHostComment, reaction: 'seen' | 'failed'): void => { void host.comments?.react?.(project, comment.id, reaction, comment.workItem).catch(() => {}); };
    for (const comment of comments) {
      if (this.stopped(host)) return;
      if (watch.seenComments.includes(comment.id)) continue;
      watch.seenComments = [...watch.seenComments, comment.id].slice(-1000);
      if (comment.own || comment.createdAt < watch.connectedAt) continue;
      const task = ctx.records.tasks({ projectId: project.id, archived: false, workItemNumber: comment.workItem }).find((item) => !item.externalDependency);
      if (!task) continue;
      const request = triggeredRequest(comment.body, trigger);
      const pending = ctx.records.questions({ taskId: task.id, status: 'pending' })[0];
      if (!pending && request === null) continue;
      // The host's trust filter (write access) is the first gate and stays silent; the project's rule for linked users is the second.
      if (!comment.trusted) {
        ctx.event(null, task.id, `${host.id}.comment.ignored`, `Ignored a request from @${comment.author}${comment.association ? ` (${comment.association})` : ''}; only owners, members and collaborators may direct agents.`, { url: comment.url });
        continue;
      }
      const action = pending ? 'answer' : 'run', access = this.deps.trigger(project, host, accountOf(comment), action), asker = askerOf(host, comment.author, access.user);
      if (access.refused) { this.refuse(project, host, task, asker, access.refused, action, comment.url, comment); continue; }
      try {
        if (pending) {
          const answer = (request ?? comment.body).trim() || comment.body.trim();
          if (pending.source === 'terminal') this.deps.answerNativePrompt(pending, answer); else this.deps.answer(pending.id, { answer });
          ctx.event(null, task.id, `${host.id}.answer`, `${asker.label} answered from ${host.name}.`, { url: comment.url, triggeredBy: asker.trigger });
          this.deps.audit.record({ category: 'answer', type: 'question.answered', source: 'code-host', actor: asker.actor, message: `${asker.label} answered a question of task ${task.title} on ${host.name}.`, projectId: project.id, taskId: task.id, data: { url: comment.url } });
        } else await this.request(task, host, request!, comment, asker);
        react(comment, 'seen');
      } catch (error) {
        const message = (error as Error).message.replace(/^HISTORY_FALLBACK_CONFIRMATION:\s*/, '');
        ctx.event(null, task.id, `${host.id}.request.error`, message, { url: comment.url });
        react(comment, 'failed');
        this.postComment(project, task, `⚠️ **AIWS could not start this request:** ${message}`);
      }
    }
  }
  private async request(task: Task, host: CodeHostProvider, request: string, comment: CodeHostComment, asker: Asker): Promise<void> {
    const { ctx } = this, noun = host.workItems?.noun ?? 'work item';
    const instruction = `Request from @${comment.author} on ${host.name} ${noun} #${comment.workItem} (${comment.url}):\n${request || 'Report the current status of this task.'}\n\nAnswer it; record your answer with aiws control reply so it is posted back to the ${noun}.`;
    const previous = ctx.lastRun(task);
    ctx.event(null, task.id, `${host.id}.request`, `${asker.label}: ${request}`, { url: comment.url, triggeredBy: asker.trigger });
    this.deps.audit.record({ category: 'task', type: 'task.requested', source: 'code-host', actor: asker.actor, message: `${asker.label} sent a request to task ${task.title} on ${host.name}.`, projectId: task.projectId, taskId: task.id, data: { url: comment.url } });
    if (previous && !runEnded(previous)) { this.deps.postMessage(task.id, { text: instruction, authorType: 'user' }); return; }
    // The run this request starts (now, or when a slot frees up) is recorded as the asker's.
    task.triggeredBy = asker.trigger;
    if (previous) {
      try { await this.deps.sendTaskMessage(task.id, { text: instruction, continueSession: true, allowHistoryFallback: true }); }
      finally { if (task.status !== 'ready') delete task.triggeredBy; }
      return;
    }
    // Never-run tasks keep the request for their first run and join the queue.
    task.remoteInstructions = [...(task.remoteInstructions ?? []), instruction].slice(-20);
    ctx.addMessage(task.id, 'user', instruction);
    if (!['ready', 'running', 'waiting', 'paused'].includes(task.status)) task.status = 'ready';
    task.updatedAt = now(); ctx.changed({ tasks: [task] });
  }
}

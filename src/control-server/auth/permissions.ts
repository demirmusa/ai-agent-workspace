import { ControlError, type ControlEvent, type ControlSettings, type ControlState, type Project, type TaskMessage } from '../types.js';
import { INVALID_RUN_TOKEN, tokenAllows } from '../run-tokens.js';
import { actingUser, type Principal } from './authentication.js';
import { roleAtLeast, type Directory } from './directory.js';
import { TOKEN_SCOPES, type AuthUser, type TeamRole, type TokenScope } from './store.js';
import type { CodeHostAccount } from '../code-hosts.js';
import type { CapturedChanges, CapturedKind } from '../db/change-capture.js';
import type { WorkRecords } from '../work-records.js';

/**
 * Who may do what: the one owner of authorization. Every API route declares a Permission (http/routes/permissions.ts)
 * and passes `authorize` before it runs; the state endpoint and the event stream show only what `Access` lets the
 * listener see. Without sign-in (single-user mode), the control token and a system administrator may do everything,
 * as before. A signed-in person acts in a project with their role in the team that owns it (auth/directory.ts);
 * projects of other teams, and their tasks, runs, questions, journal and terminals, stay invisible. A run token reaches
 * only what its grant allows (run-tokens.ts). A personal API token acts with its owner's current roles and a service
 * token with its team role (auth/api-tokens.ts); both are narrowed further by their scopes (`requiredScope`).
 */

/** What a person may do in a project, and the lowest team role that allows it. */
export const PROJECT_ACTIONS = {
  /** See the project, its tasks, runs, questions, journal, history, changes, branches and files. */
  view: 'viewer',
  /** Create, change and run tasks; planning, sync, schedules, milestones and the project's provider sessions. */
  run: 'member',
  /** Answer agents' questions and approvals. */
  answer: 'member',
  /** Merge and delete branches and run other Git commands of the Git panel. */
  merge: 'member',
  /** Project terminals, run scripts and changing files. */
  terminal: 'member',
  /** Change the project's settings, labels and code host connection. */
  manage: 'admin',
} as const satisfies Record<string, TeamRole>;
export type ProjectAction = keyof typeof PROJECT_ACTIONS;
export const isProjectAction = (value: unknown): value is ProjectAction => typeof value === 'string' && Object.hasOwn(PROJECT_ACTIONS, value);
/** The API token scope each project action needs: reading, changing work, or using terminals and files. */
export const ACTION_SCOPES = { view: 'read', run: 'write', answer: 'write', merge: 'write', terminal: 'terminal', manage: 'write' } as const satisfies Record<ProjectAction, TokenScope>;
const SAFE_METHODS = new Set(['GET', 'HEAD']);

/** What a permission check knows about a request (a RouteContext): its path's segments, its route's named segments, query and (read once) body. */
export interface PermissionRequest { method: string; parts: readonly string[]; args: Readonly<Record<string, string>>; query: URLSearchParams; body(): Promise<unknown> }
/** Finds the project of a record the request names; undefined when there is no such record. */
export interface ProjectLookup {
  project(id: string): Project | undefined;
  taskProject(taskId: string): string | undefined;
  /** The project that owns a workflow; null for a workflow shared by every project, undefined when there is no such workflow. */
  workflowProject(workflowId: string): string | null | undefined;
  /** The global settings, for rules that depend on what a system administrator allows. */
  settings(): ControlSettings;
}

/** A project action whose project the request body or query names, or that needs a system administrator for some inputs. */
export interface ProjectRule {
  action: ProjectAction;
  /** The projects the request acts on; by default the one of the path's `:project`, `:task`, `:run`, `:question` or `:schedule`. */
  projects?(request: PermissionRequest, lookup: ProjectLookup): Promise<readonly (string | undefined)[]>;
  /** Whether this request also needs a system administrator, such as one that moves a project to another folder. */
  system?(request: PermissionRequest, lookup: ProjectLookup): Promise<boolean>;
  /** Whether the request acts on a record no project owns (shared by every project, such as a workflow for every project): then anyone signed in may make it. */
  shared?(request: PermissionRequest, lookup: ProjectLookup): Promise<boolean>;
}
/**
 * Who may call a route:
 * - `public`: anyone, before sign-in (the sign-in requests);
 * - `signed-in`: anyone signed in; a list it returns holds only what the caller may see (`Access`);
 * - `directory`: anyone signed in; auth/directory.ts checks the team role itself;
 * - `system`: system administrators (in single-user mode: the local user and the control token);
 * - a project action, or a ProjectRule: that action in the project the request acts on.
 */
export type Permission = 'public' | 'signed-in' | 'directory' | 'system' | ProjectAction | ProjectRule;

/**
 * The scope an API token needs for a request: `admin` for service and team administration, the action's scope
 * (ACTION_SCOPES) in a project, else `read` to read and `write` to change. Public requests need none.
 */
export function requiredScope(permission: Permission, method: string): TokenScope | undefined {
  if (permission === 'public') return undefined;
  if (permission === 'system' || permission === 'directory') return 'admin';
  if (permission === 'signed-in') return SAFE_METHODS.has(method) ? 'read' : 'write';
  return ACTION_SCOPES[typeof permission === 'string' ? permission : permission.action];
}

/** The path's segment names that identify the project a route acts on, in the order they are looked at. */
export const PROJECT_ARGS = ['project', 'task', 'run', 'question', 'schedule'] as const;
const GLOBAL = '*';

/**
 * What a principal may see and do: everything, or for each visible project the principal's role in it; an API token's
 * scopes narrow either.
 */
export class Access {
  /** Single-user mode, the control token and system administrators. */
  static readonly all = new Access(undefined, undefined);
  /** Run tokens and requests before sign-in: no project. */
  static readonly none = new Access(new Map(), undefined);
  private constructor(private readonly roles: ReadonlyMap<string, TeamRole> | undefined, private readonly scopes: ReadonlySet<TokenScope> | undefined) {}
  /** Roles per project (undefined: every project, as a system administrator), narrowed by an API token's scopes; every scope is no limit. */
  static of(roles: ReadonlyMap<string, TeamRole> | undefined, scopes?: readonly TokenScope[]): Access {
    const limit = scopes && !TOKEN_SCOPES.every((scope) => scopes.includes(scope)) ? new Set(scopes) : undefined;
    return roles === undefined && !limit ? Access.all : new Access(roles, limit);
  }

  /** Every project with the admin role: single-user mode, the control token, system administrators and their tokens. */
  get unrestricted(): boolean { return this.roles === undefined; }
  /** Service-wide administration: unrestricted, and not narrowed by a token without the admin scope. */
  get system(): boolean { return this.unrestricted && this.allows('admin'); }
  /** Nothing to filter or narrow: the state and the stream go out unchanged. */
  get everything(): boolean { return this.roles === undefined && this.scopes === undefined; }
  /** Whether an API token's scopes allow requests that need `scope`; always without a token. */
  allows(scope: TokenScope): boolean { return !this.scopes || this.scopes.has(scope); }
  /** The principal's role in a project; undefined when the project is not visible. */
  role(projectId: string): TeamRole | undefined { return this.roles ? this.roles.get(projectId) : 'admin'; }
  sees(projectId: string | null | undefined): boolean { return !this.roles || (typeof projectId === 'string' && this.roles.has(projectId)); }
  can(action: ProjectAction, projectId: string): boolean { return roleAtLeast(this.role(projectId), PROJECT_ACTIONS[action]) && this.allows(ACTION_SCOPES[action]); }
  /** The records of visible projects; a record without a project (a workflow for every project) is shared. */
  inProjects<T extends { projectId?: string | null }>(items: readonly T[]): T[] { return this.roles ? items.filter((item) => item.projectId == null || this.sees(item.projectId)) : [...items]; }
  /** Listeners with the same key see the same state, so they share one patch baseline. */
  get key(): string { return `${this.roles ? JSON.stringify([...this.roles].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : GLOBAL}${this.scopes ? ` ${[...this.scopes].join(',')}` : ''}`; }
  /**
   * What the interface reads to hide actions; absent when everything is allowed. `roles` per visible project, or `all`
   * for every project; `actions` lists only the actions the scopes allow; `system` when service administration is allowed.
   */
  view(): { roles?: Record<string, TeamRole>; all?: true; system?: true; actions: Partial<Record<ProjectAction, TeamRole>> } | undefined {
    if (this.everything) return undefined;
    const actions = Object.fromEntries(Object.entries(PROJECT_ACTIONS).filter(([action]) => this.allows(ACTION_SCOPES[action as ProjectAction])));
    return { ...(this.roles ? { roles: Object.fromEntries(this.roles) } : { all: true as const }), ...(this.system ? { system: true as const } : {}), actions };
  }
}

/** What a code host trigger asks to do, in the words of a refusal. */
const TRIGGER_VERBS = { run: 'start work or send requests', answer: 'answer agents' } as const;
/**
 * The person a code host trigger acts as (when its account is linked), or why it may not act (`refused`): the full `reason`
 * for the journal and the audit log, and the `notice` the possibly public work item gets, which names only the account.
 */
export interface CodeHostTrigger { user?: AuthUser; refused?: { reason: string; notice: string } }

/** The signed-in person behind a principal (or a service token), for what each keeps apart (such as the unsaved task form). */
export const personOf = (principal: Principal): string | undefined => actingUser(principal)?.id ?? (principal.kind === 'api-token' ? principal.token.id : undefined);

export interface PermissionDependencies {
  /** The live control state (with terminals), read for each check. */
  state(): ControlState;
  /** Tasks, runs and questions, also those outside the live state (work-records.ts). */
  records(): Pick<WorkRecords, 'task' | 'run' | 'question'>;
  /** Users, teams and roles; only with sign-in. */
  directory: Directory | undefined;
}

export class Permissions implements ProjectLookup {
  constructor(private readonly deps: PermissionDependencies) {}

  /**
   * What the principal may see: everything without sign-in, for the control token and system administrators; else the
   * projects of its teams. A personal API token has its owner's roles as they are now, a service token its team role;
   * the scopes of either narrow them.
   */
  access(principal: Principal): Access {
    if (principal.kind === 'local' || principal.kind === 'control-token') return Access.all;
    const user = actingUser(principal), scopes = principal.kind === 'api-token' ? principal.token.scopes : undefined;
    if (user) return this.userAccess(user, scopes);
    const directory = this.deps.directory;
    if (directory && principal.kind === 'api-token' && principal.token.teamId && principal.token.role) return Access.of(this.projectRoles(directory, new Map([[principal.token.teamId, principal.token.role]])), scopes);
    return Access.none;
  }
  /** What a person may do now: every project as a system administrator, else their role in the team of each project. */
  private userAccess(user: AuthUser, scopes?: readonly TokenScope[]): Access {
    if (user.admin) return Access.of(undefined, scopes);
    const directory = this.deps.directory;
    if (!directory) return Access.none;
    return Access.of(this.projectRoles(directory, new Map(directory.memberships(user).map((membership) => [membership.teamId, membership.role]))), scopes);
  }

  /**
   * Whether a request or answer from a code host account (a comment, or a new work item with the trigger word or the
   * project's automatic start) may act in a project, and as which person. The host's own trust filter (write access to
   * the repository) has already let it through; this is the second gate. An account acts as the person it is linked to
   * (by the host's stable account id). A project with `linkedUsersOnly` refuses an account nobody linked, a service
   * without sign-in, and a person whose role in the project's team does not allow the action (`run` to start or continue
   * work, `answer` to answer an agent): the trigger never runs with anyone else's rights. Without the option any trusted
   * account may trigger, as before; a linked one is still named as the person who did.
   */
  codeHostTrigger(project: Project, host: { id: string; name: string }, account: CodeHostAccount | undefined, action: 'run' | 'answer'): CodeHostTrigger {
    const user = account && this.deps.directory?.userOfAccount(host.id, account.id), who = account ? `@${account.login}` : `The ${host.name} author`;
    if (!project.linkedUsersOnly) return user ? { user } : {};
    // The work item may be public: its notice names only the account, never the AIWS user, role or team behind it.
    const refused = (reason: string): NonNullable<CodeHostTrigger['refused']> => ({ reason, notice: `${who} is not allowed to ${TRIGGER_VERBS[action]} in this project.` });
    if (!this.deps.directory) return { refused: refused(`this project lets only ${host.name} accounts linked to AIWS users ${TRIGGER_VERBS[action]}, and this service has no sign-in to link them.`) };
    if (!account) return { refused: refused(`this project lets only linked AIWS users ${TRIGGER_VERBS[action]}, and ${host.name} did not say who wrote this.`) };
    if (!user) return { refused: refused(`${who} has not linked their ${host.name} account to an AIWS user. This project lets only linked users ${TRIGGER_VERBS[action]}; link the account from the AIWS account menu.`) };
    const access = this.userAccess(user);
    if (!access.can(action, project.id)) return { user, refused: refused(`${user.name} (${who}) may not ${TRIGGER_VERBS[action]} in this project: it needs the ${PROJECT_ACTIONS[action]} role in the project's team.`) };
    return { user };
  }
  /** The role in each project, from the role in each team. */
  private projectRoles(directory: Directory, teams: ReadonlyMap<string, TeamRole>): Map<string, TeamRole> {
    const roles = new Map<string, TeamRole>(), state = this.deps.state();
    for (const project of [...state.projects, ...(state.generalWorkspace ? [state.generalWorkspace] : [])]) {
      const role = teams.get(directory.teamOf(project));
      if (role) roles.set(project.id, role);
    }
    return roles;
  }

  /**
   * Throws unless the principal may make the request. A route without a permission is refused for everyone; a project
   * the principal cannot see is not found (404); a role too low for the action is forbidden (403).
   */
  async authorize(principal: Principal, permission: Permission | undefined, request: PermissionRequest): Promise<void> {
    if (permission === undefined) throw new ControlError('This API route has no permission rule.', 403);
    if (permission === 'public') return;
    if (principal.kind === 'run') {
      const questionRun = (id: string): string | undefined => this.deps.records().question(id)?.runId;
      if (await tokenAllows(principal.grant, { method: request.method, parts: request.parts, body: () => request.body(), questionRun })) return;
      // A finishing worker may only upload its result; for everything else its token is no longer valid.
      throw principal.grant.active() ? new ControlError('A run token reaches only its own run.', 403) : new ControlError(INVALID_RUN_TOKEN, 401);
    }
    if (principal.kind === 'anonymous') throw new ControlError('Sign in to continue.', 401);
    const access = this.access(principal), scope = requiredScope(permission, request.method);
    if (scope && !access.allows(scope)) throw new ControlError(`The API token does not have the ${scope} scope this request needs.`, 403);
    if (permission === 'signed-in' || permission === 'directory') return;
    if (permission === 'system') { if (access.system) return; throw new ControlError('Only a system administrator may do this.', 403); }
    const rule: ProjectRule = typeof permission === 'string' ? { action: permission } : permission;
    if (!access.unrestricted) {
      if (rule.shared && await rule.shared(request, this)) return;
      const projects = rule.projects ? await rule.projects(request, this) : [this.projectOfPath(request.args)];
      if (!projects.length) throw new ControlError('The request names no project.', 400);
      for (const projectId of projects) {
        if (!projectId || !access.sees(projectId)) throw new ControlError('Not found.', 404);
        if (!access.can(rule.action, projectId)) throw new ControlError(`This needs the ${PROJECT_ACTIONS[rule.action]} role in the project's team.`, 403);
      }
    }
    if (rule.system && !access.system && await rule.system(request, this)) throw new ControlError('Only a system administrator may do this.', 403);
  }

  project(id: string): Project | undefined {
    const state = this.deps.state();
    return state.projects.find((project) => project.id === id) ?? (state.generalWorkspace?.id === id ? state.generalWorkspace : undefined);
  }
  taskProject(taskId: string): string | undefined { return this.deps.records().task(taskId)?.projectId; }
  workflowProject(workflowId: string): string | null | undefined { return this.deps.state().workflows.find((workflow) => workflow.id === workflowId)?.projectId; }
  settings(): ControlSettings { return this.deps.state().settings; }
  /** The project of the first record the path names (PROJECT_ARGS); undefined when that record does not exist. */
  projectOfPath(args: Readonly<Record<string, string>>): string | undefined {
    const state = this.deps.state();
    if (args.project !== undefined) return this.project(args.project)?.id;
    if (args.task !== undefined) return this.taskProject(args.task);
    if (args.run !== undefined) { const run = this.deps.records().run(args.run); return run && this.taskProject(run.taskId); }
    if (args.question !== undefined) { const question = this.deps.records().question(args.question); return question && this.taskProject(question.taskId); }
    if (args.schedule !== undefined) return state.schedules.find((item) => item.id === args.schedule)?.projectId;
    return undefined;
  }

  /** The records of the state the access lets one see, for the state endpoint and the event stream. */
  scope(access: Access): VisibleScope { return access.everything ? EVERYTHING : new ProjectScope(access, this.deps.records(), this.deps.state()); }
  /** The state with only what the access lets one see; an unrestricted access gets it unchanged. */
  visibleState(state: ControlState, access: Access): ControlState { return this.scope(access).state(state); }
}

/** Filters the state and the event stream's messages for one access. */
export interface VisibleScope {
  state(view: ControlState): ControlState;
  /** Whether a removal may disclose this record's id to this audience. */
  removal(kind: CapturedKind, id: string, changes: CapturedChanges): boolean;
  journal(delta: { events: ControlEvent[]; messages: TaskMessage[] }): { events: ControlEvent[]; messages: TaskMessage[] };
  /** An event stream message of the given type, or undefined when none of it may be seen. */
  message(type: string, value: object): object | undefined;
}
const EVERYTHING: VisibleScope = { state: (view) => view, removal: () => true, journal: (delta) => delta, message: (_type, value) => value };

/**
 * What one restricted access sees (per broadcast). Each task and run is looked up once, when the scope first meets it,
 * so one created since the scope was made is found too and its first output is not lost.
 */
class ProjectScope implements VisibleScope {
  private readonly tasks = new Set<string>(); private readonly runs = new Set<string>();
  constructor(private readonly access: Access, private readonly records: Pick<WorkRecords, 'task' | 'run'>, private readonly live: Pick<ControlState, 'terminals' | 'tasks' | 'runs'>) {
    for (const task of live.tasks) if (access.sees(task.projectId)) this.tasks.add(task.id);
    for (const run of live.runs) if (this.tasks.has(run.taskId)) this.runs.add(run.id);
  }
  private task(taskId: string): boolean {
    if (this.tasks.has(taskId)) return true;
    const task = this.records.task(taskId);
    return Boolean(task && this.access.sees(task.projectId) && this.tasks.add(taskId));
  }
  private run(runId: string): boolean {
    if (this.runs.has(runId)) return true;
    const run = this.records.run(runId);
    return Boolean(run && this.task(run.taskId) && this.runs.add(runId));
  }
  private event = (event: ControlEvent): boolean => event.taskId ? this.task(event.taskId) : event.runId ? this.run(event.runId) : this.access.sees(eventProject(event));
  private taskMessage = (message: TaskMessage): boolean => this.task(message.taskId);
  private keyed = <T>(record: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(record).filter(([projectId]) => this.access.sees(projectId)));

  removal(kind: CapturedKind, id: string, changes: CapturedChanges): boolean {
    const change = changes.of(kind).get(id);
    if (!change || change.created) return false;
    if (kind === 'projects') return this.access.sees(id);
    if (kind === 'agents' || kind === 'skills') return true;
    if (change.oldTaskId) {
      const task = changes.of('tasks').get(change.oldTaskId);
      return task?.oldProjectId ? this.access.sees(task.oldProjectId) : this.task(change.oldTaskId);
    }
    return (kind === 'workflows' && change.oldProjectId === '') || this.access.sees(change.oldProjectId);
  }
  state(view: ControlState): ControlState {
    const { access } = this, filtered: Record<string, unknown> = { ...view };
    const set = <K extends keyof ControlState>(key: K, value: (current: NonNullable<ControlState[K]>) => unknown): void => { if (view[key] !== undefined) filtered[key] = value(view[key]!); };
    set('projects', (projects) => projects.filter((project) => access.sees(project.id)));
    set('projectTerminalStatus', (statuses) => Object.fromEntries(Object.entries(statuses).filter(([id]) => access.can('terminal', id))));
    set('tasks', (tasks) => tasks.filter((task) => this.task(task.id)));
    set('runs', (runs) => runs.filter((run) => this.run(run.id)));
    set('questions', (questions) => questions.filter((question) => this.task(question.taskId)));
    set('events', (events) => events.filter(this.event));
    set('messages', (messages) => messages.filter(this.taskMessage));
    set('plannerMessages', (messages) => messages.filter((message) => access.sees(message.projectId)));
    set('schedules', (schedules) => access.inProjects(schedules));
    set('workflows', (workflows) => access.inProjects(workflows));
    for (const key of ['resolvedProviderSettings', 'projectStats', 'projectTeams', 'projectClaims', 'organizations', 'ignoredWorkItems', 'codeHostWatch'] as const) set(key, (record) => this.keyed(record as Record<string, unknown>));
    set('agentAvailability', (availability) => Object.fromEntries(Object.entries(availability).map(([agentId, entry]) => [agentId, entry.runId && !this.run(entry.runId) ? { ...entry, runId: null } : entry])));
    if (view.generalWorkspace && !access.sees(view.generalWorkspace.id)) delete filtered.generalWorkspace;
    filtered.access = access.view();
    return filtered as unknown as ControlState;
  }
  journal(delta: { events: ControlEvent[]; messages: TaskMessage[] }): { events: ControlEvent[]; messages: TaskMessage[] } {
    return { events: delta.events.filter(this.event), messages: delta.messages.filter(this.taskMessage) };
  }
  message(type: string, value: object): object | undefined {
    const record = value as { runId?: unknown; projectId?: unknown; events?: ControlEvent[]; messages?: TaskMessage[]; runs?: { id: string }[]; tasks?: { id: string }[] };
    switch (type) {
      case 'terminal': {
        // Agent run output goes to who sees the run; a project terminal's to who may use the project's terminals.
        const runId = String(record.runId), terminal = this.live.terminals?.find((item) => item.id === runId);
        return (terminal ? this.access.can('terminal', terminal.projectId) : this.run(runId)) ? value : undefined;
      }
      case 'shells': return typeof record.projectId === 'string' && this.access.can('terminal', record.projectId) ? value : undefined;
      case 'files': case 'draft': case 'organize': return this.access.sees(record.projectId as string | undefined) ? value : undefined;
      case 'update': return { ...value, ...this.journal({ events: record.events ?? [], messages: record.messages ?? [] }), runs: (record.runs ?? []).filter((run) => this.run(run.id)), tasks: (record.tasks ?? []).filter((task) => this.task(task.id)) };
      case 'plugins': return value;
      default: return undefined;
    }
  }
}
/** The project a journal entry without a task or run belongs to, such as a schedule's or a sync's. */
const eventProject = (event: ControlEvent): string | undefined => {
  const projectId = (event.data as { projectId?: unknown } | null | undefined)?.projectId;
  return typeof projectId === 'string' ? projectId : undefined;
};

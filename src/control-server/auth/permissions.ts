import { ControlError, type ControlEvent, type ControlState, type Project, type TaskMessage } from '../types.js';
import { INVALID_RUN_TOKEN, tokenAllows } from '../run-tokens.js';
import type { Principal } from './authentication.js';
import { roleAtLeast, type Directory } from './directory.js';
import type { TeamRole } from './store.js';

/**
 * Who may do what: the one owner of authorization. Every API route declares a Permission (http/routes/permissions.ts)
 * and passes `authorize` before it runs; the state endpoint and the event stream show only what `Access` lets the
 * listener see. Without sign-in (single-user mode), the control token and a system administrator may do everything,
 * as before. A signed-in person acts in a project with their role in the team that owns it (auth/directory.ts);
 * projects of other teams, and their tasks, runs, questions, journal and terminals, stay invisible. A run token reaches
 * only what its grant allows (run-tokens.ts).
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

/** What a permission check knows about a request (a RouteContext): its path's segments, its route's named segments, query and (read once) body. */
export interface PermissionRequest { method: string; parts: readonly string[]; args: Readonly<Record<string, string>>; query: URLSearchParams; body(): Promise<unknown> }
/** Finds the project of a record the request names; undefined when there is no such record. */
export interface ProjectLookup {
  project(id: string): Project | undefined;
  taskProject(taskId: string): string | undefined;
  /** The project that owns a workflow; null for a workflow shared by every project, undefined when there is no such workflow. */
  workflowProject(workflowId: string): string | null | undefined;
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

/** The path's segment names that identify the project a route acts on, in the order they are looked at. */
export const PROJECT_ARGS = ['project', 'task', 'run', 'question', 'schedule'] as const;
const GLOBAL = '*';

/** What a principal may see and do: everything, or for each visible project the principal's role in it. */
export class Access {
  /** Single-user mode, the control token and system administrators. */
  static readonly all = new Access(undefined);
  /** Run tokens and requests before sign-in: no project. */
  static readonly none = new Access(new Map());
  private constructor(private readonly roles: ReadonlyMap<string, TeamRole> | undefined) {}
  static of(roles: ReadonlyMap<string, TeamRole>): Access { return new Access(roles); }

  get unrestricted(): boolean { return this.roles === undefined; }
  /** The principal's role in a project; undefined when the project is not visible. */
  role(projectId: string): TeamRole | undefined { return this.roles ? this.roles.get(projectId) : 'admin'; }
  sees(projectId: string | null | undefined): boolean { return !this.roles || (typeof projectId === 'string' && this.roles.has(projectId)); }
  can(action: ProjectAction, projectId: string): boolean { return roleAtLeast(this.role(projectId), PROJECT_ACTIONS[action]); }
  /** The records of visible projects; a record without a project (a workflow for every project) is shared. */
  inProjects<T extends { projectId?: string | null }>(items: readonly T[]): T[] { return this.roles ? items.filter((item) => item.projectId == null || this.sees(item.projectId)) : [...items]; }
  /** Listeners with the same key see the same state, so they share one patch baseline. */
  get key(): string { return this.roles ? JSON.stringify([...this.roles].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : GLOBAL; }
  /** What the interface reads to hide actions; absent when everything is allowed. */
  view(): { roles: Record<string, TeamRole>; actions: typeof PROJECT_ACTIONS } | undefined { return this.roles && { roles: Object.fromEntries(this.roles), actions: PROJECT_ACTIONS }; }
}

/** The signed-in person behind a principal, for what each person keeps apart (such as the unsaved task form). */
export const personOf = (principal: Principal): string | undefined => principal.kind === 'user' ? principal.user.id : undefined;

export interface PermissionDependencies {
  /** The live control state (with terminals), read for each check. */
  state(): ControlState;
  /** Users, teams and roles; only with sign-in. */
  directory: Directory | undefined;
}

export class Permissions implements ProjectLookup {
  constructor(private readonly deps: PermissionDependencies) {}

  /** What the principal may see: everything without sign-in, for the control token and system administrators; else the projects of its teams. */
  access(principal: Principal): Access {
    if (principal.kind === 'local' || principal.kind === 'control-token' || (principal.kind === 'user' && principal.user.admin)) return Access.all;
    const directory = this.deps.directory;
    if (principal.kind !== 'user' || !directory) return Access.none;
    const teams = new Map(directory.memberships(principal.user).map((membership) => [membership.teamId, membership.role]));
    const roles = new Map<string, TeamRole>(), state = this.deps.state();
    for (const project of [...state.projects, ...(state.generalWorkspace ? [state.generalWorkspace] : [])]) {
      const role = teams.get(directory.teamOf(project));
      if (role) roles.set(project.id, role);
    }
    return Access.of(roles);
  }

  /**
   * Throws unless the principal may make the request. A route without a permission is refused for everyone; a project
   * the principal cannot see is not found (404); a role too low for the action is forbidden (403).
   */
  async authorize(principal: Principal, permission: Permission | undefined, request: PermissionRequest): Promise<void> {
    if (permission === undefined) throw new ControlError('This API route has no permission rule.', 403);
    if (permission === 'public') return;
    if (principal.kind === 'run') {
      const questionRun = (id: string): string | undefined => this.deps.state().questions.find((question) => question.id === id)?.runId;
      if (await tokenAllows(principal.grant, { method: request.method, parts: request.parts, body: () => request.body(), questionRun })) return;
      // A finishing worker may only upload its result; for everything else its token is no longer valid.
      throw principal.grant.active() ? new ControlError('A run token reaches only its own run.', 403) : new ControlError(INVALID_RUN_TOKEN, 401);
    }
    if (principal.kind === 'anonymous') throw new ControlError('Sign in to continue.', 401);
    const access = this.access(principal);
    if (access.unrestricted || permission === 'signed-in' || permission === 'directory') return;
    if (permission === 'system') throw new ControlError('Only a system administrator may do this.', 403);
    const rule: ProjectRule = typeof permission === 'string' ? { action: permission } : permission;
    if (rule.shared && await rule.shared(request, this)) return;
    const projects = rule.projects ? await rule.projects(request, this) : [this.projectOfPath(request.args)];
    if (!projects.length) throw new ControlError('The request names no project.', 400);
    for (const projectId of projects) {
      if (!projectId || !access.sees(projectId)) throw new ControlError('Not found.', 404);
      if (!access.can(rule.action, projectId)) throw new ControlError(`This needs the ${PROJECT_ACTIONS[rule.action]} role in the project's team.`, 403);
    }
    if (rule.system && await rule.system(request, this)) throw new ControlError('Only a system administrator may do this.', 403);
  }

  project(id: string): Project | undefined {
    const state = this.deps.state();
    return state.projects.find((project) => project.id === id) ?? (state.generalWorkspace?.id === id ? state.generalWorkspace : undefined);
  }
  taskProject(taskId: string): string | undefined { return this.deps.state().tasks.find((task) => task.id === taskId)?.projectId; }
  workflowProject(workflowId: string): string | null | undefined { return this.deps.state().workflows.find((workflow) => workflow.id === workflowId)?.projectId; }
  /** The project of the first record the path names (PROJECT_ARGS); undefined when that record does not exist. */
  projectOfPath(args: Readonly<Record<string, string>>): string | undefined {
    const state = this.deps.state();
    if (args.project !== undefined) return this.project(args.project)?.id;
    if (args.task !== undefined) return this.taskProject(args.task);
    if (args.run !== undefined) { const run = state.runs.find((item) => item.id === args.run); return run && this.taskProject(run.taskId); }
    if (args.question !== undefined) { const question = state.questions.find((item) => item.id === args.question); return question && this.taskProject(question.taskId); }
    if (args.schedule !== undefined) return state.schedules.find((item) => item.id === args.schedule)?.projectId;
    return undefined;
  }

  /** The records of the state the access lets one see, for the state endpoint and the event stream. */
  scope(access: Access): VisibleScope { return access.unrestricted ? EVERYTHING : new ProjectScope(access, this.deps.state()); }
  /** The state with only what the access lets one see; an unrestricted access gets it unchanged. */
  visibleState(state: ControlState, access: Access): ControlState { return this.scope(access).state(state); }
}

/** Filters the state and the event stream's messages for one access. */
export interface VisibleScope {
  state(view: ControlState): ControlState;
  journal(delta: { events: ControlEvent[]; messages: TaskMessage[] }): { events: ControlEvent[]; messages: TaskMessage[] };
  /** An event stream message of the given type, or undefined when none of it may be seen. */
  message(type: string, value: object): object | undefined;
}
const EVERYTHING: VisibleScope = { state: (view) => view, journal: (delta) => delta, message: (_type, value) => value };

/**
 * What one restricted access sees. The visible tasks and runs are collected once (per broadcast); a task, run or
 * terminal created since is looked up in the live state, so its first output is not lost.
 */
class ProjectScope implements VisibleScope {
  private readonly tasks = new Set<string>(); private readonly runs = new Set<string>();
  constructor(private readonly access: Access, private readonly live: ControlState) {
    for (const task of live.tasks) if (access.sees(task.projectId)) this.tasks.add(task.id);
    for (const run of live.runs) if (this.tasks.has(run.taskId)) this.runs.add(run.id);
  }
  private task(taskId: string): boolean {
    if (this.tasks.has(taskId)) return true;
    const task = this.live.tasks.find((item) => item.id === taskId);
    return Boolean(task && this.access.sees(task.projectId) && this.tasks.add(taskId));
  }
  private run(runId: string): boolean {
    if (this.runs.has(runId)) return true;
    const run = this.live.runs.find((item) => item.id === runId);
    return Boolean(run && this.task(run.taskId) && this.runs.add(runId));
  }
  private event = (event: ControlEvent): boolean => event.taskId ? this.task(event.taskId) : event.runId ? this.run(event.runId) : this.access.sees(eventProject(event));
  private taskMessage = (message: TaskMessage): boolean => this.task(message.taskId);
  private keyed = <T>(record: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(record).filter(([projectId]) => this.access.sees(projectId)));

  state(view: ControlState): ControlState {
    const { access } = this, filtered: Record<string, unknown> = { ...view };
    const set = <K extends keyof ControlState>(key: K, value: (current: NonNullable<ControlState[K]>) => unknown): void => { if (view[key] !== undefined) filtered[key] = value(view[key]!); };
    set('projects', (projects) => projects.filter((project) => access.sees(project.id)));
    set('tasks', (tasks) => tasks.filter((task) => this.task(task.id)));
    set('runs', (runs) => runs.filter((run) => this.run(run.id)));
    set('questions', (questions) => questions.filter((question) => this.task(question.taskId)));
    set('events', (events) => events.filter(this.event));
    set('messages', (messages) => messages.filter(this.taskMessage));
    set('plannerMessages', (messages) => messages.filter((message) => access.sees(message.projectId)));
    set('schedules', (schedules) => access.inProjects(schedules));
    set('workflows', (workflows) => access.inProjects(workflows));
    for (const key of ['resolvedProviderSettings', 'organizations', 'ignoredWorkItems', 'codeHostWatch'] as const) set(key, (record) => this.keyed(record as Record<string, unknown>));
    set('agentAvailability', (availability) => Object.fromEntries(Object.entries(availability).map(([agentId, entry]) => [agentId, entry.runId && !this.run(entry.runId) ? { ...entry, runId: null } : entry])));
    if (view.generalWorkspace && !access.sees(view.generalWorkspace.id)) delete filtered.generalWorkspace;
    filtered.access = access.view();
    return filtered as unknown as ControlState;
  }
  journal(delta: { events: ControlEvent[]; messages: TaskMessage[] }): { events: ControlEvent[]; messages: TaskMessage[] } {
    return { events: delta.events.filter(this.event), messages: delta.messages.filter(this.taskMessage) };
  }
  message(type: string, value: object): object | undefined {
    const record = value as { runId?: unknown; projectId?: unknown; events?: ControlEvent[]; messages?: TaskMessage[]; runs?: { id: string }[] };
    switch (type) {
      case 'terminal': {
        // Agent run output goes to who sees the run; a project terminal's to who may use the project's terminals.
        const runId = String(record.runId), terminal = this.live.terminals?.find((item) => item.id === runId);
        return (terminal ? this.access.can('terminal', terminal.projectId) : this.run(runId)) ? value : undefined;
      }
      case 'shells': return typeof record.projectId === 'string' && this.access.can('terminal', record.projectId) ? value : undefined;
      case 'files': case 'draft': case 'organize': return this.access.sees(record.projectId as string | undefined) ? value : undefined;
      case 'update': return { ...value, ...this.journal({ events: record.events ?? [], messages: record.messages ?? [] }), runs: (record.runs ?? []).filter((run) => this.run(run.id)) };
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

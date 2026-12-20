import type { AuditCategory, AuditLog } from '../../audit-log.js';
import type { ControlState } from '../../types.js';
import type { WorkRecords } from '../../work-records.js';
import type { Route, RouteContext } from './context.js';
import { routeKey } from './context.js';

/**
 * What the audit log records about each API request that changes something (`METHOD path`, as the route declares it).
 * The server records it once the route succeeded (server.ts), with the principal and client of the request
 * (audit-log.ts), so the service's own code needs no audit calls for what the API does. Every route that is not a
 * GET or HEAD is listed here: a rule, or `null` when the route changes nothing worth auditing (terminal keystrokes,
 * drafts, previews) or its owner records it itself (sign-in, users, teams and tokens in auth/*). The route inventory
 * test fails for a route missing here.
 *
 * A record never holds a request body: only the values of the fields a rule names in `values` (short scalars such as
 * a status), and with `fields` the names of the fields that were sent (settings, for example), never their values.
 */
export interface AuditRule {
  category: AuditCategory;
  type: string;
  /** What the actor did, completed by the name of what the route acts on: "Ada <verb> Fix the login". */
  verb: string;
  /** Body fields recorded with their value: strings up to 200 characters, numbers and booleans. */
  values?: readonly string[];
  /** Record the names of the body's fields. */
  fields?: boolean;
  /** Decides from the request body: undefined skips the record; an object changes the rule for this request. */
  when?(body: Record<string, unknown>, c: RouteContext): Partial<Pick<AuditRule, 'category' | 'type' | 'verb'>> | undefined;
}

const rule = (category: AuditCategory, type: string, verb: string, more: Omit<AuditRule, 'category' | 'type' | 'verb'> = {}): AuditRule => ({ category, type, verb, ...more });
/** Task status changes from the board: starting, queueing, stopping, requesting the merge. Other task edits are not audited. */
const TASK_STATUS: Record<string, Pick<AuditRule, 'category' | 'type' | 'verb'>> = {
  ready: { category: 'task', type: 'task.queued', verb: 'queued task' },
  running: { category: 'task', type: 'task.started', verb: 'started task' },
  done: { category: 'merge', type: 'task.merge-requested', verb: 'requested the merge of task' },
  cancelled: { category: 'task', type: 'task.cancelled', verb: 'cancelled task' },
  backlog: { category: 'task', type: 'task.moved', verb: 'moved to the backlog task' },
};
const GIT_COMMANDS: Record<string, Pick<AuditRule, 'category' | 'type' | 'verb'>> = {
  push: { category: 'merge', type: 'git.push', verb: 'pushed the branch of project' },
  pull: { category: 'merge', type: 'git.pull', verb: 'pulled the main branch of project' },
  commit: { category: 'merge', type: 'git.commit', verb: 'committed changes in project' },
};

export const ROUTE_AUDIT: Readonly<Record<string, AuditRule | null>> = {
  // Sign-in, users, teams and tokens: auth/authentication.ts, auth/directory.ts, auth/provider-credentials.ts and auth/api-tokens.ts record them with their details.
  'POST auth/token': null,
  'POST auth/logout': null,
  'POST auth/link/:method': null,
  'PATCH users/:user': null,
  'DELETE users/:user': null,
  'PUT users/:user/accounts/:host': null,
  'DELETE users/:user/accounts/:host': null,
  'POST teams': null,
  'PATCH teams/:team': null,
  'DELETE teams/:team': null,
  'PUT teams/:team/members/:user': null,
  'DELETE teams/:team/members/:user': null,
  'PUT teams/:team/projects/:project': null,
  'PATCH teams/:team/credentials': null,
  'PUT teams/:team/credentials/:variable': null,
  'DELETE teams/:team/credentials/:variable': null,
  'POST tokens': null,
  'DELETE tokens/:token': null,

  // Service settings and credentials.
  'PATCH settings': rule('settings', 'settings.changed', 'changed the service settings', { fields: true }),
  'POST system/vacuum': rule('system', 'system.vacuum', 'compacted the control database'),
  'POST providers/:provider/accounts/install': rule('credential', 'provider.accounts.installed', 'turned on accounts for provider'),
  'POST providers/:provider/accounts/uninstall': rule('credential', 'provider.accounts.uninstalled', 'turned off accounts for provider'),
  'POST providers/:provider/accounts/current': rule('credential', 'provider.account.added', 'added the signed-in account of provider'),
  'POST providers/:provider/accounts/:account/switch': rule('credential', 'provider.account.switched', 'switched the account of provider'),
  'DELETE providers/:provider/accounts/:account': rule('credential', 'provider.account.removed', 'removed an account of provider'),
  'POST code-hosts/:host/authorize': rule('credential', 'code-host.authorized', 'started the sign-in of code host'),
  // A webhook delivery only flags projects to synchronize; the syncs and the requests they start are recorded with the code host as their source.
  'POST code-hosts/:host/webhook': null,
  'POST providers/:provider/models/refresh': null,
  'POST client-errors': null,
  'PUT events': null,
  'PUT task-draft': null,
  'DELETE task-draft': null,
  'POST attachments': null,
  'POST repository/branches': null,
  'POST repository/detect': null,

  // Agents' questions.
  'POST questions/:question/answer': rule('answer', 'question.answered', 'answered a question of task'),
  'POST runs/:run/reply': rule('answer', 'run.replied', 'replied to the code host for task'),

  // Workflows, schedules, agents and skills.
  'POST workflows': rule('catalog', 'workflow.created', 'created workflow'),
  'PATCH workflows/:workflow': rule('catalog', 'workflow.changed', 'changed workflow', { fields: true }),
  'DELETE workflows/:workflow': rule('catalog', 'workflow.deleted', 'deleted workflow'),
  'POST schedules/preview': null,
  'POST schedules/:schedule/run': rule('task', 'schedule.run', 'ran schedule'),
  'POST schedules': rule('catalog', 'schedule.created', 'created schedule'),
  'PATCH schedules/:schedule': rule('catalog', 'schedule.changed', 'changed schedule', { fields: true, values: ['enabled'] }),
  'DELETE schedules/:schedule': rule('catalog', 'schedule.deleted', 'deleted schedule'),
  'POST agents': rule('catalog', 'agent.created', 'created agent'),
  'PATCH agents/:agent': rule('catalog', 'agent.changed', 'changed agent', { fields: true }),
  'DELETE agents/:agent': rule('catalog', 'agent.deleted', 'deleted agent'),
  'POST skill-discovery/share': rule('catalog', 'skill.shared', 'shared a discovered skill'),
  'POST skill-discovery/remove': rule('catalog', 'skill.discovered-removed', 'removed a discovered skill'),
  'POST skill-discovery/import': rule('catalog', 'skill.imported', 'imported skill'),
  'POST skills/import': rule('catalog', 'skill.imported', 'imported skill'),
  'POST skills': rule('catalog', 'skill.created', 'created skill'),
  'PATCH skills/:skill': rule('catalog', 'skill.changed', 'changed skill', { fields: true }),
  'DELETE skills/:skill': rule('catalog', 'skill.deleted', 'deleted skill'),

  // Plugins: their own routes are the plugin's business, its storage its settings.
  'POST plugins': rule('plugin', 'plugin.installed', 'installed plugin'),
  'PATCH plugins/:plugin': rule('plugin', 'plugin.changed', 'changed plugin', { values: ['enabled'], fields: true }),
  'DELETE plugins/:plugin': rule('plugin', 'plugin.removed', 'removed plugin'),
  'PUT plugins/:plugin/storage/:key': rule('plugin', 'plugin.storage.changed', 'changed the stored data of plugin'),
  'DELETE plugins/:plugin/storage/:key': rule('plugin', 'plugin.storage.deleted', 'deleted stored data of plugin'),
  'POST plugins/:plugin/routes/*': null,
  'PUT plugins/:plugin/routes/*': null,
  'PATCH plugins/:plugin/routes/*': null,
  'DELETE plugins/:plugin/routes/*': null,
  'POST plugin-skill': rule('plugin', 'plugin.skill.installed', 'installed the plugin development skill'),

  // Projects.
  'POST projects': rule('project', 'project.created', 'added project'),
  'POST projects/reorder': null,
  // Workspaces only arrange the sidebar, like the project order.
  'POST workspaces': null,
  'PATCH workspaces/:workspace': null,
  'DELETE workspaces/:workspace': null,
  'POST workspaces/:workspace/projects': null,
  // The job names itself in the reply ("12 repositories from GitHub"); service/onboarding.ts records each project it adds as project.created.
  'POST onboarding': rule('project', 'project.onboarding', 'started onboarding', { values: ['host', 'connect', 'team'] }),
  'POST onboarding/scan': rule('project', 'project.discovery', 'scanned the code host for repositories that opted in'),
  'POST onboarding/:job/cancel': rule('project', 'project.onboarding.cancelled', 'cancelled a repository onboarding'),
  'PATCH projects/:project': rule('project', 'project.changed', 'changed the settings of project', { fields: true }),
  'DELETE projects/:project': rule('project', 'project.removed', 'removed project'),
  'POST projects/:project/connect': rule('project', 'project.connected', 'changed the code host connection of project', { when: (body) => body.takeOver === true ? { type: 'project.claim.taken-over', verb: 'connected and took over the repository of project' } : {} }),
  'POST projects/:project/claim': rule('project', 'project.claim', 'checked the repository claim of project', { when: (body) => body.takeOver === true ? { type: 'project.claim.taken-over', verb: 'took over the repository of project' } : {} }),
  'PUT projects/:project/labels': rule('project', 'project.labels', 'changed the labels of project'),
  'POST projects/:project/labels/import': rule('project', 'project.labels', 'imported labels into project'),
  'POST projects/:project/labels/export': rule('project', 'project.labels.exported', 'exported the labels of project'),
  'POST projects/:project/milestones': null,
  'PUT projects/:project/milestones/current': null,
  'POST projects/:project/milestones/assign': null,
  'PATCH projects/:project/milestones/:milestone': null,
  'DELETE projects/:project/milestones/:milestone': null,
  'PUT projects/:project/run-script-history/:script': null,
  'POST projects/:project/terminals': null,
  'PATCH projects/:project/terminals/:terminal': null,
  'POST projects/:project/terminals/:terminal/task': null,
  'POST projects/:project/terminals/:terminal/account': null,
  'POST projects/:project/terminals/:terminal/restart': null,
  'DELETE projects/:project/terminals/:terminal': null,
  'POST projects/:project/terminals/:terminal/input': null,
  'POST projects/:project/terminals/:terminal/images': null,
  'POST projects/:project/terminals/:terminal/clear': null,
  'POST projects/:project/terminals/:terminal/resize': null,
  'POST projects/:project/files/watch': null,
  'PUT projects/:project/files/content': null,
  'POST projects/:project/files/open': null,
  'POST projects/:project/files/create': null,
  'POST projects/:project/git/changes': rule('merge', 'git.changes', 'changed files in the working tree of project', { values: ['action'] }),
  'POST projects/:project/git/merge': rule('merge', 'git.merge', 'merged a branch in project', { values: ['branch', 'keep'] }),
  'POST projects/:project/git/delete': rule('merge', 'git.delete', 'deleted a branch or worktree in project', { values: ['branch'] }),
  'POST projects/:project/git/folders/open': null,
  'POST projects/:project/git/folders/delete': rule('merge', 'git.folders.deleted', 'deleted task folders in project'),
  'POST projects/:project/git/:command': rule('merge', 'git.command', 'ran a Git command in project', { when: (_body, c) => GIT_COMMANDS[c.args.command!] }),
  'POST projects/:project/sessions/import': null,
  'POST projects/:project/sessions/:session/import': null,
  'POST projects/:project/sessions/:session/resume': null,
  'POST projects/:project/sessions/:session/compact': null,
  'POST projects/:project/sync': null,
  'POST projects/:project/work-items/download': null,
  'POST projects/:project/plan': null,
  'POST projects/:project/draft': null,
  'POST projects/:project/draft/cancel': null,
  'POST projects/:project/organize': null,
  'POST projects/:project/organize/cancel': null,

  // Tasks and runs.
  'POST tasks/archive': rule('task', 'task.archived', 'archived or restored tasks', { values: ['archived'] }),
  'POST tasks/reorder': null,
  'POST tasks': rule('task', 'task.created', 'created task', { values: ['status'] }),
  // Only status changes and moves to another project are audited; edits of a task's text are not.
  'PATCH tasks/:task': rule('task', 'task.changed', 'changed task', { values: ['status', 'projectId'], when: (body) => typeof body.status === 'string' ? TASK_STATUS[body.status] ?? {} : typeof body.projectId === 'string' ? { type: 'task.moved', verb: 'moved to another project task' } : undefined }),
  'DELETE tasks/:task': rule('task', 'task.deleted', 'deleted task'),
  'POST tasks/:task/fork': rule('task', 'task.forked', 'forked task'),
  'POST tasks/:task/run': rule('task', 'task.started', 'started task', { when: (_body, c) => (c.reply as { queued?: unknown } | undefined)?.queued ? TASK_STATUS.ready : {} }),
  'POST tasks/:task/restart': rule('task', 'task.restarted', 'restarted task'),
  'POST tasks/:task/transfer-session': rule('task', 'task.session-transferred', 'transferred the session of task'),
  'POST tasks/:task/handoff': rule('task', 'task.handoff', 'handed off task'),
  'POST tasks/:task/handoff/dismiss': null,
  'POST tasks/:task/resume-session': rule('task', 'task.session-resumed', 'resumed the session of task'),
  'POST tasks/:task/changes': rule('merge', 'task.changes', 'changed files of task', { values: ['action'] }),
  'POST tasks/:task/messages': null,
  'POST runs/:run/images': null,
  'POST runs/:run/context': null,
  'POST runs/:run/workspace/result': null,
  'POST runs/:run/input': null,
  'POST runs/:run/terminal/input': null,
  'POST runs/:run/clear': null,
  'POST runs/:run/terminal/clear': null,
  'POST runs/:run/resize': null,
  'POST runs/:run/terminal/resize': null,
  'POST runs/:run/questions': null,
  'POST runs/:run/complete': null,
  'POST runs/:run/session': null,
  'POST runs/:run/pause': rule('task', 'run.paused', 'paused the run of task'),
  'POST runs/:run/resume': rule('task', 'run.resumed', 'resumed the run of task'),
  'POST runs/:run/stop': rule('task', 'run.stopped', 'stopped the run of task'),
  'POST runs/:run/interrupt': rule('task', 'run.interrupted', 'interrupted the run of task'),
  'POST runs/:run/deliver-now': null,
  'POST runs/:run/command': null,
  'POST runs/:run/session-terminal': null,
};

/** The routes that change something and have no audit declaration; the route inventory test lists them. */
export const missingAuditRules = (routes: readonly Pick<Route, 'method' | 'path'>[]): string[] =>
  routes.filter((route) => route.method !== 'GET' && route.method !== 'HEAD').map(routeKey).filter((key) => !Object.hasOwn(ROUTE_AUDIT, key));

/** What a request acts on, read before the route runs (a deleted task has no title afterwards). */
export interface AuditSubject { projectId?: string; taskId?: string; name?: string }
export function auditSubject(state: ControlState, records: Pick<WorkRecords, 'task' | 'run' | 'question'>, args: Readonly<Record<string, string>>): AuditSubject {
  const taskOf = (taskId: string | undefined): AuditSubject => {
    const task = taskId === undefined ? undefined : records.task(taskId);
    return task ? { projectId: task.projectId, taskId: task.id, name: task.title } : {};
  };
  if (args.task !== undefined) return taskOf(args.task);
  if (args.run !== undefined) return taskOf(records.run(args.run)?.taskId);
  if (args.question !== undefined) return taskOf(records.question(args.question)?.taskId);
  if (args.project !== undefined) {
    const project = state.projects.find((item) => item.id === args.project) ?? (state.generalWorkspace?.id === args.project ? state.generalWorkspace : undefined);
    return project ? { projectId: project.id, name: project.name } : { projectId: args.project };
  }
  if (args.schedule !== undefined) { const schedule = state.schedules.find((item) => item.id === args.schedule); return schedule ? { projectId: schedule.projectId, name: schedule.name } : {}; }
  const named = (items: readonly { id: string; name: string }[], id: string): AuditSubject => ({ name: items.find((item) => item.id === id)?.name ?? id });
  if (args.workflow !== undefined) { const workflow = state.workflows.find((item) => item.id === args.workflow); return { ...(workflow?.projectId ? { projectId: workflow.projectId } : {}), name: workflow?.name ?? args.workflow }; }
  if (args.agent !== undefined) return named(state.agents, args.agent);
  if (args.skill !== undefined) return named(state.skills, args.skill);
  const id = args.plugin ?? args.provider ?? args.host;
  return id === undefined ? {} : { name: id };
}

/** The value of a body field a rule records: short text, a number or a boolean. */
const scalar = (value: unknown): unknown => typeof value === 'boolean' || typeof value === 'number' || value === null ? value : typeof value === 'string' && value.length <= 200 ? value : undefined;

/**
 * Records a request that succeeded, by its route's rule. `subject` was read before the route ran; a created record
 * names itself in the reply (`id` and `title` or `name`).
 */
export async function recordRequest(audit: AuditLog, c: RouteContext, rule: AuditRule, subject: AuditSubject): Promise<void> {
  const raw = await c.readBody()?.catch(() => undefined), body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  let applied: Pick<AuditRule, 'category' | 'type' | 'verb'> = rule;
  if (rule.when) { const change = rule.when(body, c); if (!change) return; applied = { ...rule, ...change }; }
  const reply = c.reply && typeof c.reply === 'object' ? c.reply as Record<string, unknown> : undefined;
  const created = !subject.name && reply && typeof reply.id === 'string' ? { id: reply.id, name: typeof reply.title === 'string' ? reply.title : typeof reply.name === 'string' ? reply.name : undefined, projectId: typeof reply.projectId === 'string' ? reply.projectId : undefined } : undefined;
  const name = subject.name ?? created?.name, projectId = subject.projectId ?? created?.projectId ?? (typeof body.projectId === 'string' ? body.projectId : undefined);
  const values = Object.fromEntries((rule.values ?? []).filter((key) => key in body).map((key) => [key, scalar(body[key])]).filter(([, value]) => value !== undefined));
  const data: Record<string, unknown> = {
    ...Object.fromEntries(Object.entries(c.args).filter(([key]) => key !== '*')),
    ...(created ? { id: created.id } : {}),
    ...(Object.keys(values).length ? { values } : {}),
    ...(rule.fields && Object.keys(body).length ? { fields: Object.keys(body).slice(0, 50) } : {}),
  };
  const taskId = subject.taskId ?? (created && reply && 'projectId' in reply && 'title' in reply ? created.id : undefined);
  const actor = audit.actor();
  audit.record({ category: applied.category, type: applied.type, message: `${actor.name} ${applied.verb}${name ? ` ${name}` : ''}.`, ...(projectId ? { projectId } : {}), ...(taskId ? { taskId } : {}), data });
}

import type { Permission, PermissionRequest, ProjectAction, ProjectLookup, ProjectRule } from '../../auth/permissions.js';
import { workerChangeNeedsSystem } from '../../execution-backends/worker.js';
import { GENERAL_WORKSPACE_ID } from '../../service/common.js';
import { routeKey, type Route } from './context.js';

/**
 * Who may call each API route (`METHOD path`, as the route declares it), checked by auth/permissions.ts before the
 * route runs. A route missing here is refused for everyone, and the route inventory test fails; add every new route
 * here with the narrowest permission that fits. Path segments `:project`, `:task`, `:run`, `:question` and
 * `:schedule` name the project a project action is checked in.
 */

const field = async (request: PermissionRequest, key: string): Promise<unknown> => { const body = await request.body(); return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>)[key] : undefined; };
const text = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;
/** The action in the project the body's `projectId` names. */
const bodyProject = (action: ProjectAction): ProjectRule => ({ action, projects: async (request) => [text(await field(request, 'projectId'))] });
/** The action in the project the query's `projectId` names. */
const queryProject = (action: ProjectAction): ProjectRule => ({ action, projects: async (request) => [request.query.get('projectId') ?? undefined] });
/** The action in the project of every task the body's `taskIds` lists. */
const bodyTasks = (action: ProjectAction): ProjectRule => ({ action, projects: async (request, lookup) => { const ids = await field(request, 'taskIds'); return Array.isArray(ids) ? ids.map((id) => lookup.taskProject(String(id))) : []; } });
/** A task change: in the task's project, and in the project the task moves to. */
const taskChange: ProjectRule = { action: 'run', projects: async (request, lookup: ProjectLookup) => { const target = text(await field(request, 'projectId')); return [lookup.taskProject(request.args.task!), ...(target ? [target] : [])]; } };
/**
 * Project settings. A system administrator is needed to point the project at another repository folder of the server,
 * or to give it a worker image that is neither the global one nor on the images the settings allow team administrators.
 */
const projectSettings: ProjectRule = { action: 'manage', system: async (request, lookup) => {
  const project = lookup.project(request.args.project!), folder = await field(request, 'repositoryPath');
  return (folder !== undefined && folder !== project?.repositoryPath) || workerChangeNeedsSystem(await field(request, 'worker'), project, lookup.settings());
} };
/** A project action that needs a system administrator when the body asks to take over a repository another controller claims (service/code-host-claims.ts). */
const takeOver = (action: ProjectAction): ProjectRule => ({ action, system: async (request) => await field(request, 'takeOver') === true });
/** A workflow by id: one of a project needs the action in that project; one shared by every project is open to everyone signed in (a missing one is not found by the route). */
const workflow = (action: ProjectAction): ProjectRule => ({ action, shared: async (request, lookup) => !lookup.workflowProject(request.args.workflow!), projects: async (request, lookup) => [lookup.workflowProject(request.args.workflow!) ?? undefined] });
const generalWorkspace: ProjectRule = { action: 'view', projects: async () => [GENERAL_WORKSPACE_ID] };

export const ROUTE_PERMISSIONS: Readonly<Record<string, Permission>> = {
  // Sign-in (http/routes/auth.ts): the sign-in page needs these while nobody is signed in.
  'GET auth/config': 'public',
  'GET auth/session': 'public',
  'POST auth/token': 'public',
  'POST auth/logout': 'signed-in',
  // Authentication.startLink accepts only a person signed in in the browser.
  'POST auth/link/:method': 'signed-in',

  // Service-wide (http/routes/system.ts).
  'GET token-usage': 'signed-in',
  'GET providers': 'signed-in',
  'GET providers/detect': 'signed-in',
  'GET providers/:provider/accounts': 'system',
  'POST providers/:provider/accounts/install': 'system',
  'POST providers/:provider/accounts/uninstall': 'system',
  'POST providers/:provider/accounts/current': 'system',
  'POST providers/:provider/accounts/:account/switch': 'system',
  'DELETE providers/:provider/accounts/:account': 'system',
  'POST providers/:provider/models/refresh': 'system',
  'POST client-errors': 'signed-in',
  'GET task-draft': 'signed-in',
  'PUT task-draft': 'signed-in',
  'DELETE task-draft': 'signed-in',
  'GET system/metrics': 'system',
  'POST system/vacuum': 'system',
  // Every worker of the service, of every team's projects, with the cluster's node names and events.
  'GET system/workers': 'system',
  'GET state': 'signed-in',
  'GET events': 'signed-in',
  'PUT events': 'signed-in',
  'GET settings': 'signed-in',
  'PATCH settings': 'system',
  'POST attachments': 'signed-in',
  'GET attachments/:attachment': 'signed-in',
  // Provider sessions anywhere on the server, also of other teams' repositories.
  'GET live-sessions': 'system',
  'GET live-sessions/:session': 'system',
  'GET live-sessions/:session/agents': 'system',
  'GET live-sessions/:session/agents/:agent/transcript': 'system',
  // Folders and repositories of the server's file system, for adding projects.
  'GET directories': 'system',
  'POST repository/branches': 'system',
  'POST repository/detect': 'system',
  'GET terminal-agents': 'signed-in',
  'GET agent-templates': 'signed-in',
  'GET code-hosts': 'signed-in',
  // The organizations and accounts every project's sync watches, and their request budgets: service-wide, like the sync settings.
  'GET code-hosts/polling': 'system',
  'GET code-hosts/:host/auth': 'signed-in',
  'POST code-hosts/:host/authorize': 'system',
  // Lists repositories with the service's code host sign-in, to add a project by cloning one: a system administrator action like adding a project.
  'GET code-hosts/:host/repositories': 'system',
  // Webhook deliveries from code hosts carry no session or token: the host's signature over the raw body, verified by its
  // plugin (code-host-webhooks.ts), is their credential. A delivery only makes connected projects synchronize sooner.
  'POST code-hosts/:host/webhook': 'public',
  'GET workspace': generalWorkspace,
  'GET questions': 'signed-in',
  'GET dashboard': 'signed-in',
  'GET questions/:question': 'view',
  'POST questions/:question/answer': 'answer',
  // The voice dictation WebSocket (voice.ts), checked when it upgrades.
  'GET voice': 'signed-in',

  // Workflows, schedules, agents and skills (http/routes/catalog.ts): shared by every project, so changed by system administrators.
  // A workflow may belong to one project: only who sees that project reads it.
  'GET workflows': 'signed-in',
  'POST workflows': 'system',
  'GET workflows/:workflow': workflow('view'),
  'PATCH workflows/:workflow': 'system',
  'DELETE workflows/:workflow': 'system',
  'POST schedules/preview': 'signed-in',
  'POST schedules/:schedule/run': 'run',
  'GET schedules': 'signed-in',
  'POST schedules': bodyProject('run'),
  'GET schedules/:schedule': 'view',
  'PATCH schedules/:schedule': 'run',
  'DELETE schedules/:schedule': 'run',
  'GET agents': 'signed-in',
  'POST agents': 'system',
  'GET agents/:agent': 'signed-in',
  'PATCH agents/:agent': 'system',
  'DELETE agents/:agent': 'system',
  // Skill discovery walks the skill folders of the server and of every project.
  'GET skill-discovery': 'system',
  'POST skill-discovery/share': 'system',
  'POST skill-discovery/remove': 'system',
  'POST skill-discovery/import': 'system',
  'POST skills/import': 'system',
  'GET skills': 'signed-in',
  'POST skills': 'system',
  'GET skills/:skill': 'signed-in',
  'PATCH skills/:skill': 'system',
  'DELETE skills/:skill': 'system',

  // Plugins (http/routes/plugins.ts). Plugin server code runs with the service's rights and does not know who calls
  // it, so its routes are for system administrators; the plugin list and storage are read by the interface of everyone.
  'GET plugins': 'signed-in',
  'POST plugins': 'system',
  'GET plugins/:plugin': 'system',
  'PATCH plugins/:plugin': 'system',
  'DELETE plugins/:plugin': 'system',
  'GET plugins/:plugin/logs': 'system',
  'GET plugins/:plugin/storage': 'signed-in',
  'GET plugins/:plugin/storage/:key': 'signed-in',
  'PUT plugins/:plugin/storage/:key': 'system',
  'DELETE plugins/:plugin/storage/:key': 'system',
  'GET plugins/:plugin/routes/*': 'system',
  'HEAD plugins/:plugin/routes/*': 'system',
  'POST plugins/:plugin/routes/*': 'system',
  'PUT plugins/:plugin/routes/*': 'system',
  'PATCH plugins/:plugin/routes/*': 'system',
  'DELETE plugins/:plugin/routes/*': 'system',
  'GET plugin-skill': 'system',
  'POST plugin-skill': 'system',

  // Projects (http/routes/projects.ts). A project names a folder of the server, so adding, removing and ordering projects is for system administrators.
  'GET projects': 'signed-in',
  'POST projects': 'system',
  'POST projects/reorder': 'system',
  'GET projects/:project': 'view',
  'GET projects/:project/session-tasks': 'view',
  'GET projects/:project/events': 'view',
  'PATCH projects/:project': projectSettings,
  'DELETE projects/:project': 'system',
  // Workspaces group the projects of the whole service, so changing them is for system administrators like ordering projects.
  'GET workspaces': 'signed-in',
  'POST workspaces': 'system',
  'PATCH workspaces/:workspace': 'system',
  'DELETE workspaces/:workspace': 'system',
  'POST workspaces/:workspace/projects': 'system',
  // Bulk onboarding and opt-in discovery add projects from a code host, so they are system administrator actions like adding one.
  'POST onboarding': 'system',
  'GET onboarding': 'system',
  'POST onboarding/scan': 'system',
  'GET onboarding/:job': 'system',
  'POST onboarding/:job/cancel': 'system',
  'GET projects/:project/script-candidates': 'terminal',
  'GET projects/:project/script-parameters': 'terminal',
  'GET projects/:project/run-script-history/:script': 'terminal',
  'PUT projects/:project/run-script-history/:script': 'terminal',
  'GET projects/:project/terminals': 'terminal',
  'POST projects/:project/terminals': 'terminal',
  'PATCH projects/:project/terminals/:terminal': 'terminal',
  'POST projects/:project/terminals/:terminal/task': 'terminal',
  'POST projects/:project/terminals/:terminal/account': 'terminal',
  'POST projects/:project/terminals/:terminal/restart': 'terminal',
  'GET projects/:project/terminals/:terminal': 'terminal',
  'GET projects/:project/terminals/:terminal/terminal': 'terminal',
  'DELETE projects/:project/terminals/:terminal': 'terminal',
  'POST projects/:project/terminals/:terminal/input': 'terminal',
  'POST projects/:project/terminals/:terminal/images': 'terminal',
  'POST projects/:project/terminals/:terminal/clear': 'terminal',
  'POST projects/:project/terminals/:terminal/resize': 'terminal',
  'POST projects/:project/files/watch': 'view',
  'GET projects/:project/files/content': 'view',
  // A <video> cannot send the Authorization header: files/content hands who may view the file a signed address of it (http/media-links.ts).
  'GET projects/:project/files/media': 'public',
  'PUT projects/:project/files/content': 'terminal',
  'GET projects/:project/files': 'view',
  'GET projects/:project/files/search': 'view',
  'POST projects/:project/files/open': 'terminal',
  'POST projects/:project/files/create': 'terminal',
  'GET projects/:project/branches': 'view',
  'GET projects/:project/git': 'view',
  'GET projects/:project/git/changes': 'view',
  'POST projects/:project/git/changes': 'merge',
  'POST projects/:project/git/merge': 'merge',
  'POST projects/:project/git/delete': 'merge',
  'POST projects/:project/git/folders/open': 'merge',
  'POST projects/:project/git/folders/delete': 'merge',
  'POST projects/:project/git/:command': 'merge',
  'POST projects/:project/sessions/import': 'run',
  'POST projects/:project/sessions/:session/import': 'run',
  'GET projects/:project/sessions/:session/agents': 'view',
  'GET projects/:project/sessions/:session/agents/:agent/transcript': 'view',
  'GET projects/:project/sessions': 'view',
  'GET projects/:project/sessions/:session': 'view',
  'POST projects/:project/sessions/:session/resume': 'run',
  'POST projects/:project/sessions/:session/compact': 'run',
  'POST projects/:project/sync': 'run',
  'POST projects/:project/work-items/download': 'run',
  'POST projects/:project/plan': 'run',
  'POST projects/:project/draft': 'run',
  'POST projects/:project/draft/cancel': 'run',
  'POST projects/:project/organize': 'run',
  'POST projects/:project/organize/cancel': 'run',
  'PUT projects/:project/labels': 'manage',
  'POST projects/:project/labels/import': 'manage',
  'POST projects/:project/labels/export': 'manage',
  'POST projects/:project/milestones': 'run',
  'PUT projects/:project/milestones/current': 'run',
  'POST projects/:project/milestones/assign': 'run',
  'PATCH projects/:project/milestones/:milestone': 'run',
  'DELETE projects/:project/milestones/:milestone': 'run',
  'POST projects/:project/connect': takeOver('manage'),
  'POST projects/:project/claim': takeOver('run'),

  // Tasks and runs (http/routes/tasks.ts).
  'POST tasks/archive': bodyTasks('run'),
  'POST tasks/reorder': bodyProject('run'),
  'GET tasks/search': queryProject('view'),
  'GET tasks': 'signed-in',
  'GET runs': 'signed-in',
  'POST tasks': bodyProject('run'),
  'GET tasks/:task': 'view',
  'PATCH tasks/:task': taskChange,
  'DELETE tasks/:task': 'run',
  'GET tasks/:task/history': 'view',
  'GET tasks/:task/history/agents': 'view',
  'GET tasks/:task/history/agents/:agent/transcript': 'view',
  'POST tasks/:task/fork': 'run',
  'POST tasks/:task/run': 'run',
  'POST tasks/:task/restart': 'run',
  'POST tasks/:task/transfer-session': 'run',
  'POST tasks/:task/handoff': 'run',
  'POST tasks/:task/handoff/dismiss': 'run',
  'POST tasks/:task/resume-session': 'run',
  'GET tasks/:task/changes': 'view',
  'POST tasks/:task/changes': 'merge',
  'GET tasks/:task/messages': 'view',
  'GET tasks/:task/events': 'view',
  'POST tasks/:task/messages': 'run',
  'POST runs/:run/images': 'run',
  'GET runs/:run/agents': 'view',
  'GET runs/:run/agents/:agent/transcript': 'view',
  'GET runs/:run/context': 'view',
  'POST runs/:run/context': 'terminal',
  'GET runs/:run': 'view',
  'GET runs/:run/prompt': 'view',
  'GET runs/:run/events': 'view',
  'GET runs/:run/worker': 'view',
  // Workspace transfer: a remote worker downloads its run's input and source and uploads its result, with its run token.
  'GET runs/:run/workspace/input': 'view',
  'GET runs/:run/workspace/source': 'view',
  'POST runs/:run/workspace/result': 'run',
  'GET runs/:run/terminal': 'view',
  'POST runs/:run/input': 'run',
  'POST runs/:run/terminal/input': 'run',
  'POST runs/:run/clear': 'run',
  'POST runs/:run/terminal/clear': 'run',
  'POST runs/:run/resize': 'run',
  'POST runs/:run/terminal/resize': 'run',
  'POST runs/:run/questions': 'run',
  'POST runs/:run/complete': 'run',
  'POST runs/:run/reply': 'answer',
  'POST runs/:run/session': 'run',
  'POST runs/:run/pause': 'run',
  'POST runs/:run/resume': 'run',
  'POST runs/:run/stop': 'run',
  'POST runs/:run/interrupt': 'run',
  'POST runs/:run/deliver-now': 'run',
  'POST runs/:run/command': 'run',
  'POST runs/:run/session-terminal': 'terminal',

  // Users and teams (http/routes/directory.ts): auth/directory.ts allows system administrators and team admins.
  'GET users': 'directory',
  'PATCH users/:user': 'directory',
  'DELETE users/:user': 'directory',
  'PUT users/:user/accounts/:host': 'directory',
  'DELETE users/:user/accounts/:host': 'directory',
  'GET teams': 'directory',
  'POST teams': 'directory',
  'GET teams/:team': 'directory',
  'PATCH teams/:team': 'directory',
  'DELETE teams/:team': 'directory',
  'PUT teams/:team/members/:user': 'directory',
  'DELETE teams/:team/members/:user': 'directory',
  'PUT teams/:team/projects/:project': 'directory',
  // A team's provider credentials and usage (auth/provider-credentials.ts): the team's admins; whether the team may use
  // the installation's credentials, system administrators.
  'GET teams/:team/credentials': 'directory',
  'PATCH teams/:team/credentials': 'directory',
  'PUT teams/:team/credentials/:variable': 'directory',
  'DELETE teams/:team/credentials/:variable': 'directory',
  'GET teams/:team/usage': 'directory',

  // API tokens (http/routes/tokens.ts): auth/api-tokens.ts lets each person manage their own personal tokens and
  // administrators the tokens of what they administer; a token reads the list and may revoke, but never creates one.
  'GET tokens': 'signed-in',
  'POST tokens': 'signed-in',
  'DELETE tokens/:token': 'signed-in',

  // The audit log (http/routes/audit.ts): service-wide, for system administrators.
  'GET audit': 'system',
  'GET audit/export': 'system',
};

/** The routes without a permission declaration: they are refused for everyone, and the route inventory test lists them. */
export const missingPermissions = (routes: readonly Pick<Route, 'method' | 'path'>[]): string[] => routes.map(routeKey).filter((key) => !Object.hasOwn(ROUTE_PERMISSIONS, key));

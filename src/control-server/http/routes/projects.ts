import { resolve } from 'node:path';
import { ControlError } from '../../types.js';
import { jsonObject } from '../../validation.js';
import { findScriptCandidates, powerShellScriptParameters } from '../../run-scripts.js';
import { sendFilePart } from '../request.js';
import { mediaLink, verifyMediaLink } from '../media-links.js';
import { EDITABLE_FILE_BYTES, createProjectFile, listProjectFiles, openProjectPath, projectFile, readProjectFile, searchProjectFiles, writeProjectFile } from '../../project-files.js';
import { MAX_ATTACHMENT_BODY, PROJECT_ATTACHMENTS } from '../../attachments.js';
import { route, type Route, type RouteContext } from './context.js';

/** Project API: projects and their terminals, files, Git panel, provider sessions, labels, milestones and planning. */
const project = (c: RouteContext): string => c.args.project!;
/** Moves each onboarded project to `team` (id or name) as the requester: the directory checks the team now and who may move projects for each one. */
function teamAssignment(c: RouteContext, team: unknown): { assignTeam(projectId: string): Promise<unknown>; teamId: string } {
  const directory = c.app.directory;
  if (!directory) throw new ControlError('Teams exist only with sign-in: set AIWS_AUTH_OIDC_ISSUER or AIWS_AUTH_CODE_HOST.', 404);
  if (typeof team !== 'string' || team.length > 200) throw new ControlError('team must be a team id or name.');
  const { id } = directory.findTeam(team), principal = c.principal;
  return { assignTeam: (projectId) => directory.setProjectTeam(principal, id, projectId), teamId: id };
}

/** A project terminal route: the project must exist; `terminal` is `:terminal` of the path. */
function terminalRoute(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, handle: (c: RouteContext, projectId: string, terminal: string) => Promise<unknown> | unknown): Route {
  return route(method, `projects/:project/terminals${path}`, (c) => { c.service.project(project(c)); return handle(c, project(c), c.args.terminal!); });
}
const terminalRoutes: Route[] = [
  terminalRoute('GET', '', async (c, projectId) => {
    const provider = c.query.get('history');
    if (provider === null) return c.send(200, c.service.projectTerminals.list(projectId));
    const { items, nextCursor } = await c.service.terminalHistory(projectId, provider, c.query.get('cursor'));
    return c.send(200, { nextCursor, items: items.map(({ id, title, updatedAt, sessionId }) => ({ id, title, updatedAt, sessionId })) });
  }),
  terminalRoute('POST', '', async (c, projectId) => c.send(201, await c.service.createTerminal(projectId, await c.body()))),
  terminalRoute('PATCH', '/:terminal', async (c, projectId, terminal) => c.send(200, c.service.projectTerminals.rename(projectId, terminal, await c.body()))),
  terminalRoute('POST', '/:terminal/task', async (c, projectId, terminal) => { await c.body(); return c.send(201, await c.service.convertTerminalToTask(projectId, terminal)); }),
  terminalRoute('POST', '/:terminal/account', async (c, projectId, terminal) => c.send(200, await c.service.projectTerminals.switchAccount(projectId, terminal, await c.body()))),
  terminalRoute('POST', '/:terminal/restart', async (c, projectId, terminal) => { await c.body(); return c.send(200, await c.service.projectTerminals.restart(projectId, terminal)); }),
  terminalRoute('GET', '/:terminal', (c, projectId, terminal) => { const shells = c.service.projectTerminals; return c.send(200, shells.list(projectId).find((run) => run.id === terminal) ?? shells.get(projectId, terminal).run); }),
  terminalRoute('GET', '/:terminal/terminal', (c, projectId, terminal) => c.send(200, c.service.projectTerminals.terminal(projectId, terminal))),
  terminalRoute('DELETE', '/:terminal', async (c, projectId, terminal) => { await c.service.projectTerminals.remove(projectId, terminal); return c.ok(); }),
  terminalRoute('POST', '/:terminal/input', async (c, projectId, terminal) => { c.service.projectTerminals.input(projectId, terminal, await c.body()); return c.ok(); }),
  terminalRoute('POST', '/:terminal/images', async (c, projectId, terminal) => {
    const { service } = c, shells = service.projectTerminals, repository = service.project(projectId).repositoryPath;
    if (shells.get(projectId, terminal).run.status !== 'running') throw new ControlError('Terminal has exited.', 409);
    // Project shells share the repository, so pasted images go to its ignored `.aiws` work folder.
    const image = await service.attachments.upload(await c.body(MAX_ATTACHMENT_BODY), repository);
    return c.send(201, { ...image, path: resolve(repository, PROJECT_ATTACHMENTS, image.id) });
  }),
  terminalRoute('POST', '/:terminal/clear', (c, projectId, terminal) => { c.service.projectTerminals.clear(projectId, terminal); return c.ok(); }),
  terminalRoute('POST', '/:terminal/resize', async (c, projectId, terminal) => { c.service.projectTerminals.resize(projectId, terminal, await c.body()); return c.ok(); }),
];

/** The folder file requests work in: the project folder, or with `?task=` that task's worktree. The client names ids, never a root path. */
function filesRoot(c: RouteContext): string {
  const folder = c.service.project(project(c)), taskId = c.query.get('task');
  if (!taskId) return folder.repositoryPath;
  const task = c.service.task(taskId);
  if (task.projectId !== folder.id || !task.worktree?.path || task.worktree.cleanedAt) throw new ControlError('This task has no worktree.', 404);
  return task.worktree.path;
}
/** A reply that takes longer is cut; the player asks for the rest again. */
const MEDIA_TIMEOUT_MS = 10 * 60_000;
const fileRoutes: Route[] = [
  // An open files panel renews this lease; changes arrive as `files` events on the event stream.
  route('POST', 'projects/:project/files/watch', async (c) => { const root = filesRoot(c); return c.send(200, await c.service.fileWatches.lease(project(c), root)); }),
  route('GET', 'projects/:project/files/content', async (c) => {
    const root = filesRoot(c), file = await readProjectFile(root, c.query.get('path') ?? '');
    return c.send(200, file.player ? { ...file, url: mediaLink({ project: project(c), task: c.query.get('task') ?? '', path: file.path }) } : file);
  }),
  /** The bytes of a video or sound for its player, at the signed address `files/content` answers with. */
  route('GET', 'projects/:project/files/media', async (c) => {
    verifyMediaLink(project(c), c.query);
    const root = filesRoot(c), path = c.query.get('path') ?? '', { size, player } = await readProjectFile(root, path);
    if (!player) throw new ControlError('This file is not a video or sound.', 415);
    return sendFilePart(c.request, c.response, (await projectFile(root, path)).real, size, { 'Content-Type': player }, MEDIA_TIMEOUT_MS);
  }),
  // JSON escaping makes the body larger than the file it carries.
  route('PUT', 'projects/:project/files/content', async (c) => { const root = filesRoot(c); return c.send(200, await writeProjectFile(root, await c.body(EDITABLE_FILE_BYTES * 3))); }),
  route('GET', 'projects/:project/files', async (c) => { const root = filesRoot(c); return c.send(200, await listProjectFiles(root, c.query.get('path') ?? '')); }),
  route('GET', 'projects/:project/files/search', async (c) => { const root = filesRoot(c); return c.send(200, await searchProjectFiles(root, c.query.get('q') ?? '', c.query.get('limit') ?? undefined)); }),
  route('POST', 'projects/:project/files/open', async (c) => { const root = filesRoot(c); return c.send(200, await openProjectPath(root, await c.body())); }),
  route('POST', 'projects/:project/files/create', async (c) => { const root = filesRoot(c); return c.send(201, await createProjectFile(root, await c.body())); }),
];

const worktree = (c: RouteContext): string | undefined => c.query.get('worktree') ?? undefined;
const gitRoutes: Route[] = [
  route('GET', 'projects/:project/git', async (c) => c.send(200, await c.service.gitOverview(project(c)))),
  route('GET', 'projects/:project/git/changes', async (c) => c.send(200, c.query.has('file') ? await c.service.changeFile({ projectId: project(c), worktree: worktree(c) }, c.query.get('file')) : await c.service.gitChanges(project(c), worktree(c)))),
  route('POST', 'projects/:project/git/changes', async (c) => { const input = await c.body() as { file?: unknown; action?: unknown }; return c.send(200, await c.service.changeFile({ projectId: project(c), worktree: worktree(c) }, input?.file, input?.action)); }),
  route('POST', 'projects/:project/git/merge', async (c) => c.send(200, await c.service.mergeRepositoryBranch(project(c), await c.body()))),
  route('POST', 'projects/:project/git/delete', async (c) => c.send(200, await c.service.deleteGitTarget(project(c), await c.body()))),
  route('POST', 'projects/:project/git/folders/open', async (c) => c.send(200, await c.service.openGitFolder(project(c), await c.body()))),
  route('POST', 'projects/:project/git/folders/delete', async (c) => c.send(200, await c.service.deleteGitFolders(project(c), await c.body()))),
  route('POST', 'projects/:project/git/:command', async (c) => c.send(200, await c.service.gitCommand(project(c), c.args.command!, await c.body()))),
];

const sessionRoutes: Route[] = [
  route('POST', 'projects/:project/sessions/import', async (c) => { c.service.project(project(c)); await c.body(); return c.send(200, await c.service.importSessions(project(c))); }),
  route('POST', 'projects/:project/sessions/:session/import', async (c) => { c.service.project(project(c)); await c.body(); return c.send(200, await c.service.importSession(project(c), c.args.session!)); }),
  route('GET', 'projects/:project/sessions/:session/agents', async (c) => c.send(200, await c.service.agentGraph.tree(c.service.project(project(c)), { sourceId: c.args.session! }))),
  route('GET', 'projects/:project/sessions/:session/agents/:agent/transcript', async (c) => c.send(200, await c.service.agentGraph.transcript(c.service.project(project(c)), { sourceId: c.args.session! }, c.args.agent!, c.params()))),
  route('GET', 'projects/:project/sessions', async (c) => {
    const { service } = c, folder = service.project(project(c));
    const page = await service.history.list(folder, c.params(), { subagents: (pointer) => service.agentGraph.subagentCount(pointer) });
    const links = await service.historyImporter.reconcile(folder, page.items);
    if (c.query.get('links') !== '1' || !links.size) return c.send(200, page);
    return c.send(200, { ...page, items: page.items.map((item) => links.has(item.id) ? { ...item, linkedTask: links.get(item.id) } : item) });
  }),
  route('GET', 'projects/:project/sessions/:session', async (c) => c.send(200, await c.service.history.detail(c.service.project(project(c)), c.args.session!, c.params()))),
  route('POST', 'projects/:project/sessions/:session/resume', async (c) => { c.service.project(project(c)); return c.send(201, await c.service.resumeSession(project(c), c.args.session!, await c.body())); }),
  route('POST', 'projects/:project/sessions/:session/compact', async (c) => { c.service.project(project(c)); return c.send(201, await c.service.compactSession(project(c), c.args.session!, await c.body())); }),
];

/** Workspaces group projects in the sidebar (service/workspaces.ts); `:workspace` is an id or a name. */
const workspace = (c: RouteContext): string => c.args.workspace!;
const workspaceRoutes: Route[] = [
  // Each workspace with the IDs of its projects the caller sees.
  route('GET', 'workspaces', (c) => {
    const { workspaces } = c.service, projects = c.service.publicState(false).projects.filter((item) => c.access.sees(item.id));
    return c.send(200, workspaces.list().map((workspace) => ({ ...workspace, projectIds: projects.filter((item) => workspaces.holds(workspace, item)).map((item) => item.id) })));
  }),
  route('POST', 'workspaces', async (c) => c.send(201, c.service.workspaces.create(await c.body()))),
  route('PATCH', 'workspaces/:workspace', async (c) => c.send(200, c.service.workspaces.rename(workspace(c), await c.body()))),
  route('DELETE', 'workspaces/:workspace', (c) => c.send(200, c.service.workspaces.delete(workspace(c)))),
  route('POST', 'workspaces/:workspace/projects', async (c) => c.send(200, c.service.workspaces.moveProjects(workspace(c), await c.body()))),
];

export const projectRoutes: readonly Route[] = [
  // `?workspace=` (an id or a name) lists only the projects of that workspace.
  route('GET', 'projects', (c) => {
    const ref = c.query.get('workspace'), workspace = ref ? c.service.workspaces.find(ref) : undefined;
    return c.send(200, c.service.publicState(false).projects.filter((item) => c.access.sees(item.id) && (!workspace || c.service.workspaces.holds(workspace, item))));
  }),
  // `clone` instead of `repositoryPath` clones a repository URL into the projects root first.
  route('POST', 'projects', async (c) => { const input = await c.body(); return c.send(201, input && typeof input === 'object' && 'clone' in input ? await c.service.cloneProject(input) : c.service.createProject(input)); }),
  route('POST', 'projects/reorder', async (c) => c.send(200, c.service.reorderProjects(await c.body()))),
  // Bulk onboarding (service/onboarding.ts): many repositories of a code host become projects; `team` moves each to a team.
  route('POST', 'onboarding', async (c) => {
    const { team, ...input } = jsonObject(await c.body());
    return c.send(202, await c.service.onboarding.start(input, team === undefined || team === null || team === '' ? {} : teamAssignment(c, team)));
  }),
  route('GET', 'onboarding', (c) => c.send(200, c.service.onboarding.overview())),
  route('POST', 'onboarding/scan', async (c) => { await c.body(); return c.send(200, await c.service.onboarding.scan()); }),
  route('GET', 'onboarding/:job', (c) => c.send(200, c.service.onboarding.job(c.args.job!))),
  route('POST', 'onboarding/:job/cancel', async (c) => { await c.body(); return c.send(200, c.service.onboarding.cancel(c.args.job!)); }),
  route('GET', 'projects/:project', (c) => c.send(200, c.service.project(project(c)))),
  /** The provider sessions the project's tasks hold, with their task: the interface links history sessions to tasks. */
  route('GET', 'projects/:project/session-tasks', (c) => c.send(200, { items: c.service.projectSessionTasks(project(c)) })),
  route('PATCH', 'projects/:project', async (c) => c.send(200, c.service.updateProject(project(c), await c.body()))),
  route('DELETE', 'projects/:project', (c) => { c.service.deleteProject(project(c)); return c.ok(); }),
  route('GET', 'projects/:project/script-candidates', async (c) => c.send(200, await findScriptCandidates(c.service.project(project(c)).repositoryPath))),
  route('GET', 'projects/:project/script-parameters', async (c) => c.send(200, { parameters: await powerShellScriptParameters(c.service.project(project(c)).repositoryPath, c.query.get('path') ?? '') })),
  route('GET', 'projects/:project/run-script-history/:script', (c) => { c.service.project(project(c)); return c.send(200, { history: c.service.runScriptMemory.history(project(c), c.args.script!) }); }),
  route('PUT', 'projects/:project/run-script-history/:script', async (c) => { c.service.project(project(c)); return c.send(200, { history: c.service.runScriptMemory.save(project(c), c.args.script!, (await c.body() as { history?: unknown }).history) }); }),
  ...workspaceRoutes,
  ...terminalRoutes,
  ...fileRoutes,
  route('GET', 'projects/:project/branches', async (c) => c.send(200, await c.service.branches(project(c)))),
  ...gitRoutes,
  ...sessionRoutes,
  route('POST', 'projects/:project/sync', async (c) => c.send(200, await c.service.sync(project(c)))),
  route('POST', 'projects/:project/work-items/download', async (c) => { await c.body(); return c.send(200, await c.service.downloadWorkItems(project(c))); }),
  route('POST', 'projects/:project/plan', async (c) => c.send(200, await c.service.plan(project(c), await c.body()))),
  route('POST', 'projects/:project/draft', async (c) => c.send(200, await c.service.draft(project(c), await c.body()))),
  route('POST', 'projects/:project/draft/cancel', async (c) => c.send(200, c.service.cancelDraft(project(c), await c.body()))),
  route('POST', 'projects/:project/organize', async (c) => c.send(202, c.service.organize(project(c), await c.body()))),
  route('POST', 'projects/:project/organize/cancel', async (c) => c.send(200, c.service.cancelOrganize(project(c), await c.body()))),
  route('PUT', 'projects/:project/labels', async (c) => c.send(200, c.service.setProjectLabels(project(c), await c.body()))),
  route('POST', 'projects/:project/labels/import', async (c) => c.send(200, await c.service.importLabels(project(c), await c.body()))),
  route('POST', 'projects/:project/labels/export', async (c) => { await c.body(); return c.send(200, await c.service.exportLabels(project(c))); }),
  route('POST', 'projects/:project/milestones', async (c) => c.send(201, c.service.createMilestone(project(c), await c.body()))),
  route('PUT', 'projects/:project/milestones/current', async (c) => c.send(200, c.service.setCurrentMilestone(project(c), await c.body()))),
  route('POST', 'projects/:project/milestones/assign', async (c) => c.send(200, c.service.assignMilestone(project(c), await c.body()))),
  route('PATCH', 'projects/:project/milestones/:milestone', async (c) => c.send(200, c.service.updateMilestone(project(c), c.args.milestone!, await c.body()))),
  route('DELETE', 'projects/:project/milestones/:milestone', (c) => c.send(200, c.service.deleteMilestone(project(c), c.args.milestone!))),
  route('POST', 'projects/:project/connect', async (c) => c.send(200, await c.service.connectProject(project(c), await c.body()))),
  route('POST', 'projects/:project/claim', async (c) => c.send(200, await c.service.claimRepository(project(c), await c.body()))),
];

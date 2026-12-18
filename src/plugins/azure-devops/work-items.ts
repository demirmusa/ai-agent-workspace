import { taskTitle } from '../../shared/core/task-title.js';
import type { CodeHostAccount, RemoteWorkItem, WorkItemDownload, WorkItemSyncOptions, WorkItemSyncResult } from '../../control-server/code-hosts.js';
import { labelKey, sameLabels, validateLabel } from '../../control-server/labels.js';
import { newId } from '../../control-server/service/common.js';
import { ControlError, type DefaultProvider, type Project, type ProjectLabel, type Task, type TaskStatus, type WorkItemLink } from '../../control-server/types.js';
import { azureConnection, isName, repositoryOf, sameName, segment, type AzureConnection, type AzureRepository } from './api.js';
import { accountOf, closedCategory, linkedTasks, stateFor, statusFor, tagsOf, taskLink, wiqlText, type AzureBoards, type AzureWorkItem, type WorkItemState } from './boards.js';
import { sameText, toHtml, toText } from './html.js';

/**
 * Two-way sync of a project's tasks with its Azure Boards work items (the connection's type under its area path), work
 * item download, lookup and deletion, and the tag catalog. Azure DevOps stays authoritative for remote edits; locally
 * modified fields win simultaneous conflicts, as in the GitHub plugin.
 */

/** Work items of a board read per sync; a larger open backlog is cut (oldest ids first). */
const MAX_BOARD_ITEMS = 5_000;
/** Work items a download imports at most. */
const MAX_DOWNLOAD = 2_000;
/** A lost create is looked for among work items created this recently. */
const RECONCILE_DAYS = 7;

interface Remote {
  id: number; title: string; description: string; state: string; tags: string[]; url: string; createdAt: string | undefined;
  author: CodeHostAccount | undefined; markers: string[]; teamProject: string; onBoard: boolean;
}
type JsonPatch = Array<{ op: 'add' | 'replace' | 'test' | 'remove'; path: string; value?: unknown }>;

/** The connection's repository and board, checked. */
export function boardOf(project: Pick<Project, 'connection'>): { connection: AzureConnection; repository: AzureRepository } {
  const connection = azureConnection(project);
  if (!connection) throw new ControlError('Project is not connected to Azure DevOps.');
  const repository = repositoryOf(connection.repository);
  if (typeof connection.areaPath !== 'string' || !connection.areaPath.trim() || connection.areaPath.length > 4_000 || !isName(connection.workItemType)) throw new ControlError('The Azure DevOps connection needs an area path and a work item type.');
  return { connection, repository };
}
/** The work item's page in Azure DevOps. */
export const workItemUrl = (boards: AzureBoards, repository: AzureRepository, id: number): string => boards.api.webUrl(repository.organization, `${segment(repository.project)}/_workitems/edit/${id}`);
/** The tags a task may carry to Azure DevOps (a tag cannot contain the separator `;`). */
const writableTags = (tags: string[]): string[] => tags.filter((tag) => !tag.includes(';'));

function remoteOf(boards: AzureBoards, repository: AzureRepository, item: AzureWorkItem, onBoard: boolean): Remote {
  const fields = item.fields;
  return { id: item.id, title: String(fields['System.Title'] ?? ''), description: toText(fields['System.Description']), state: String(fields['System.State'] ?? ''), tags: tagsOf(fields['System.Tags']),
    url: workItemUrl(boards, repository, item.id), createdAt: typeof fields['System.CreatedDate'] === 'string' ? fields['System.CreatedDate'] : undefined,
    author: accountOf(fields['System.CreatedBy']), markers: linkedTasks(item), teamProject: String(fields['System.TeamProject'] ?? ''), onBoard };
}
/** The WIQL of a board: the type under the area path, without closed states unless `closed`. */
function boardQuery(connection: AzureConnection, states: WorkItemState[], closed = false): string {
  const done = states.filter((state) => closedCategory(state.category)).map((state) => wiqlText(state.name));
  return `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.WorkItemType] = ${wiqlText(connection.workItemType)} AND [System.AreaPath] UNDER ${wiqlText(connection.areaPath)}${!closed && done.length ? ` AND [System.State] NOT IN (${done.join(', ')})` : ''} ORDER BY [System.Id]`;
}
async function patch(boards: AzureBoards, repository: AzureRepository, id: number, operations: JsonPatch): Promise<AzureWorkItem> {
  return boards.api.api<AzureWorkItem>(repository.organization, `_apis/wit/workitems/${id}`, 'PATCH', operations, { contentType: 'application/json-patch+json' });
}
const markerOperation = (taskId: string): JsonPatch[number] => ({ op: 'add', path: '/relations/-', value: { rel: 'Hyperlink', url: taskLink(taskId), attributes: { comment: 'AIWS task' } } });

export async function syncWorkItems(boards: AzureBoards, project: Project, tasks: Task[], options: WorkItemSyncOptions): Promise<WorkItemSyncResult> {
  if (!azureConnection(project)) return { tasks, labels: [] };
  const { connection, repository } = boardOf(project), { organization } = repository;
  boards.api.seen(organization);
  const states = await boards.typeStates(organization, repository.project, connection.workItemType);
  const target = (status: TaskStatus): WorkItemState => {
    const state = stateFor(status, states, connection.statuses);
    if (!state) throw new ControlError(`The Azure DevOps work item type ${connection.workItemType} has no state for the task status ${status}${connection.statuses?.[status] ? ` ('${connection.statuses[status]}')` : ''}. Add the state or change the connection's statuses.`, 502);
    return state;
  };
  const projectTasks = tasks.filter((task) => task.projectId === project.id);
  const boardIds = (await boards.query(organization, repository.project, boardQuery(connection, states), MAX_BOARD_ITEMS));
  const linkedIds = projectTasks.flatMap((task) => !task.externalDependency && task.workItem?.number ? [task.workItem.number] : []);
  const onBoard = new Set(boardIds);
  const remotes = (await boards.items(organization, [...new Set([...boardIds, ...linkedIds])]))
    .map((item) => remoteOf(boards, repository, item, onBoard.has(item.id)))
    .filter((remote) => sameName(remote.teamProject, repository.project));
  const trust = new Map<number, Promise<boolean>>();
  const trusted = (remote: Remote): Promise<boolean> => { let value = trust.get(remote.id); if (!value) trust.set(remote.id, value = boards.trusted(organization, repository.project, connection, remote.author)); return value; };
  const seenLabels = new Map<string, ProjectLabel>();
  const learn = (tags: string[]): string[] => { for (const tag of tags) { if (!seenLabels.has(labelKey(tag))) { try { seenLabels.set(labelKey(tag), validateLabel({ name: tag })); } catch { /* Tags that cannot be labels stay plain tags. */ } } } return tags; };
  const now = new Date().toISOString(), result: Task[] = [];
  let recent: Remote[] | undefined;

  for (const task of projectTasks) {
    if (task.externalDependency) {
      if (!task.workItem?.number) throw new ControlError('External blockers must reference an existing Azure DevOps work item.');
      const item = await lookupWorkItem(boards, project, task.workItem.number);
      result.push({ ...task, title: item.title, description: item.body, status: item.state === 'closed' ? 'done' : 'backlog', updatedAt: now, workItem: { number: item.number, url: item.url, updatedAt: now, lastSyncedAt: now } });
      continue;
    }
    const linked = task.workItem?.number;
    let remote: Remote | undefined;
    if (linked) remote = remotes.find((item) => item.id === linked);
    else for (const item of remotes) if (item.markers.includes(task.id) && await trusted(item)) { remote = item; break; }
    let newlyLinked = false;
    if (!remote) {
      if (linked) throw new ControlError(`Azure DevOps work item #${linked} of task ${task.title} no longer exists or AIWS cannot read it.`, 502);
      // A marker reconciles a create whose answer was lost, so a retry does not open a second work item.
      recent ??= await recentlyCreated(boards, repository, connection);
      for (const item of recent) if (item.markers.includes(task.id) && sameName(item.title, taskTitle(task)) && await trusted(item)) { remote = item; break; }
      if (!remote) {
        const created = await boards.api.api<AzureWorkItem>(organization, `${segment(repository.project)}/_apis/wit/workitems/$${segment(connection.workItemType)}`, 'POST', [
          { op: 'add', path: '/fields/System.Title', value: taskTitle(task).slice(0, 255) },
          { op: 'add', path: '/fields/System.Description', value: toHtml(task.description) },
          { op: 'add', path: '/fields/System.AreaPath', value: connection.areaPath },
          ...(writableTags(task.tags ?? []).length ? [{ op: 'add' as const, path: '/fields/System.Tags', value: writableTags(task.tags ?? []).join('; ') }] : []),
          markerOperation(task.id),
        ], { contentType: 'application/json-patch+json' });
        if (!Number.isSafeInteger(created?.id)) throw new ControlError('Azure DevOps did not return the created work item.', 502);
        remote = remoteOf(boards, repository, created, true);
        trust.set(remote.id, Promise.resolve(true));
      }
      newlyLinked = true;
    }
    const remoteTrusted = await trusted(remote);
    const baseline = task.workItem?.baseline;
    // The text of a work item created by someone outside the trusted groups never enters a task.
    const localTitle = !remoteTrusted || !baseline || task.title !== baseline.title;
    const localBody = !remoteTrusted || !baseline || task.description !== baseline.description;
    const localStatus = !baseline || task.status !== baseline.status;
    const tags = task.tags ?? [];
    const localLabels = baseline?.labels ? !sameLabels(tags, baseline.labels) : tags.length > 0;
    const title = localTitle ? taskTitle(task).slice(0, 255) : remote.title;
    const description = localBody ? task.description : remote.description;
    const status = localStatus ? task.status : statusFor(remote.state, states, connection.statuses, task.status);
    const labels = learn(localLabels ? tags : remote.tags);
    const operations: JsonPatch = [];
    if (title !== remote.title) operations.push({ op: 'add', path: '/fields/System.Title', value: title });
    if (!sameText(description, remote.description)) operations.push({ op: 'add', path: '/fields/System.Description', value: toHtml(description) });
    if (!sameLabels(writableTags(labels), remote.tags)) operations.push({ op: 'add', path: '/fields/System.Tags', value: writableTags(labels).join('; ') });
    if (localStatus || newlyLinked) { const state = target(status); if (state.name !== remote.state) operations.push({ op: 'add', path: '/fields/System.State', value: state.name }); }
    if (!remote.markers.includes(task.id)) operations.push(markerOperation(task.id));
    if (operations.length) await patch(boards, repository, remote.id, operations);
    result.push({ ...task, title, description, status, tags: labels, updatedAt: now,
      workItem: { number: remote.id, url: remote.url, remoteId: String(remote.id), updatedAt: now, lastSyncedAt: now, baseline: { title, description, status, labels } } });
  }

  const untrusted: number[] = [], opened: number[] = [], openedBy: Record<number, CodeHostAccount> = {};
  for (const remote of remotes) {
    if (!remote.onBoard || result.some((task) => task.workItem?.number === remote.id) || options.ignored?.includes(remote.id)) continue;
    // Work items opened by people outside the trusted groups (stakeholders, readers) never become tasks.
    if (!await trusted(remote)) { untrusted.push(remote.id); continue; }
    // Work items opened since the connection may start; older ones never do.
    if (options.connectedAt && remote.createdAt && Date.parse(remote.createdAt) >= Date.parse(options.connectedAt)) { opened.push(remote.id); if (remote.author) openedBy[remote.id] = remote.author; }
    const id = newId('task'), status = statusFor(remote.state, states, connection.statuses);
    await patch(boards, repository, remote.id, [markerOperation(id)]);
    learn(remote.tags);
    result.push({ id, projectId: project.id, title: remote.title, description: remote.description, status, provider: options.defaultProvider, priority: 0, tags: remote.tags, dependsOn: [], autoStart: false, currentRunId: null, createdAt: now, updatedAt: now,
      workItem: { number: remote.id, url: remote.url, remoteId: String(remote.id), updatedAt: now, lastSyncedAt: now, baseline: { title: remote.title, description: remote.description, status, labels: remote.tags } } });
  }
  return { tasks: result, labels: [...seenLabels.values()], untrusted, opened, openedBy };
}

/** Work items of the board created in the last days, with their relations (for marker reconciliation). */
async function recentlyCreated(boards: AzureBoards, repository: AzureRepository, connection: AzureConnection): Promise<Remote[]> {
  const ids = await boards.query(repository.organization, repository.project, `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.WorkItemType] = ${wiqlText(connection.workItemType)} AND [System.CreatedDate] >= @today - ${RECONCILE_DAYS} ORDER BY [System.Id] DESC`, 200);
  return (await boards.items(repository.organization, ids)).map((item) => remoteOf(boards, repository, item, false)).filter((remote) => remote.markers.length);
}

/** Every work item of the project's board (open and closed) created by a trusted account that no task holds yet, as new tasks; writes nothing. */
export async function downloadWorkItems(boards: AzureBoards, project: Project, tasks: Task[], options: { defaultProvider: DefaultProvider }): Promise<WorkItemDownload> {
  const connected = azureConnection(project);
  const slug = connected?.repository ?? await boards.api.repositorySlug(project.repositoryPath), repository = repositoryOf(slug), { organization } = repository;
  boards.api.seen(organization);
  const connection: AzureConnection = connected ? boardOf(project).connection : { host: 'azure-devops', repository: slug, areaPath: repository.project, workItemType: await boards.requirementType(organization, repository.project) };
  const states = await boards.typeStates(organization, repository.project, connection.workItemType);
  const wiql = connected ? boardQuery(connection, states, true) : `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.WorkItemType] IN GROUP 'Microsoft.RequirementCategory' ORDER BY [System.Id]`;
  const items = await boards.items(organization, await boards.query(organization, repository.project, wiql, MAX_DOWNLOAD));
  const known = new Set(tasks.flatMap((task) => task.workItem?.number ? [task.workItem.number] : [])), taskIds = new Set(tasks.map((task) => task.id));
  const labels: ProjectLabel[] = [], imported: Task[] = []; let untrusted = 0;
  for (const item of items) {
    const remote = remoteOf(boards, repository, item, true);
    if (known.has(remote.id) || remote.markers.some((marker) => taskIds.has(marker)) || !sameName(remote.teamProject, repository.project)) continue;
    if (!await boards.trusted(organization, repository.project, connection, remote.author)) { untrusted++; continue; }
    // Each type has its own states (a requirement-category download mixes them).
    const typeStates = sameName(item.fields['System.WorkItemType'], connection.workItemType) ? states : await boards.typeStates(organization, repository.project, String(item.fields['System.WorkItemType'] ?? connection.workItemType));
    const status = statusFor(remote.state, typeStates, connected ? connection.statuses : undefined), timestamp = new Date().toISOString();
    for (const tag of remote.tags) { try { labels.push(validateLabel({ name: tag })); } catch { /* Tags that cannot be labels stay plain tags. */ } }
    imported.push({ id: newId('task'), projectId: project.id, title: remote.title, description: remote.description, status, provider: options.defaultProvider, priority: 0, tags: remote.tags, dependsOn: [], autoStart: false, currentRunId: null, createdAt: timestamp, updatedAt: timestamp,
      workItem: { number: remote.id, url: remote.url, remoteId: String(remote.id), updatedAt: timestamp, lastSyncedAt: timestamp, baseline: { title: remote.title, description: remote.description, status, labels: remote.tags } } });
    known.add(remote.id);
  }
  return { repository: slug, tasks: imported, labels, untrusted };
}

/** Reads one work item of the connection's team project without importing it (blocked-by references). */
export async function lookupWorkItem(boards: AzureBoards, project: Project, number: number): Promise<RemoteWorkItem> {
  const { repository } = boardOf(project);
  if (!Number.isSafeInteger(number) || number < 1) throw new ControlError('A work item id is a positive integer.');
  const item = await boards.api.optional<AzureWorkItem>(repository.organization, `_apis/wit/workitems/${number}`);
  if (!item?.fields || item.id !== number) throw new ControlError(`Azure DevOps has no work item #${number}.`, 404);
  if (!sameName(item.fields['System.TeamProject'], repository.project)) throw new ControlError(`Work item #${number} belongs to another Azure DevOps project.`, 409);
  const states = await boards.typeStates(repository.organization, repository.project, String(item.fields['System.WorkItemType'] ?? ''));
  const category = states.find((state) => state.name === item.fields['System.State'])?.category;
  return { number, title: String(item.fields['System.Title'] ?? ''), body: toText(item.fields['System.Description']), url: workItemUrl(boards, repository, number), state: closedCategory(category) ? 'closed' : 'open' };
}

/** Deletes the work item (Azure DevOps keeps it in the recycle bin). */
export async function deleteWorkItem(boards: AzureBoards, project: Project, link: WorkItemLink): Promise<void> {
  const { repository } = boardOf(project);
  if (!Number.isSafeInteger(link.number) || link.number < 1) throw new ControlError('A work item id is a positive integer.');
  await boards.api.api(repository.organization, `${segment(repository.project)}/_apis/wit/workitems/${link.number}`, 'DELETE');
}

/** The team project's tags as labels (Azure DevOps tags have no color or description). */
export async function projectTags(boards: AzureBoards, project: Project): Promise<ProjectLabel[]> {
  const { repository } = boardOf(project);
  const value = await boards.api.api<{ value?: any[] }>(repository.organization, `${segment(repository.project)}/_apis/wit/tags`, 'GET', undefined, { version: '7.1-preview.1' });
  const labels: ProjectLabel[] = [];
  for (const tag of value?.value ?? []) { try { labels.push(validateLabel({ name: tag?.name })); } catch { /* Tags that cannot be labels are skipped. */ } }
  return labels;
}
/**
 * Azure DevOps creates a tag when a work item first carries it and has no API to create one alone, and tags have no
 * color or description to update; so labels are not exported: the sync gives tasks' tags to their work items.
 */
export async function exportTags(): Promise<{ created: string[]; updated: string[] }> {
  throw new ControlError('Azure DevOps creates a tag when a work item first carries it; synchronizing the tasks gives their labels to their work items.', 409);
}

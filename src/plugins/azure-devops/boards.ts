import type { CodeHostAccount } from '../../control-server/code-hosts.js';
import { ControlError, type TaskStatus } from '../../control-server/types.js';
import { DEFAULT_TRUSTED_GROUPS, isName, segment, type AzureConnection, type AzureDevOpsApi } from './api.js';

/**
 * Azure Boards: work item types and their states, WIQL queries, batch reads, the AIWS task marker and who may put work in
 * front of an agent. Shared by the sync, comments, pull requests and change detection.
 */

/** State categories of Azure Boards; every process (Basic, Agile, Scrum, CMMI, inherited) assigns each state one. */
export type StateCategory = 'Proposed' | 'InProgress' | 'Resolved' | 'Completed' | 'Removed';
export interface WorkItemState { name: string; category: StateCategory }
/** The categories a task status is written as, the first one a type has wins. */
const STATUS_CATEGORIES: Record<TaskStatus, StateCategory[]> = {
  backlog: ['Proposed'], ready: ['Proposed'], failed: ['Proposed'],
  running: ['InProgress'], waiting: ['InProgress'], paused: ['InProgress'],
  review: ['Resolved', 'InProgress'], completing: ['Resolved', 'InProgress'],
  done: ['Completed'], cancelled: ['Removed', 'Completed'],
};
/** The task status a state category reads as. */
const CATEGORY_STATUS: Record<StateCategory, TaskStatus> = { Proposed: 'backlog', InProgress: 'running', Resolved: 'review', Completed: 'done', Removed: 'cancelled' };
export const closedCategory = (category: StateCategory | undefined): boolean => category === 'Completed' || category === 'Removed';

/** The state a task status is written as: the connection's own choice, else the first state of the status's category. */
export function stateFor(status: TaskStatus, states: WorkItemState[], overrides: AzureConnection['statuses'] = {}): WorkItemState | undefined {
  const named = overrides?.[status];
  if (named) return states.find((state) => state.name.toLowerCase() === named.toLowerCase());
  for (const category of STATUS_CATEGORIES[status]) { const state = states.find((entry) => entry.category === category); if (state) return state; }
  return undefined;
}
/** The task status a state reads as; a state the task's current status is written as keeps that status (ready stays ready). */
export function statusFor(stateName: string, states: WorkItemState[], overrides: AzureConnection['statuses'] = {}, previous?: TaskStatus): TaskStatus {
  if (previous && stateFor(previous, states, overrides)?.name.toLowerCase() === stateName.toLowerCase()) return previous;
  const override = Object.entries(overrides ?? {}).find(([, name]) => typeof name === 'string' && name.toLowerCase() === stateName.toLowerCase());
  if (override) return override[0] as TaskStatus;
  const state = states.find((entry) => entry.name.toLowerCase() === stateName.toLowerCase());
  return state ? CATEGORY_STATUS[state.category] : 'backlog';
}

/** WIQL string literal. */
export const wiqlText = (value: string): string => `'${value.replace(/'/g, "''")}'`;
/** WIQL date literal, to the second. */
export const wiqlDate = (time: number | string): string => wiqlText(new Date(time).toISOString().replace(/\.\d{3}Z$/, 'Z'));

/** The AIWS task marker: a Hyperlink relation on the work item. Unlike text in the description, it survives edits in the Azure DevOps editor. */
export const TASK_LINK = 'https://aiws.invalid/tasks/';
export const taskLink = (taskId: string): string => `${TASK_LINK}${encodeURIComponent(taskId)}`;
/** The task ids a work item's relations name. */
export function linkedTasks(item: AzureWorkItem): string[] {
  return (item.relations ?? []).flatMap((relation) => relation?.rel === 'Hyperlink' && typeof relation.url === 'string' && relation.url.startsWith(TASK_LINK) ? [decodeURIComponent(relation.url.slice(TASK_LINK.length))] : []);
}

export interface IdentityRef { id?: string; uniqueName?: string; displayName?: string; descriptor?: string }
export interface AzureWorkItem { id: number; rev?: number; fields: Record<string, any>; relations?: Array<{ rel?: string; url?: string; attributes?: Record<string, unknown> }>; url?: string }
/** The account behind an identity reference: its identity id, which stays when the person's name or email changes. */
export function accountOf(identity: IdentityRef | undefined | null): CodeHostAccount | undefined {
  return identity && typeof identity.id === 'string' && /^[0-9a-f-]{36}$/i.test(identity.id) ? { id: identity.id.toLowerCase(), login: identity.uniqueName || identity.displayName || identity.id } : undefined;
}
export const tagsOf = (value: unknown): string[] => typeof value === 'string' ? value.split(';').map((tag) => tag.trim()).filter(Boolean) : [];

const TYPE_CACHE_MS = 10 * 60_000, TRUST_CACHE_MS = 10 * 60_000, MAX_CACHE = 2_000;
const remember = <T>(cache: Map<string, { value: T; at: number }>, key: string, value: T): T => {
  cache.set(key, { value, at: Date.now() });
  for (const oldest of cache.keys()) { if (cache.size <= MAX_CACHE) break; cache.delete(oldest); }
  return value;
};

/** Board reads with short-lived caches of what rarely changes (type states, group memberships). */
export class AzureBoards {
  private readonly states = new Map<string, { value: WorkItemState[]; at: number }>();
  private readonly groups = new Map<string, { value: string | null; at: number }>();
  private readonly memberships = new Map<string, { value: string[]; at: number }>();
  constructor(readonly api: AzureDevOpsApi) {}

  /** The states of a work item type, with their categories. */
  async typeStates(organization: string, project: string, type: string): Promise<WorkItemState[]> {
    const key = `${organization}\n${project}\n${type}`.toLowerCase(), cached = this.states.get(key);
    if (cached && Date.now() - cached.at < TYPE_CACHE_MS) return cached.value;
    const value = await this.api.api<{ value?: any[] }>(organization, `${segment(project)}/_apis/wit/workitemtypes/${segment(type)}/states`);
    const states = (value?.value ?? []).filter((state) => typeof state?.name === 'string' && ['Proposed', 'InProgress', 'Resolved', 'Completed', 'Removed'].includes(state.category)).map((state) => ({ name: String(state.name), category: state.category as StateCategory }));
    if (!states.length) throw new ControlError(`Azure DevOps returned no states for the work item type ${type}.`, 502);
    return remember(this.states, key, states);
  }
  /** The default work item type of the project's requirement backlog (Issue, User Story, Product Backlog Item, Requirement). */
  async requirementType(organization: string, project: string): Promise<string> {
    const value = await this.api.api<any>(organization, `${segment(project)}/_apis/wit/workitemtypecategories/Microsoft.RequirementCategory`);
    const name = value?.defaultWorkItemType?.name;
    if (typeof name !== 'string' || !name) throw new ControlError('Azure DevOps returned no requirement work item type.', 502);
    return name;
  }
  /** Ids a WIQL query finds, in its order; `project` scopes it (and @project), null runs it across the organization. */
  async query(organization: string, project: string | null, wiql: string, top = 1_000): Promise<number[]> {
    const value = await this.api.api<{ workItems?: Array<{ id?: unknown }> }>(organization, `${project ? `${segment(project)}/` : ''}_apis/wit/wiql?timePrecision=true&$top=${top}`, 'POST', { query: wiql });
    return (value?.workItems ?? []).map((item) => Number(item?.id)).filter((id) => Number.isSafeInteger(id) && id > 0);
  }
  /** Work items by id, 200 per request; `fields` limits the fields, otherwise every field and the relations are read. Deleted ids are left out. */
  async items(organization: string, ids: number[], fields?: string[]): Promise<AzureWorkItem[]> {
    const result: AzureWorkItem[] = [];
    for (let index = 0; index < ids.length; index += 200) {
      const batch = ids.slice(index, index + 200);
      const value = await this.api.api<{ value?: any[] }>(organization, '_apis/wit/workitemsbatch', 'POST', { ids: batch, errorPolicy: 'Omit', ...(fields ? { fields } : { $expand: 'Relations' }) });
      for (const item of value?.value ?? []) if (item && Number.isSafeInteger(item.id) && item.fields) result.push(item as AzureWorkItem);
    }
    return result;
  }
  /**
   * Whether an account may put work in front of agents: a member (directly or through groups) of one of the connection's
   * trusted groups of the team project. Unknown accounts and lookups that fail are not trusted.
   */
  async trusted(organization: string, project: string, connection: Pick<AzureConnection, 'trustedGroups'>, account: CodeHostAccount | undefined): Promise<boolean> {
    if (!account) return false;
    const groups = connection.trustedGroups?.length ? connection.trustedGroups : [...DEFAULT_TRUSTED_GROUPS];
    const wanted = (await Promise.all(groups.map((group) => this.groupDescriptor(organization, project, group)))).filter((descriptor): descriptor is string => !!descriptor);
    if (!wanted.length) return false;
    const memberOf = await this.memberOf(organization, account.id);
    return wanted.some((descriptor) => memberOf.includes(descriptor));
  }
  private async groupDescriptor(organization: string, project: string, group: string): Promise<string | null> {
    if (!isName(project) || typeof group !== 'string' || !group.trim()) return null;
    const name = `[${project}]\\${group.trim()}`, key = `${organization}\n${name}`.toLowerCase(), cached = this.groups.get(key);
    if (cached && Date.now() - cached.at < TRUST_CACHE_MS) return cached.value;
    const value = await this.api.api<{ value?: any[] }>(organization, `_apis/identities?searchFilter=General&filterValue=${encodeURIComponent(name)}&queryMembership=None`, 'GET', undefined, { identity: true });
    const descriptor = value?.value?.find((identity) => identity?.isContainer !== false && typeof identity?.descriptor === 'string')?.descriptor;
    return remember(this.groups, key, typeof descriptor === 'string' ? descriptor.toLowerCase() : null);
  }
  private async memberOf(organization: string, identityId: string): Promise<string[]> {
    const key = `${organization}\n${identityId}`.toLowerCase(), cached = this.memberships.get(key);
    if (cached && Date.now() - cached.at < TRUST_CACHE_MS) return cached.value;
    const value = await this.api.api<{ value?: any[] }>(organization, `_apis/identities?identityIds=${encodeURIComponent(identityId)}&queryMembership=Expanded`, 'GET', undefined, { identity: true });
    const groups = (value?.value?.[0]?.memberOf ?? []).map((descriptor: unknown) => typeof descriptor === 'string' ? descriptor.toLowerCase() : typeof (descriptor as any)?.identifier === 'string' ? `${(descriptor as any).identityType};${(descriptor as any).identifier}`.toLowerCase() : '').filter(Boolean);
    return remember(this.memberships, key, groups);
  }
}

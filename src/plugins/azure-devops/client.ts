import { MAX_REPOSITORY_FILE, type CodeHostAuthStatus, type CodeHostRepository, type CodeHostUser, type RepositoryDiscovery } from '../../control-server/code-hosts.js';
import { TASK_STATUSES } from '../../control-server/service/common.js';
import { ControlError, type ProjectConnection } from '../../control-server/types.js';
import { AZURE_DEVOPS_HOST, AzureDevOpsApi, DEFAULT_TRUSTED_GROUPS, isName, isOrganization, parseRepository, repositoryOf, segment, type AzureApiOptions, type AzureConnection } from './api.js';
import { AZURE_DEVOPS_ENV, blank, type AzureCredentials } from './auth.js';
import { AzureBoards } from './boards.js';
import { underArea } from './changes.js';

/**
 * The Azure DevOps plugin's client: the transport (api), Azure Boards reads (boards) and what the code host's identity,
 * repositories, connections and users need. Work items, comments, pull requests, changes and webhooks live in their own
 * modules and take this client's api or boards.
 */
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Work item type categories a board can be made of, in the order the form offers them. */
const BOARD_CATEGORIES = ['Microsoft.RequirementCategory', 'Microsoft.BugCategory', 'Microsoft.TaskCategory', 'Microsoft.FeatureCategory', 'Microsoft.EpicCategory'];
const MAX_AREAS = 500, MAX_REPOSITORIES = 2_000;

export interface AzureDiscovery extends RepositoryDiscovery { repository: string; organization: string; project: string; defaultBranch: string; workItemType: string; workItemTypes: string[]; areaPaths: string[]; url?: string }
export interface ConnectOptions { areaPath?: unknown; workItemType?: unknown; statuses?: unknown; trustedGroups?: unknown }

export class AzureDevOps {
  readonly api: AzureDevOpsApi;
  readonly boards: AzureBoards;
  /** The identity id AIWS acts as, per organization (auto-complete names it). */
  private readonly self = new Map<string, string>();
  constructor(readonly credentials: AzureCredentials, options: AzureApiOptions & { organization?: string } = {}) {
    this.api = new AzureDevOpsApi(credentials, options);
    this.boards = new AzureBoards(this.api);
    const organization = options.organization ?? blank(process.env[AZURE_DEVOPS_ENV.organization]);
    if (organization && isOrganization(organization)) this.defaultOrganization = organization;
  }
  private readonly defaultOrganization: string | undefined;
  /** Organizations for calls that name none: the configured one, else those of connected projects. */
  organizations(): string[] { return this.defaultOrganization ? [this.defaultOrganization] : [...this.api.organizations]; }

  async authStatus(): Promise<CodeHostAuthStatus> {
    const source = this.credentials.source;
    if (this.credentials.settings instanceof Error) return { authenticated: false, source: null, scopes: null, missing: [], message: `Azure DevOps: ${this.credentials.settings.message}` };
    const organization = this.organizations()[0];
    if (!organization) return { authenticated: false, source, scopes: null, missing: [], message: `Connect a project or set ${AZURE_DEVOPS_ENV.organization} to check Azure DevOps access.` };
    try {
      const user = await this.connectionUser(organization);
      return { authenticated: true, source, login: user.login, scopes: null, missing: [] };
    } catch (error) { return { authenticated: false, source, scopes: null, missing: [], message: (error as Error).message }; }
  }
  /** Who the credentials act as in an organization. */
  private async connectionUser(organization: string): Promise<{ id: string; login: string }> {
    const value = await this.api.api<any>(organization, '_apis/connectionData');
    const user = value?.authenticatedUser, id = typeof user?.id === 'string' ? user.id.toLowerCase() : '';
    // Anonymous access to a public project answers with the empty identity.
    if (!GUID.test(id) || /^0{8}-/.test(id)) throw new ControlError(`Azure DevOps did not accept the credentials for ${organization}.`, 502);
    this.self.set(organization.toLowerCase(), id);
    return { id, login: String(user.properties?.Account?.$value ?? user.providerDisplayName ?? id) };
  }
  /** The identity id AIWS acts as in the organization. */
  async selfId(organization: string): Promise<string> { return this.self.get(organization.toLowerCase()) ?? (await this.connectionUser(organization)).id; }

  /** The folder's Azure Repos repository and what a board can be made of: the work item types and area paths of its team project. */
  async detect(repositoryPath: string): Promise<AzureDiscovery> {
    const slug = await this.api.repositorySlug(repositoryPath), repository = repositoryOf(slug), { organization, project } = repository;
    this.api.seen(organization);
    const info = await this.api.api<any>(organization, `${segment(project)}/_apis/git/repositories/${segment(repository.name)}`);
    const defaultBranch = typeof info?.defaultBranch === 'string' ? info.defaultBranch.replace(/^refs\/heads\//, '') : 'main';
    let warning: string | undefined, workItemType = '', workItemTypes: string[] = [], areaPaths: string[] = [project];
    try {
      const categories = await this.api.api<{ value?: any[] }>(organization, `${segment(project)}/_apis/wit/workitemtypecategories`);
      const byName = new Map((categories?.value ?? []).map((category) => [category?.referenceName, category]));
      workItemType = String(byName.get('Microsoft.RequirementCategory')?.defaultWorkItemType?.name ?? '');
      workItemTypes = [...new Set(BOARD_CATEGORIES.flatMap((name) => (byName.get(name)?.workItemTypes ?? []).map((type: any) => String(type?.name ?? '')).filter(isName)))];
      const areas = await this.api.api<any>(organization, `${segment(project)}/_apis/wit/classificationnodes/Areas?$depth=5`);
      areaPaths = [];
      const walk = (node: any, path: string): void => { if (areaPaths.length >= MAX_AREAS) return; areaPaths.push(path); for (const child of node?.children ?? []) if (typeof child?.name === 'string') walk(child, `${path}\\${child.name}`); };
      walk(areas, project);
    } catch (error) { warning = (error as Error).message; }
    return { repository: slug, organization, project, defaultBranch, workItemType, workItemTypes, areaPaths, ...(typeof info?.webUrl === 'string' ? { url: info.webUrl } : {}), ...(warning ? { warning } : {}) };
  }

  /** The connection of the folder's repository: the area path and work item type the options name, else the team project's root area and requirement type. */
  async connect(repositoryPath: string, options: ConnectOptions): Promise<AzureConnection> {
    const slug = await this.api.repositorySlug(repositoryPath), repository = repositoryOf(slug);
    this.api.seen(repository.organization);
    await this.api.api(repository.organization, `${segment(repository.project)}/_apis/git/repositories/${segment(repository.name)}`);
    const workItemType = options.workItemType === undefined || options.workItemType === '' ? await this.boards.requirementType(repository.organization, repository.project) : options.workItemType;
    return validateConnection({ repository: slug, areaPath: options.areaPath === undefined || options.areaPath === '' ? repository.project : options.areaPath, workItemType, ...(options.statuses === undefined ? {} : { statuses: options.statuses }), ...(options.trustedGroups === undefined ? {} : { trustedGroups: options.trustedGroups }) });
  }

  /**
   * The text of a file on the default branch of a repository (Git Items API), or null when there is none or it is a
   * folder. Azure Repos lists no last push, so opt-in discovery reads the file at every pass.
   */
  async file(slug: string, path: string): Promise<string | null> {
    const parts = path.split('/');
    if (!path || parts.some((part) => !part || part === '.' || part === '..')) throw new ControlError('Invalid repository file path.');
    const { organization, project, name } = repositoryOf(slug);
    const item = await this.api.optional<{ isFolder?: boolean; gitObjectType?: string; content?: unknown; contentMetadata?: { isBinary?: boolean } }>(organization, `${segment(project)}/_apis/git/repositories/${segment(name)}/items?path=${encodeURIComponent(`/${path}`)}&includeContent=true&$format=json`);
    if (!item || item.isFolder || (item.gitObjectType && item.gitObjectType !== 'blob') || typeof item.content !== 'string') return null;
    if (item.contentMetadata?.isBinary) throw new ControlError(`${path} in ${slug} is not a text file.`, 415);
    if (Buffer.byteLength(item.content, 'utf8') > MAX_REPOSITORY_FILE) throw new ControlError(`${path} in ${slug} is larger than ${MAX_REPOSITORY_FILE / 1024} KiB.`, 413);
    return item.content;
  }

  /** Repositories of the organizations AIWS knows, for "clone from URL", bulk onboarding and opt-in discovery. */
  async repositories(): Promise<CodeHostRepository[]> {
    const result: CodeHostRepository[] = [];
    for (const organization of this.organizations()) {
      const value = await this.api.api<{ value?: any[] }>(organization, '_apis/git/repositories');
      for (const item of value?.value ?? []) {
        const slug = `${organization}/${item?.project?.name}/${item?.name}`;
        if (item?.isDisabled || !parseRepository(slug)) continue;
        result.push({ repository: slug, url: this.api.cloneUrl(slug), private: item.project?.visibility !== 'public' });
        if (result.length >= MAX_REPOSITORIES) return result;
      }
    }
    return result;
  }

  /** An Azure DevOps account by sign-in name or email (or identity id), for linking it to an AIWS user; null when no organization knows it. */
  async user(login: string): Promise<CodeHostUser | null> {
    const name = login.trim();
    if (!name || name.length > 256 || /[\u0000-\u001f]/.test(name)) throw new ControlError('An Azure DevOps account is a sign-in name, an email address or an identity id.');
    const organizations = this.organizations();
    if (!organizations.length) throw new ControlError(`AIWS cannot look up Azure DevOps accounts before a project is connected or ${AZURE_DEVOPS_ENV.organization} is set.`, 503);
    for (const organization of organizations) {
      const query = GUID.test(name) ? `identityIds=${encodeURIComponent(name)}` : `searchFilter=General&filterValue=${encodeURIComponent(name)}`;
      const value = await this.api.api<{ value?: any[] }>(organization, `_apis/identities?${query}&queryMembership=None`, 'GET', undefined, { identity: true });
      const identity = (value?.value ?? []).find((entry) => entry && !entry.isContainer && typeof entry.id === 'string' && GUID.test(entry.id));
      if (!identity) continue;
      const account = String(identity.properties?.Account?.$value ?? identity.providerDisplayName ?? identity.id), mail = identity.properties?.Mail?.$value;
      return { id: identity.id.toLowerCase(), login: account, ...(typeof identity.providerDisplayName === 'string' && identity.providerDisplayName ? { name: identity.providerDisplayName } : {}), ...(typeof mail === 'string' && mail ? { email: mail } : {}) };
    }
    return null;
  }
}

/** Checks an Azure DevOps connection a client sent: the repository and the board (area path and work item type) its tasks sync with. */
export function validateConnection(input: Record<string, unknown>): AzureConnection {
  const repository = parseRepository(input.repository);
  if (!repository) throw new ControlError('Azure DevOps repository must be organization/project/repository.');
  const areaPath = typeof input.areaPath === 'string' ? input.areaPath.trim().replace(/^\\+|\\+$/g, '') : '';
  if (!areaPath || areaPath.length > 4_000 || /[\u0000-\u001f/:*?"<>|;#$+=[\]{}%&]/.test(areaPath) || !underArea(areaPath, repository.project)) throw new ControlError(`The area path must be the team project ${repository.project} or an area under it, such as ${repository.project}\\Team.`);
  if (!isName(input.workItemType)) throw new ControlError('Name the work item type the board is made of, such as Issue, User Story or Product Backlog Item.');
  const connection: AzureConnection = { host: AZURE_DEVOPS_HOST, repository: `${repository.organization}/${repository.project}/${repository.name}`, areaPath, workItemType: input.workItemType };
  if (input.statuses !== undefined && input.statuses !== null) {
    const statuses = input.statuses;
    if (typeof statuses !== 'object' || Array.isArray(statuses) || Object.entries(statuses).some(([status, state]) => !TASK_STATUSES.includes(status as never) || !isName(state))) throw new ControlError('statuses maps task statuses to work item state names.');
    if (Object.keys(statuses).length) connection.statuses = statuses as NonNullable<AzureConnection['statuses']>;
  }
  if (input.trustedGroups !== undefined && input.trustedGroups !== null) {
    const groups = input.trustedGroups;
    if (!Array.isArray(groups) || groups.length > 20 || groups.some((group) => typeof group !== 'string' || !group.trim() || group.length > 256 || /[\\[\]\u0000-\u001f]/.test(group))) throw new ControlError('trustedGroups lists up to 20 group names of the team project, such as Contributors.');
    const names = [...new Set(groups.map((group) => group.trim()))];
    if (names.length && names.join('\n') !== DEFAULT_TRUSTED_GROUPS.join('\n')) connection.trustedGroups = names;
  }
  return connection;
}
export const isAzureConnection = (connection: ProjectConnection | null | undefined): connection is AzureConnection => connection?.host === AZURE_DEVOPS_HOST;

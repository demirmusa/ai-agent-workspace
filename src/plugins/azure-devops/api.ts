import { CodeHostRateLimited, MissingRemote, RemoteUnavailable, type CodeHostRateBudget } from '../../control-server/code-hosts.js';
import { gitAsync, gitAuthFor, type GitAuthResolver } from '../../control-server/git.js';
import { ControlError, type ProjectConnection, type TaskStatus } from '../../control-server/types.js';
import type { AzureCredentials } from './auth.js';

/** Azure DevOps REST transport: names, the connection, remote URLs, authenticated requests and error mapping. */
/** The code host id Azure DevOps registers under; `Project.connection.host` of an Azure DevOps project. */
export const AZURE_DEVOPS_HOST = 'azure-devops';
export const API_VERSION = '7.1';
/** Azure DevOps Services; Azure DevOps Server uses its own collection URL (AIWS_AZURE_DEVOPS_URL). */
export const DEFAULT_URL = 'https://dev.azure.com';
const DEFAULT_IDENTITY_URL = 'https://vssps.dev.azure.com';

/**
 * A project's Azure DevOps connection: the repository (`organization/project/repository`) and the board its tasks sync
 * with, which is the work items of one type under one area path of the team project. `statuses` overrides the state a
 * task status is written as; `trustedGroups` are the team project groups whose members may put work in front of agents.
 */
export interface AzureConnection extends ProjectConnection {
  repository: string;
  areaPath: string;
  workItemType: string;
  statuses?: Partial<Record<TaskStatus, string>>;
  trustedGroups?: string[];
}
export const DEFAULT_TRUSTED_GROUPS = ['Contributors', 'Project Administrators'] as const;
/** The project's connection as Azure DevOps's; only projects connected to Azure DevOps reach this provider. */
export const azureConnection = (project: { connection: ProjectConnection | null }): AzureConnection | null => project.connection?.host === AZURE_DEVOPS_HOST ? project.connection as AzureConnection : null;

/** An organization, team project and repository; names as Azure DevOps writes them. */
export interface AzureRepository { organization: string; project: string; name: string }
const ORGANIZATION = /^[A-Za-z0-9][A-Za-z0-9-]{0,49}$/;
/** Team project and repository names: no control characters, no characters Azure DevOps refuses, not "." or "..". */
const NAME = /^(?!\.{1,2}$)[^\\/:*?"<>|;#$+=[\]{}%&\u0000-\u001f]{1,64}$/u;
export const isOrganization = (value: unknown): value is string => typeof value === 'string' && ORGANIZATION.test(value);
export const isName = (value: unknown): value is string => typeof value === 'string' && NAME.test(value) && value.trim() === value;
/** `organization/project/repository` → its parts, or null when a part is not a valid name. */
export function parseRepository(value: unknown): AzureRepository | null {
  if (typeof value !== 'string') return null;
  const parts = value.split('/');
  if (parts.length !== 3 || !isOrganization(parts[0]) || !isName(parts[1]) || !isName(parts[2])) return null;
  return { organization: parts[0]!, project: parts[1]!, name: parts[2]! };
}
export function repositoryOf(slug: string): AzureRepository {
  const parsed = parseRepository(slug);
  if (!parsed) throw new ControlError('An Azure DevOps repository is organization/project/repository.');
  return parsed;
}
export const sameName = (a: string | undefined, b: string | undefined): boolean => !!a && !!b && a.toLowerCase() === b.toLowerCase();
/** A path segment as Azure DevOps URLs carry it. */
export const segment = (value: string): string => encodeURIComponent(value);

/**
 * The repository a Git remote URL names on Azure DevOps (`organization/project/repository`), or null: dev.azure.com
 * (with or without `organization@`), `organization.visualstudio.com`, SSH (`ssh.dev.azure.com:v3/...`) and remotes under
 * the configured server URL (Azure DevOps Server, tests).
 */
export function azureRepositoryFromRemote(remote: string, serverUrl = DEFAULT_URL): string | null {
  const value = remote.trim();
  const join = (organization: string | undefined, project: string | undefined, name: string | undefined): string | null => {
    const decode = (part: string | undefined): string | undefined => { try { return part === undefined ? undefined : decodeURIComponent(part); } catch { return undefined; } };
    const slug = [decode(organization), decode(project), decode(name)?.replace(/\.git$/i, '')].join('/');
    return parseRepository(slug) ? slug : null;
  };
  const ssh = /^(?:ssh:\/\/)?(?:[^@\s]+@)?(?:ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com)(?::v3\/|\/v3\/|:22\/v3\/)([^/]+)\/([^/]+)\/([^/]+?)\/?$/i.exec(value);
  if (ssh) return join(ssh[1], ssh[2], ssh[3]);
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (!['https:', 'http:'].includes(url.protocol)) return null;
  const parts = url.pathname.replace(/\/+$/, '').split('/').slice(1);
  const host = url.hostname.toLowerCase();
  if (host === 'dev.azure.com' && parts.length === 4 && parts[2] === '_git') return join(parts[0], parts[1], parts[3]);
  const legacy = /^([a-z0-9][a-z0-9-]*)\.visualstudio\.com$/.exec(host);
  if (legacy) {
    const rest = parts[0]?.toLowerCase() === 'defaultcollection' ? parts.slice(1) : parts;
    if (rest.length === 3 && rest[1] === '_git') return join(legacy[1], rest[0], rest[2]);
    return null;
  }
  let server: URL;
  try { server = new URL(serverUrl); } catch { return null; }
  if (server.origin.toLowerCase() !== url.origin.toLowerCase() || serverUrl === DEFAULT_URL) return null;
  const base = server.pathname.replace(/\/+$/, '').split('/').filter(Boolean), path = parts;
  if (path.length !== base.length + 4 || base.some((part, index) => part.toLowerCase() !== path[index]?.toLowerCase())) return null;
  const [organization, project, git, name] = path.slice(base.length);
  return git === '_git' ? join(organization, project, name) : null;
}

/** Azure DevOps answered with a server error: nothing is wrong with the request, so the same request can succeed later. */
export class AzureDevOpsUnavailable extends RemoteUnavailable {}
/** The folder has no Azure DevOps remote. */
export class MissingAzureRemote extends MissingRemote {}
/** How long to wait after a 429 that names no time. */
const DEFAULT_RETRY_MS = 60_000;

export interface AzureApiOptions {
  /** Where organizations (collections) are: https://dev.azure.com, or an Azure DevOps Server's URL. */
  url?: string;
  /** Where identities are read: https://vssps.dev.azure.com for Azure DevOps Services, the server URL otherwise. */
  identityUrl?: string;
  request?: typeof fetch;
}

/** One client per service: every request to Azure DevOps goes through `send`. */
export class AzureDevOpsApi {
  readonly url: string;
  readonly identityUrl: string;
  private readonly request: typeof fetch;
  /** The rate limit Azure DevOps last reported per organization (it sends the headers only when it delayed a request). */
  private readonly budgets = new Map<string, CodeHostRateBudget>();
  /** Until when Azure DevOps asked an organization's requests to wait; calls meanwhile fail at once. */
  private readonly waits = new Map<string, number>();
  /** Organizations of the repositories this client has worked with, for calls that name none (status, account lookup). */
  readonly organizations = new Set<string>();

  constructor(readonly credentials: AzureCredentials, options: AzureApiOptions = {}) {
    this.url = (options.url ?? DEFAULT_URL).replace(/\/+$/, '');
    this.identityUrl = (options.identityUrl ?? (this.url === DEFAULT_URL ? DEFAULT_IDENTITY_URL : this.url)).replace(/\/+$/, '');
    this.request = options.request ?? fetch;
  }

  /** Remembers the organization of a repository this client works with. */
  seen(organization: string): void { if (isOrganization(organization)) this.organizations.add(organization.toLowerCase()); }
  fromRemote(remote: string): string | null { return azureRepositoryFromRemote(remote, this.url); }
  /** The web address of a repository, a work item, a pull request. */
  webUrl(organization: string, path: string): string { return `${this.url}/${segment(organization)}/${path}`; }
  cloneUrl(slug: string): string { const { organization, project, name } = repositoryOf(slug); return this.webUrl(organization, `${segment(project)}/_git/${segment(name)}`); }
  /** Git credentials for an Azure DevOps remote URL, for the Git commands the plugin runs itself (git.ts remoteGit). */
  readonly gitAuth: GitAuthResolver = async (url) => this.fromRemote(url) ? gitAuthFor(url, await this.credentials.gitCredentials()) : undefined;

  /**
   * One authenticated request. `path` is relative to the organization (`{org}/...`), or absolute when it starts with
   * http(s); `api-version` is added. A 429 makes the organization's requests wait until Retry-After.
   */
  async send(organization: string, path: string, method = 'GET', body?: unknown, options: { identity?: boolean; contentType?: string; version?: string } = {}): Promise<Response> {
    if (!isOrganization(organization)) throw new ControlError('Invalid Azure DevOps organization.');
    const key = organization.toLowerCase(), wait = this.waits.get(key);
    if (wait !== undefined && wait > Date.now()) throw rateLimited(organization, wait);
    const credential = await this.credentials.credential();
    const address = new URL(`${options.identity ? this.identityUrl : this.url}/${segment(organization)}/${path}`);
    if (!address.searchParams.has('api-version')) address.searchParams.set('api-version', options.version ?? API_VERSION);
    let response: Response;
    try {
      response = await this.request(address, {
        method, signal: AbortSignal.timeout(30_000),
        headers: { authorization: credential.authorization, accept: 'application/json', 'user-agent': 'aiws-control', ...(body === undefined ? {} : { 'content-type': options.contentType ?? 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) { throw new AzureDevOpsUnavailable(`Azure DevOps could not be reached (${(error as Error).name === 'TimeoutError' ? 'timeout' : 'network error'}).`, 502); }
    this.recordBudget(key, response);
    if (response.status === 401) this.credentials.forget();
    if (response.status === 429) {
      const seconds = Number(response.headers.get('retry-after') ?? NaN), until = Date.now() + (Number.isFinite(seconds) && seconds >= 0 ? seconds * 1_000 : DEFAULT_RETRY_MS);
      this.waits.set(key, until); throw rateLimited(organization, until);
    }
    return response;
  }
  /** The JSON of a request; a failed status becomes a ControlError that quotes Azure's message, never a credential. */
  async api<T = any>(organization: string, path: string, method = 'GET', body?: unknown, options: { identity?: boolean; contentType?: string; version?: string } = {}): Promise<T> {
    return read<T>(await this.send(organization, path, method, body, options));
  }
  /** The JSON of a request, or null when Azure DevOps answers 404. */
  async optional<T = any>(organization: string, path: string): Promise<T | null> {
    const response = await this.send(organization, path);
    if (response.status === 404) return null;
    return read<T>(response);
  }
  private recordBudget(key: string, response: Response): void {
    const resource = response.headers.get('x-ratelimit-resource'), limit = Number(response.headers.get('x-ratelimit-limit') ?? NaN), remaining = Number(response.headers.get('x-ratelimit-remaining') ?? NaN), reset = Number(response.headers.get('x-ratelimit-reset') ?? NaN);
    if (!resource || !Number.isFinite(limit) || !Number.isFinite(remaining) || !Number.isFinite(reset)) return;
    this.budgets.set(key, { resource, limit, remaining, resetAt: new Date(reset * 1_000).toISOString() });
  }
  /** The rate limit Azure DevOps last reported for an organization. */
  rateBudget(organization: string): CodeHostRateBudget[] { const budget = this.budgets.get(organization.toLowerCase()); return budget ? [{ ...budget }] : []; }

  /** organization/project/repository of the folder's Azure DevOps remote, preferring origin. */
  async repositorySlug(repositoryPath: string): Promise<string> {
    let stdout: string;
    try { stdout = await gitAsync(repositoryPath, ['remote', '-v'], 10_000); } catch { throw new MissingAzureRemote('No readable Git repository was found in this folder.'); }
    const remotes = stdout.split(/\r?\n/).map((line) => /^([^\s]+)\s+([^\s]+)\s+\(fetch\)$/.exec(line)).filter((entry) => entry !== null);
    remotes.sort((a, b) => Number(b[1] === 'origin') - Number(a[1] === 'origin'));
    for (const remote of remotes) { const slug = this.fromRemote(remote[2] ?? ''); if (slug) return slug; }
    throw new MissingAzureRemote('This repository has no Azure DevOps remote. Use it as a local project or add an Azure Repos remote.');
  }
}

const rateLimited = (organization: string, until: number): CodeHostRateLimited => new CodeHostRateLimited(`Azure DevOps is throttling requests to ${organization}; they resume at ${new Date(until).toISOString()}.`, until);
async function read<T>(response: Response): Promise<T> {
  if (response.status >= 500) throw new AzureDevOpsUnavailable(`Azure DevOps is unavailable (${response.status}).`, 502);
  const raw = await response.text();
  let value: any;
  try { value = raw ? JSON.parse(raw) : undefined; } catch { throw new ControlError(`Azure DevOps returned an invalid answer (${response.status}).`, 502); }
  if (response.status === 203 || (!response.ok && response.status === 401)) throw new ControlError('Azure DevOps refused the credentials (401). Check the token or the service principal\'s access to the organization.', 502);
  if (!response.ok) throw new ControlError(`Azure DevOps: ${typeof value?.message === 'string' ? value.message : response.status}`, response.status === 404 ? 404 : response.status === 409 ? 409 : 502);
  return value as T;
}

import { ghAuthToken } from '../../shared/github/gh-token.js';
import { CodeHostRateLimited, MissingRemote, RemoteUnavailable, type CodeHostAuthStatus, type CodeHostRateBudget } from '../../control-server/code-hosts.js';
import { gitAsync, gitAuthFor, type GitAuthResolver, type GitCredentials } from '../../control-server/git.js';
import { ControlError, type ProjectConnection, type TaskStatus } from '../../control-server/types.js';
import { GitHubApp, type GitHubAppSettings, type InstallationToken } from './app.js';

/** GitHub REST/GraphQL transport: credential discovery, authenticated requests and error mapping. */
/** The code host id GitHub registers under; `Project.connection.host` of a GitHub project. */
export const GITHUB_HOST = 'github';
export const REQUIRED_SCOPES = ['repo', 'project'] as const;
/** Environment variables a GitHub token is read from, in this order. */
export const GITHUB_TOKEN_ENV = ['AIWS_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'] as const;
/** A project's GitHub connection: the repository and the GitHub Projects board its tasks sync with. */
export interface GitHubConnection extends ProjectConnection {
  repository: string;
  owner: string;
  number: number;
  ownerType?: 'user' | 'organization';
  statusField?: string;
  statuses?: Partial<Record<TaskStatus, string>>;
}
/** The project's connection as GitHub's; only projects connected to GitHub reach the GitHub provider. */
export const githubConnection = (project: { connection: ProjectConnection | null }): GitHubConnection | null => project.connection as GitHubConnection | null;
/** The GitHub App AIWS acts as, when one is configured: its bot is `<slug>[bot]`; `installations` are the accounts it may act for. */
export interface GitHubAppStatus { name: string; slug: string; installUrl: string; installations: Array<{ id: number; account: string; accountType: string; repositories: string }> }
export interface GitHubAuthStatus extends CodeHostAuthStatus { source: 'app' | 'service' | 'environment' | 'gh' | null; app?: GitHubAppStatus }
/** The folder can still become a GitHub repository with createRepository. */
export class MissingGitHubRemote extends MissingRemote {}
/** GitHub answered with a server error: nothing is wrong with the request, so the same request can succeed later. */
export class GitHubUnavailable extends RemoteUnavailable {}
export { ghAuthToken };

/** The rate limit a request counts against: GitHub keeps GraphQL, search and the rest of the REST API (`core`) apart. */
const resourceOf = (path: string): string => path === 'graphql' ? 'graphql' : path.startsWith('search/') ? 'search' : 'core';
/** How long to wait after a secondary rate limit that names no time (GitHub: at least a minute). */
const SECONDARY_LIMIT_WAIT_MS = 60_000;
/** Conditional GET answers kept for their ETags (conditionalApi); the oldest are dropped first. */
const MAX_CONDITIONAL_ENTRIES = 500;
/** When GitHub allows requests again after refusing this one for a rate limit; undefined when it was not refused for one. */
async function rateLimitedUntil(response: Response): Promise<number | undefined> {
  if (response.status !== 403 && response.status !== 429) return undefined;
  const retryAfter = Number(response.headers.get('retry-after') ?? NaN), reset = Number(response.headers.get('x-ratelimit-reset') ?? NaN);
  if (Number.isFinite(retryAfter) && retryAfter >= 0) return Date.now() + retryAfter * 1_000;
  if (response.headers.get('x-ratelimit-remaining') === '0' && Number.isFinite(reset)) return reset * 1_000;
  if (response.status === 429 || /rate limit/i.test(await response.clone().text().catch(() => ''))) return Date.now() + SECONDARY_LIMIT_WAIT_MS;
  return undefined;
}
const rateLimitError = (resource: string, until: number): CodeHostRateLimited => new CodeHostRateLimited(`GitHub's ${resource} rate limit is used up; requests resume at ${new Date(until).toISOString()}.`, until);

/** An owner/name slug; "." and ".." are refused because they would move a `repos/<slug>/...` API path elsewhere. */
export const isRepositorySlug = (value: unknown): value is string => typeof value === 'string' && /^[\w.-]+\/[\w.-]+$/.test(value) && value.split('/').every((part) => part !== '.' && part !== '..');
/** The REST path of a repository, `repos/<owner>/<name>`, after the slug is checked. */
export function repositoryApi(slug: string): string {
  if (!isRepositorySlug(slug)) throw new ControlError('Invalid GitHub repository.');
  return `repos/${slug}`;
}

export function githubRepositoryFromRemote(remote: string): string | null {
  const value = remote.trim();
  const scp = /^(?:[^@\s]+@)?github\.com:([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(value);
  if (scp) return isRepositorySlug(scp[1]) ? scp[1] : null;
  try { const url = new URL(value); if (url.hostname.toLowerCase() !== 'github.com' || !['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol)) return null;
    const slug = url.pathname.replace(/^\//, '').replace(/\/$/, '').replace(/\.git$/, ''); return isRepositorySlug(slug) ? slug : null;
  } catch { return null; }
}

/** The account a REST path acts on (`repos/<owner>/…`, `orgs/<owner>/…`, `users/<owner>/…`); it picks the GitHub App installation. */
export function pathScope(path: string): string | undefined { return /^(?:repos|orgs|users)\/([A-Za-z0-9-]+)(?:[/?]|$)/.exec(path)?.[1]; }
/** The account (owner) of an owner/name slug. */
export const ownerOf = (slug: string): string => slug.split('/')[0]!;

export class GitHubApi {
  protected source: GitHubAuthStatus['source'];
  /** The token configured for the service (AIWS_GITHUB_TOKEN); `token` may later hold one read from the environment or gh. */
  private readonly serviceToken: string | undefined;
  /** The GitHub App, when one is configured: it acts for the accounts it is installed on; other calls use the token chain below. */
  private readonly app: GitHubApp | undefined;
  /** A GitHub App configuration that cannot work; every call reports it instead of silently acting as a person. */
  private readonly appError: string | undefined;
  /** The rate limits GitHub last reported, per credential (`token` or `installation:<id>`) and resource. */
  private readonly budgets = new Map<string, Map<string, CodeHostRateBudget>>();
  /** Until when GitHub asked a credential to wait, per `<credential>\n<resource>`; calls meanwhile fail at once without a request. */
  private readonly waits = new Map<string, number>();
  /** The credential the calls acting on each account last used, so a scope's budget can be reported. */
  private readonly scopeCredentials = new Map<string, string>();
  /** Answers of conditional GETs by path, with their ETags. */
  private readonly conditional = new Map<string, { etag: string; value: unknown }>();
  /** `app`: the GitHub App's settings (githubAppSettings), or the error that reading them gave. */
  constructor(private token?: string, private readonly request: typeof fetch = fetch, app?: GitHubAppSettings | Error) {
    this.source = token ? 'service' : null; this.serviceToken = token || undefined;
    if (app instanceof Error) this.appError = app.message; else if (app) this.app = new GitHubApp(app, request);
  }

  /** Whether Git gets credentials from this client: a GitHub App or the service token. Without them (a desktop with gh or its own credential helper) Git authenticates as it always has. */
  hasGitCredentials(): boolean { return !!(this.app || this.serviceToken || this.appError); }
  /** Credentials for Git over HTTPS to a github.com repository: its installation's token where the GitHub App acts, else the service token. */
  async gitCredentials(repository: string): Promise<GitCredentials | undefined> {
    const app = await this.installationToken(ownerOf(repository));
    if (app) return { username: 'x-access-token', password: app.token, expiresAt: app.expiresAt };
    return this.serviceToken ? { username: 'x-access-token', password: this.serviceToken } : undefined;
  }
  /** gitCredentials for a github.com remote URL, for the Git commands the plugin runs itself (git.ts remoteGit). */
  readonly gitAuth: GitAuthResolver = async (url) => { const repository = githubRepositoryFromRemote(url); return repository ? gitAuthFor(url, await this.gitCredentials(repository)) : undefined; };
  /** The GitHub App's token for `account`, or undefined when no app acts there. */
  private async installationToken(account: string | undefined): Promise<InstallationToken | undefined> {
    if (this.appError) throw new ControlError(`GitHub App: ${this.appError}`, 503);
    return account && this.app ? this.app.token(account) : undefined;
  }
  /** The GitHub App's installations changed (a webhook said so): they are read again on next use. */
  installationsChanged(installation?: number): void { this.app?.installationsChanged(installation); }
  /** The accounts the GitHub App acts for (its installations), or undefined without an app. */
  async appAccounts(): Promise<string[] | undefined> {
    if (this.appError) throw new ControlError(`GitHub App: ${this.appError}`, 503);
    return this.app ? (await this.app.installations()).map((installation) => installation.account) : undefined;
  }
  /**
   * The scope for a call that reads public data and acts on no account (such as looking a user up): an account the GitHub
   * App acts for, so an installation without a personal token can make it; undefined without the app (the token chain).
   */
  async publicScope(): Promise<string | undefined> {
    if (this.appError) throw new ControlError(`GitHub App: ${this.appError}`, 503);
    return this.app?.anyAccount();
  }
  /** Tokens held in memory (GitHub App installation tokens), for redaction. */
  secrets(): string[] { return this.app?.secrets() ?? []; }

  /** The bearer for a call acting on `scope` (an account): the GitHub App's installation token, else the token chain. */
  private async credential(scope?: string): Promise<{ token: string; installation?: number }> {
    const app = await this.installationToken(scope);
    if (app) return { token: app.token, installation: app.installation };
    if (!this.token) {
      this.token = GITHUB_TOKEN_ENV.map((name) => process.env[name]).find((value) => value !== undefined);
      this.source = this.token ? 'environment' : null;
      if (!this.token) {
        this.token = await ghAuthToken(); this.source = this.token ? 'gh' : null;
        if (!this.token) throw new ControlError(this.app ? `${scope ? `The GitHub App does not act for ${scope}` : 'This GitHub call needs a personal token'}, and neither AIWS_GITHUB_TOKEN nor gh auth login is available.` : 'GitHub bağlantısı için AIWS_GITHUB_TOKEN ayarlayın veya gh auth login çalıştırın.', 503);
      }
    }
    return { token: this.token };
  }
  /** Forget a cached gh token, for example after `gh auth refresh` replaced it. Explicit service tokens stay. */
  resetCredential(): void { if (this.source !== 'service') { this.token = undefined; this.source = null; } }
  /**
   * One authenticated request to api.github.com; `path` is relative to the API root, `scope` the account it acts on.
   * Records the rate limit GitHub reports; a request GitHub refuses for a rate limit, and every request of the same
   * credential and resource until the limit resets, throws CodeHostRateLimited.
   */
  async send(path: string, method: string, body: unknown, scope = pathScope(path), headers: Record<string, string> = {}): Promise<Response> {
    const credential = await this.credential(scope), resource = resourceOf(path);
    const key = credential.installation === undefined ? 'token' : `installation:${credential.installation}`;
    if (scope) this.scopeCredentials.set(scope.toLowerCase(), key);
    const wait = this.waits.get(`${key}\n${resource}`);
    if (wait !== undefined && wait > Date.now()) throw rateLimitError(resource, wait);
    const response = await this.request(`https://api.github.com/${path}`, {
      method, signal: AbortSignal.timeout(30_000), headers: { authorization: `Bearer ${credential.token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'aiws-control', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    this.recordBudget(key, response);
    if (response.status === 401) {
      // A refused installation token is minted again; a rejected gh token is read again after the user re-authorizes.
      if (credential.installation !== undefined) this.app?.forget(credential.installation);
      else if (this.source === 'gh') this.resetCredential();
    }
    const limited = await rateLimitedUntil(response);
    if (limited !== undefined) { this.waits.set(`${key}\n${resource}`, limited); throw rateLimitError(resource, limited); }
    return response;
  }
  /** Keeps the rate limit headers of a response; a used-up budget makes the next calls wait for its reset. */
  private recordBudget(key: string, response: Response): void {
    const limit = Number(response.headers.get('x-ratelimit-limit') ?? NaN), remaining = Number(response.headers.get('x-ratelimit-remaining') ?? NaN), reset = Number(response.headers.get('x-ratelimit-reset') ?? NaN);
    const resource = response.headers.get('x-ratelimit-resource');
    if (!resource || !Number.isFinite(limit) || !Number.isFinite(remaining) || !Number.isFinite(reset)) return;
    const budgets = this.budgets.get(key) ?? new Map<string, CodeHostRateBudget>();
    budgets.set(resource, { resource, limit, remaining, resetAt: new Date(reset * 1_000).toISOString() }); this.budgets.set(key, budgets);
    if (remaining <= 0) this.waits.set(`${key}\n${resource}`, reset * 1_000);
  }
  /** The rate limits GitHub last reported for the credential that calls acting on `scope` (an account) use. */
  rateBudget(scope: string): CodeHostRateBudget[] {
    const key = this.scopeCredentials.get(scope.toLowerCase());
    return key ? [...this.budgets.get(key)?.values() ?? []].map((budget) => ({ ...budget })) : [];
  }
  /** JSON of a REST call; a failed status or GraphQL errors become a ControlError. */
  async api<T = any>(path: string, method = 'GET', body?: unknown, scope = pathScope(path)): Promise<T> {
    return this.read<T>(await this.send(path, method, body, scope), resourceOf(path));
  }
  /**
   * A GET that GitHub may answer with 304 Not Modified (its ETag), which does not count against the rate limit; for
   * listings and records that are read again and again and rarely change. With `missing`, a 404 answers undefined.
   */
  async conditionalApi<T = any>(path: string, scope?: string): Promise<T>;
  async conditionalApi<T = any>(path: string, scope: string | undefined, missing: true): Promise<T | undefined>;
  async conditionalApi<T = any>(path: string, scope = pathScope(path), missing = false): Promise<T | undefined> {
    const cached = this.conditional.get(path);
    const response = await this.send(path, 'GET', undefined, scope, cached ? { 'if-none-match': cached.etag } : {});
    this.conditional.delete(path);
    if (response.status === 304 && cached) { this.conditional.set(path, cached); return structuredClone(cached.value) as T; }
    if (missing && response.status === 404) return undefined;
    const value = await this.read<T>(response, resourceOf(path)), etag = response.headers.get('etag');
    if (etag) {
      this.conditional.set(path, { etag, value: structuredClone(value) });
      for (const oldest of this.conditional.keys()) { if (this.conditional.size <= MAX_CONDITIONAL_ENTRIES) break; this.conditional.delete(oldest); }
    }
    return value;
  }
  /** The JSON of a response; with `partial`, GraphQL errors next to data are returned instead of thrown. */
  private async read<T>(response: Response, resource: string, partial = false): Promise<T> {
    if (response.status >= 500) throw new GitHubUnavailable(`GitHub is unavailable (${response.status}).`, 502);
    const raw = await response.text();
    let value: any;
    try { value = raw ? JSON.parse(raw) : undefined; } catch { throw new ControlError(`GitHub geçersiz yanıt verdi (${response.status}).`, 502); }
    if (Array.isArray(value?.errors) && value.errors.some((error: any) => error?.type === 'RATE_LIMITED')) {
      const reset = Number(response.headers.get('x-ratelimit-reset') ?? NaN);
      throw rateLimitError(resource, Number.isFinite(reset) ? reset * 1_000 : Date.now() + SECONDARY_LIMIT_WAIT_MS);
    }
    if (!response.ok || (value?.errors?.length && !(partial && value?.data))) throw new ControlError(`GitHub: ${value?.errors?.map((error: any) => error.message).join('; ') ?? value?.message ?? response.status}`, 502);
    return value as T;
  }
  /** A GraphQL call acting on the account `scope` (the owner of the repository or board it reads or changes). */
  async graphql(query: string, variables: Record<string, unknown>, scope: string): Promise<any> { return (await this.api('graphql', 'POST', { query, variables }, scope)).data; }
  /** A GraphQL call whose partial answer is used: the data GitHub returned and the errors of the parts it could not. */
  async graphqlResult(query: string, variables: Record<string, unknown>, scope: string): Promise<{ data: any; errors: Array<{ message?: string }> }> {
    const value = await this.read<any>(await this.send('graphql', 'POST', { query, variables }, scope), 'graphql', true);
    return { data: value?.data, errors: Array.isArray(value?.errors) ? value.errors : [] };
  }

  /**
   * Whether this client may push to the repository whose metadata (`GET repos/<slug>`) is given: the GitHub App's
   * installation needs Contents write; a person's token needs push, maintain or admin on the repository.
   */
  async canPush(slug: string, metadata: { permissions?: Record<string, boolean> }): Promise<boolean> {
    const app = await this.installationToken(ownerOf(slug));
    if (app) return app.permissions.contents === 'write';
    return !!(metadata.permissions?.push || metadata.permissions?.maintain || metadata.permissions?.admin);
  }

  async authStatus(): Promise<GitHubAuthStatus> {
    if (this.appError) return { authenticated: false, source: 'app', scopes: null, missing: [], message: `GitHub App: ${this.appError}` };
    if (this.app) return this.appStatus(this.app);
    if (this.source === 'gh') this.resetCredential();
    try { await this.credential(); } catch (error) { return { authenticated: false, source: null, scopes: null, missing: [...REQUIRED_SCOPES], message: (error as Error).message }; }
    const response = await this.send('user', 'GET', undefined);
    const value = await response.json().catch(() => undefined) as { login?: string; message?: string } | undefined;
    if (!response.ok) return { authenticated: false, source: this.source, scopes: null, missing: [...REQUIRED_SCOPES], message: `GitHub: ${value?.message ?? response.status}` };
    // Fine-grained tokens do not report OAuth scopes; their permissions are checked per request.
    const header = response.headers.get('x-oauth-scopes');
    const scopes = header === null ? null : header.split(',').map((scope) => scope.trim()).filter(Boolean);
    const missing = scopes ? REQUIRED_SCOPES.filter((scope) => !scopes.includes(scope)) : [];
    return { authenticated: true, source: this.source, ...(value?.login ? { login: value.login } : {}), scopes, missing };
  }
  /** The GitHub App's identity (its bot) and the accounts it is installed on; permissions are the installation's, checked per request. */
  private async appStatus(app: GitHubApp): Promise<GitHubAuthStatus> {
    try {
      const { name, slug, installations } = await app.describe();
      const install = `https://github.com/apps/${slug}/installations/new`;
      const info = { name, slug, installUrl: install, installations: installations.map(({ id, account, accountType, repositories }) => ({ id, account, accountType, repositories })) };
      if (!installations.length) return { authenticated: false, source: 'app', login: `${slug}[bot]`, scopes: null, missing: [], app: info, message: `The GitHub App ${name} is not installed on any account AIWS may use. Install it: ${install}` };
      return { authenticated: true, source: 'app', login: `${slug}[bot]`, scopes: null, missing: [], app: info };
    } catch (error) { return { authenticated: false, source: 'app', scopes: null, missing: [], message: (error as Error).message }; }
  }

  /** owner/name of the repository's github.com remote, preferring origin. */
  async repositorySlug(repositoryPath: string): Promise<string> {
    let slug: string | null = null;
    try {
      const stdout = await gitAsync(repositoryPath, ['remote', '-v'], 10_000);
      const remotes = stdout.split(/\r?\n/).map((line) => /^([^\s]+)\s+([^\s]+)\s+\(fetch\)$/.exec(line)).filter((entry) => entry !== null);
      remotes.sort((a, b) => Number(b[1] === 'origin') - Number(a[1] === 'origin'));
      for (const remote of remotes) { slug = githubRepositoryFromRemote(remote[2] ?? ''); if (slug) break; }
    } catch { throw new MissingGitHubRemote('Bu klasörde okunabilir bir Git repository bulunamadı.'); }
    if (!slug) throw new MissingGitHubRemote('Bu repository içinde github.com remote bulunamadı. Yerel proje olarak kullanabilir veya Git remote ekleyebilirsiniz.');
    return slug;
  }
}

import { ghAuthToken } from '../../shared/github/gh-token.js';
import { MissingRemote, RemoteUnavailable, type CodeHostAuthStatus } from '../../control-server/code-hosts.js';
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
  /** One authenticated request to api.github.com; `path` is relative to the API root, `scope` the account it acts on. */
  async send(path: string, method: string, body: unknown, scope = pathScope(path)): Promise<Response> {
    const credential = await this.credential(scope);
    const response = await this.request(`https://api.github.com/${path}`, {
      method, signal: AbortSignal.timeout(30_000), headers: { authorization: `Bearer ${credential.token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'aiws-control' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status === 401) {
      // A refused installation token is minted again; a rejected gh token is read again after the user re-authorizes.
      if (credential.installation !== undefined) this.app?.forget(credential.installation);
      else if (this.source === 'gh') this.resetCredential();
    }
    return response;
  }
  /** JSON of a REST call; a failed status or GraphQL errors become a ControlError. */
  async api<T = any>(path: string, method = 'GET', body?: unknown, scope = pathScope(path)): Promise<T> {
    const response = await this.send(path, method, body, scope);
    if (response.status >= 500) throw new GitHubUnavailable(`GitHub is unavailable (${response.status}).`, 502);
    const raw = await response.text();
    let value: any;
    try { value = raw ? JSON.parse(raw) : undefined; } catch { throw new ControlError(`GitHub geçersiz yanıt verdi (${response.status}).`, 502); }
    if (!response.ok || value?.errors?.length) throw new ControlError(`GitHub: ${value?.errors?.map((error: any) => error.message).join('; ') ?? value?.message ?? response.status}`, 502);
    return value as T;
  }
  /** A GraphQL call acting on the account `scope` (the owner of the repository or board it reads or changes). */
  async graphql(query: string, variables: Record<string, unknown>, scope: string): Promise<any> { return (await this.api('graphql', 'POST', { query, variables }, scope)).data; }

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

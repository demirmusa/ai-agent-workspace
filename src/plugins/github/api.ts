import { ghAuthToken } from '../../shared/github/gh-token.js';
import { MissingRemote, RemoteUnavailable, type CodeHostAuthStatus } from '../../control-server/code-hosts.js';
import { gitAsync, gitAuthFor, type GitAuthResolver, type GitCredentials } from '../../control-server/git.js';
import { ControlError, type ProjectConnection, type TaskStatus } from '../../control-server/types.js';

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
export interface GitHubAuthStatus extends CodeHostAuthStatus { source: 'service' | 'environment' | 'gh' | null }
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

export class GitHubApi {
  protected source: GitHubAuthStatus['source'];
  /** The token configured for the service (AIWS_GITHUB_TOKEN); `token` may later hold one read from the environment or gh. */
  private readonly serviceToken: string | undefined;
  constructor(private token?: string, private readonly request: typeof fetch = fetch) { this.source = token ? 'service' : null; this.serviceToken = token || undefined; }

  /**
   * Credentials for Git over HTTPS to github.com: the token configured for the service. Without it (a desktop with gh or
   * its own credential helper) Git authenticates as it always has.
   */
  gitCredentials(): GitCredentials | undefined { return this.serviceToken ? { username: 'x-access-token', password: this.serviceToken } : undefined; }
  /** gitCredentials for a github.com remote URL, for the Git commands the plugin runs itself (git.ts remoteGit). */
  readonly gitAuth: GitAuthResolver = async (url) => githubRepositoryFromRemote(url) ? gitAuthFor(url, this.gitCredentials()) : undefined;

  private async credential(): Promise<string> {
    if (!this.token) {
      this.token = GITHUB_TOKEN_ENV.map((name) => process.env[name]).find((value) => value !== undefined);
      this.source = this.token ? 'environment' : null;
      if (!this.token) {
        this.token = await ghAuthToken(); this.source = this.token ? 'gh' : null;
        if (!this.token) throw new ControlError('GitHub bağlantısı için AIWS_GITHUB_TOKEN ayarlayın veya gh auth login çalıştırın.', 503);
      }
    }
    return this.token;
  }
  /** Forget a cached gh token, for example after `gh auth refresh` replaced it. Explicit service tokens stay. */
  resetCredential(): void { if (this.source !== 'service') { this.token = undefined; this.source = null; } }
  /** One authenticated request to api.github.com; `path` is relative to the API root. */
  async send(path: string, method: string, body: unknown): Promise<Response> {
    const token = await this.credential();
    const response = await this.request(`https://api.github.com/${path}`, {
      method, signal: AbortSignal.timeout(30_000), headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'aiws-control' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // A rejected gh token is read again next time, after the user re-authorizes.
    if (response.status === 401 && this.source === 'gh') this.resetCredential();
    return response;
  }
  /** JSON of a REST call; a failed status or GraphQL errors become a ControlError. */
  async api<T = any>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await this.send(path, method, body);
    if (response.status >= 500) throw new GitHubUnavailable(`GitHub is unavailable (${response.status}).`, 502);
    const raw = await response.text();
    let value: any;
    try { value = raw ? JSON.parse(raw) : undefined; } catch { throw new ControlError(`GitHub geçersiz yanıt verdi (${response.status}).`, 502); }
    if (!response.ok || value?.errors?.length) throw new ControlError(`GitHub: ${value?.errors?.map((error: any) => error.message).join('; ') ?? value?.message ?? response.status}`, 502);
    return value as T;
  }
  async graphql(query: string, variables: Record<string, unknown>): Promise<any> { return (await this.api('graphql', 'POST', { query, variables })).data; }

  async authStatus(): Promise<GitHubAuthStatus> {
    if (this.source === 'gh') this.resetCredential();
    try { await this.credential(); } catch (error) { return { authenticated: false, source: null, scopes: null, missing: [...REQUIRED_SCOPES], message: (error as Error).message }; }
    const response = await this.send('user', 'GET', undefined);
    const value = await response.json().catch(() => undefined) as { login?: string; message?: string } | undefined;
    if (!response.ok) return { authenticated: false, source: this.source, scopes: null, missing: [...REQUIRED_SCOPES], message: `GitHub: ${value?.message ?? response.status}` };
    // Fine-grained tokens and GitHub Apps do not report OAuth scopes; their permissions are checked per request.
    const header = response.headers.get('x-oauth-scopes');
    const scopes = header === null ? null : header.split(',').map((scope) => scope.trim()).filter(Boolean);
    const missing = scopes ? REQUIRED_SCOPES.filter((scope) => !scopes.includes(scope)) : [];
    return { authenticated: true, source: this.source, ...(value?.login ? { login: value.login } : {}), scopes, missing };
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

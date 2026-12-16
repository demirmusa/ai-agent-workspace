import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ControlError } from '../../control-server/types.js';

/**
 * GitHub App authentication: AIWS acts as the app's bot instead of a person, with a separate rate limit per installation.
 * The service signs a short JWT with the app's private key, finds the installation of the account (organization or user)
 * that owns a repository, and exchanges the JWT for that installation's access token. Tokens live about an hour; they are
 * kept in memory only and minted again shortly before they expire. Neither the key nor a token is written anywhere.
 */
export const GITHUB_APP_ENV = {
  id: 'AIWS_GITHUB_APP_ID',
  privateKeyFile: 'AIWS_GITHUB_APP_PRIVATE_KEY_FILE',
  privateKey: 'AIWS_GITHUB_APP_PRIVATE_KEY',
  installations: 'AIWS_GITHUB_APP_INSTALLATIONS',
} as const;
const API = 'https://api.github.com';
/** The JWT is dated this far back, so a service clock that runs ahead of GitHub's is still accepted. */
export const JWT_CLOCK_SKEW = 60_000;
/** GitHub refuses JWTs that live longer than ten minutes; with the backdating above this stays under it. */
const JWT_LIFETIME = 9 * 60_000;
/** An installation token is minted again when less than this is left (tokens live 60 minutes). */
export const TOKEN_REFRESH_MARGIN = 5 * 60_000;
/** An account the app was not found on is looked up again at most this often. */
const INSTALLATIONS_RETRY = 60_000;
/** The installation list is read again after this long, so new installations and removed ones are seen. */
const INSTALLATIONS_MAX_AGE = 10 * 60_000;
/** After GitHub fails to list the installations, the next attempt waits this long, doubling up to the maximum. */
export const INSTALLATIONS_BACKOFF = 30_000;
const INSTALLATIONS_BACKOFF_MAX = 5 * 60_000;

export interface GitHubAppSettings {
  /** The app's ID or client ID, the JWT issuer. */
  appId: string;
  privateKey: KeyObject;
  /** The accounts (lowercase login) the app may act for, with their installation ID when it is given; absent: every account the app is installed on. */
  installations?: Map<string, number | null>;
}
export interface GitHubAppInstallation { id: number; account: string; accountType: 'User' | 'Organization' | string; repositories: 'all' | 'selected' | string }
/** An installation access token with what it may do; `expiresAt` is an ISO time. */
export interface InstallationToken { token: string; expiresAt: string; installation: number; permissions: Record<string, string> }

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
/** An environment value without surrounding whitespace; empty counts as unset. */
export const blank = (value: string | undefined): string | undefined => value?.trim() || undefined;

/**
 * The app the environment configures, or undefined when none is. A wrong configuration throws a ControlError that never
 * contains the key. A key given in the environment is removed from it once read, so no child process (agents,
 * terminals, Git) inherits it; prefer the file, which a container platform mounts as a secret.
 */
export function githubAppSettings(env: NodeJS.ProcessEnv = process.env): GitHubAppSettings | undefined {
  const appId = blank(env[GITHUB_APP_ENV.id]), file = blank(env[GITHUB_APP_ENV.privateKeyFile]), inline = blank(env[GITHUB_APP_ENV.privateKey]);
  delete env[GITHUB_APP_ENV.privateKey];
  if (!appId && !file && !inline) return undefined;
  if (!appId) throw new ControlError(`${GITHUB_APP_ENV.id} is required for GitHub App authentication.`);
  if (!/^(?:\d+|Iv[\w.-]+)$/.test(appId)) throw new ControlError(`${GITHUB_APP_ENV.id} must be the app's numeric ID or its client ID.`);
  if (!file && !inline) throw new ControlError(`Set ${GITHUB_APP_ENV.privateKeyFile} (or ${GITHUB_APP_ENV.privateKey}) to the GitHub App's private key.`);
  let pem: string;
  if (file) {
    try { pem = readFileSync(file, 'utf8'); } catch (error) { throw new ControlError(`${GITHUB_APP_ENV.privateKeyFile} could not be read (${(error as NodeJS.ErrnoException).code ?? 'error'}).`); }
  } else pem = inline!.replace(/\\n/g, '\n');
  let privateKey: KeyObject;
  // The crypto error is left out: the message must never quote any part of the key.
  try { privateKey = createPrivateKey(pem); } catch { throw new ControlError('The GitHub App private key is not a PEM private key.'); }
  if (privateKey.asymmetricKeyType !== 'rsa') throw new ControlError('The GitHub App private key must be an RSA key.');
  const listed = blank(env[GITHUB_APP_ENV.installations]);
  return { appId, privateKey, ...(listed ? { installations: parseInstallations(listed) } : {}) };
}

/** `acme, octo-org=1234`: the accounts the app acts for, optionally with the installation ID. */
export function parseInstallations(value: string): Map<string, number | null> {
  const result = new Map<string, number | null>();
  for (const entry of value.split(/[,\s]+/).filter(Boolean)) {
    const [login, id, extra] = entry.split('=');
    if (extra !== undefined || !login || !LOGIN.test(login) || (id !== undefined && !/^\d{1,15}$/.test(id))) throw new ControlError(`${GITHUB_APP_ENV.installations} lists accounts as login or login=installationId, separated by commas; "${entry}" is neither.`);
    result.set(login.toLowerCase(), id === undefined ? null : Number(id));
  }
  return result;
}

const base64url = (value: unknown): string => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

export class GitHubApp {
  private jwtCache: { value: string; expiresAt: number } | undefined;
  private readonly tokens = new Map<number, InstallationToken>();
  /** Tokens replaced or forgotten before they expired: GitHub still accepts them, so they stay redacted until then. */
  private retired: InstallationToken[] = [];
  private readonly minting = new Map<number, Promise<InstallationToken>>();
  private listed: { at: number; byAccount: Map<string, GitHubAppInstallation> } | undefined;
  private listing: Promise<Map<string, GitHubAppInstallation>> | undefined;
  /** The last failure to list the installations: no new attempt before `until`. */
  private listFailure: { error: unknown; until: number; delay: number } | undefined;

  constructor(private readonly settings: GitHubAppSettings, private readonly request: typeof fetch = fetch, private readonly now: () => number = () => Date.now()) {}

  /** The app's JWT (RS256), reused until a minute before it expires. */
  jwt(): string {
    const now = this.now();
    if (this.jwtCache && this.jwtCache.expiresAt - now > 60_000) return this.jwtCache.value;
    const issuedAt = Math.floor((now - JWT_CLOCK_SKEW) / 1000), expiresAt = Math.floor((now + JWT_LIFETIME) / 1000);
    const unsigned = `${base64url({ alg: 'RS256', typ: 'JWT' })}.${base64url({ iat: issuedAt, exp: expiresAt, iss: /^\d+$/.test(this.settings.appId) ? Number(this.settings.appId) : this.settings.appId })}`;
    const value = `${unsigned}.${sign('sha256', Buffer.from(unsigned), this.settings.privateKey).toString('base64url')}`;
    this.jwtCache = { value, expiresAt: expiresAt * 1000 };
    return value;
  }

  /** One request authenticated as the app itself (JWT); `path` is relative to the API root. */
  private async asApp<T>(path: string, method = 'GET'): Promise<{ status: number; value: T | undefined }> {
    const response = await this.request(`${API}/${path}`, { method, signal: AbortSignal.timeout(30_000), headers: { authorization: `Bearer ${this.jwt()}`, accept: 'application/vnd.github+json', 'user-agent': 'aiws-control' } });
    const value = await response.json().catch(() => undefined) as T | undefined;
    if (response.status >= 500) throw new ControlError(`GitHub is unavailable (${response.status}).`, 502);
    if (response.status === 401) throw new ControlError(`GitHub refused the app's credentials: ${(value as { message?: string } | undefined)?.message ?? 401}. Check ${GITHUB_APP_ENV.id}, the private key and the clock of this computer.`, 502);
    return { status: response.status, value };
  }

  /** The app's name and slug, and every installation (account) it has. */
  async describe(): Promise<{ name: string; slug: string; installations: GitHubAppInstallation[] }> {
    const { status, value } = await this.asApp<{ name?: string; slug?: string; message?: string }>('app');
    if (status !== 200 || !value?.slug) throw new ControlError(`GitHub: ${value?.message ?? status}`, 502);
    await this.list(true);
    return { name: String(value.name ?? value.slug), slug: value.slug, installations: await this.installations() };
  }

  /** The installations AIWS may act through: every one of the app, or those AIWS_GITHUB_APP_INSTALLATIONS lists. */
  async installations(): Promise<GitHubAppInstallation[]> {
    const installations = [...(await this.list()).values()];
    return this.settings.installations ? installations.filter((entry) => this.settings.installations!.has(entry.account.toLowerCase())) : installations;
  }

  /** Every installation of the app by lowercase account login; read once and again when it is old or `fresh` is asked for. */
  private async list(fresh = false): Promise<Map<string, GitHubAppInstallation>> {
    if (!fresh && this.listed && this.now() - this.listed.at < INSTALLATIONS_MAX_AGE) return this.listed.byAccount;
    this.listing ??= (async () => {
      const byAccount = new Map<string, GitHubAppInstallation>();
      for (let page = 1; page <= 100; page++) {
        const { status, value } = await this.asApp<any[]>(`app/installations?per_page=100&page=${page}`);
        if (status !== 200 || !Array.isArray(value)) throw new ControlError(`GitHub did not list the app's installations (${status}).`, 502);
        for (const entry of value) if (Number.isSafeInteger(entry?.id) && typeof entry.account?.login === 'string' && !entry.suspended_at)
          byAccount.set(entry.account.login.toLowerCase(), { id: entry.id, account: entry.account.login, accountType: String(entry.account.type ?? ''), repositories: String(entry.repository_selection ?? '') });
        if (value.length < 100) break;
      }
      this.listed = { at: this.now(), byAccount };
      this.listFailure = undefined;
      return byAccount;
    })().finally(() => { this.listing = undefined; });
    return this.listing;
  }

  /**
   * The installation list for choosing an installation. When GitHub fails to list it, the last list read stays in use
   * and the next attempt backs off (INSTALLATIONS_BACKOFF, doubling), so a short outage does not stop calls for accounts
   * a personal token serves. With no list read yet the failure is thrown: whether the app acts for an account is unknown.
   */
  private async known(fresh = false): Promise<Map<string, GitHubAppInstallation>> {
    if (this.listFailure && this.now() < this.listFailure.until) { if (this.listed) return this.listed.byAccount; throw this.listFailure.error; }
    try { return await this.list(fresh); }
    catch (error) {
      const delay = this.listFailure ? Math.min(this.listFailure.delay * 2, INSTALLATIONS_BACKOFF_MAX) : INSTALLATIONS_BACKOFF;
      this.listFailure = { error, until: this.now() + delay, delay };
      if (this.listed) return this.listed.byAccount;
      throw error;
    }
  }

  /**
   * The installation that acts for `account` (the owner of a repository, organization or user), or undefined when the
   * app may not act there: it is not installed on the account, or AIWS_GITHUB_APP_INSTALLATIONS leaves the account out.
   * While the installations cannot be listed, an account AIWS_GITHUB_APP_INSTALLATIONS names without an ID and missing
   * from the last list fails closed instead of falling back to a personal token.
   */
  async installation(account: string): Promise<number | undefined> {
    const key = account.toLowerCase();
    if (this.settings.installations) {
      if (!this.settings.installations.has(key)) return undefined;
      const id = this.settings.installations.get(key);
      if (id) return id;
    }
    let found = (await this.known()).get(key);
    if (!found && this.listed && this.now() - this.listed.at >= INSTALLATIONS_RETRY) found = (await this.known(true)).get(key);
    if (!found && this.listFailure && this.settings.installations) throw this.listFailure.error;
    return found?.id;
  }

  /**
   * An account the app acts for (lowercase login), for a call that reads public data and acts on no account, such as
   * looking a user up; undefined when it acts for none.
   */
  async anyAccount(): Promise<string | undefined> {
    const configured = this.settings.installations;
    for (const [account, id] of configured ?? []) if (id) return account;
    const listed = [...(await this.known()).keys()];
    return configured ? listed.find((account) => configured.has(account)) : listed[0];
  }

  /** The access token of the installation that acts for `account`, minted when there is none or it expires soon; undefined where the app may not act. */
  async token(account: string): Promise<InstallationToken | undefined> {
    const installation = await this.installation(account);
    if (installation === undefined) return undefined;
    const cached = this.tokens.get(installation);
    if (cached && Date.parse(cached.expiresAt) - this.now() > TOKEN_REFRESH_MARGIN) return cached;
    let pending = this.minting.get(installation);
    if (!pending) {
      pending = this.mint(installation).finally(() => this.minting.delete(installation));
      this.minting.set(installation, pending);
    }
    return pending;
  }

  private async mint(installation: number): Promise<InstallationToken> {
    const { status, value } = await this.asApp<{ token?: string; expires_at?: string; permissions?: Record<string, string>; message?: string }>(`app/installations/${installation}/access_tokens`, 'POST');
    if (status !== 201 || typeof value?.token !== 'string' || typeof value.expires_at !== 'string' || Number.isNaN(Date.parse(value.expires_at))) {
      // A removed or suspended installation is looked up again next time.
      if (status === 404 || status === 403) this.relist();
      throw new ControlError(`GitHub did not give an access token for app installation ${installation}: ${value?.message ?? status}`, 502);
    }
    const token: InstallationToken = { token: value.token, expiresAt: new Date(Date.parse(value.expires_at)).toISOString(), installation, permissions: { ...value.permissions } };
    this.retire(installation);
    this.tokens.set(installation, token);
    return token;
  }
  /** Moves the installation's current token, if any, to the retired ones. */
  private retire(installation: number): void {
    const previous = this.tokens.get(installation);
    if (previous) { this.retired.push(previous); this.tokens.delete(installation); }
  }
  /** The installation list is read again on next use; the one held stays the fallback while GitHub cannot list it. */
  private relist(): void { if (this.listed) this.listed = { ...this.listed, at: Number.NEGATIVE_INFINITY }; }

  /** Drops a token GitHub refused (the installation was suspended or its permissions changed), so the next call mints a new one. */
  forget(installation: number): void { this.retire(installation); this.relist(); }
  /** A webhook reported that installations changed (added, removed, suspended, repositories or permissions changed): the list is read again on next use, and a named installation gets a new token. */
  installationsChanged(installation?: number): void { if (installation === undefined) this.relist(); else this.forget(installation); }
  /** Every token GitHub may still accept: the ones in use and replaced ones until they expire, so logs and the journal can redact them. */
  secrets(): string[] {
    const now = this.now();
    this.retired = this.retired.filter((entry) => Date.parse(entry.expiresAt) > now);
    return [...this.tokens.values(), ...this.retired].map((entry) => entry.token);
  }
}

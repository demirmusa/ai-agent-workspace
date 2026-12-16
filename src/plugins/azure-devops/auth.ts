import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { GitCredentials } from '../../control-server/git.js';
import { ControlError } from '../../control-server/types.js';

/**
 * Azure DevOps credentials: a personal access token, a Microsoft Entra ID service principal (client secret or a
 * federated workload identity token) or, on a desktop, the Azure CLI login. Entra access tokens are kept in memory only
 * and minted again shortly before they expire; inline secrets are removed from the environment once read, so no child
 * process (agents, terminals, Git) inherits them. Nothing here is written anywhere.
 */
export const AZURE_DEVOPS_ENV = {
  token: 'AIWS_AZURE_DEVOPS_TOKEN',
  tokenFile: 'AIWS_AZURE_DEVOPS_TOKEN_FILE',
  tenant: 'AIWS_AZURE_DEVOPS_TENANT_ID',
  client: 'AIWS_AZURE_DEVOPS_CLIENT_ID',
  clientSecret: 'AIWS_AZURE_DEVOPS_CLIENT_SECRET',
  clientSecretFile: 'AIWS_AZURE_DEVOPS_CLIENT_SECRET_FILE',
  /** Standard Azure workload identity variables (the AKS webhook injects them). */
  federatedTokenFile: 'AZURE_FEDERATED_TOKEN_FILE',
  azureClient: 'AZURE_CLIENT_ID',
  azureTenant: 'AZURE_TENANT_ID',
  authorityHost: 'AZURE_AUTHORITY_HOST',
  /** The organization status checks and account lookups use when no connected project names one. */
  organization: 'AIWS_AZURE_DEVOPS_ORGANIZATION',
  /** Azure DevOps Server, or a test: the URL organizations (collections) are under; default https://dev.azure.com. */
  url: 'AIWS_AZURE_DEVOPS_URL',
} as const;
/** The Azure DevOps resource (application id) Entra ID issues tokens for. */
export const AZURE_DEVOPS_RESOURCE = '499b84ac-1321-427f-aa17-267ca6975798';
const DEFAULT_AUTHORITY = 'https://login.microsoftonline.com';
/** A token is minted again when less than this is left. */
export const TOKEN_REFRESH_MARGIN = 5 * 60_000;
/** Git asks for the username; Azure Repos ignores it for tokens. */
const GIT_USERNAME = 'aiws';

export type AzureCredentialSource = 'pat' | 'service-principal' | 'workload-identity' | 'azure-cli';
/** What the environment configures; secrets are read already, files of federated tokens are read for every token. */
export type AzureCredentialSettings =
  | { kind: 'pat'; token: string }
  | { kind: 'service-principal'; tenant: string; client: string; secret: string; authority: string }
  | { kind: 'workload-identity'; tenant: string; client: string; tokenFile: string; authority: string }
  | { kind: 'azure-cli' };
/** One credential for a request: the Authorization header value and, for Git, a password. */
export interface AzureCredential { authorization: string; password: string; source: AzureCredentialSource; expiresAt?: string }

/** An environment value without surrounding whitespace; empty counts as unset. */
export const blank = (value: string | undefined): string | undefined => value?.trim() || undefined;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TENANT = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9.-]{1,253})$/i;

/** A secret from `<name>_FILE` (preferred) or `<name>`; the inline value is removed from the environment once read. The error never quotes the secret. */
export function readSecret(env: NodeJS.ProcessEnv, inlineName: string, fileName: string): string | undefined {
  const file = blank(env[fileName]), inline = blank(env[inlineName]);
  delete env[inlineName];
  if (file) {
    try { return blank(readFileSync(file, 'utf8')) ?? (() => { throw new ControlError(`${fileName} names an empty file.`); })(); }
    catch (error) { if (error instanceof ControlError) throw error; throw new ControlError(`${fileName} could not be read (${(error as NodeJS.ErrnoException).code ?? 'error'}).`); }
  }
  return inline;
}

/**
 * The credential the environment configures, first configured wins: a personal access token, a service principal with a
 * client secret, a workload identity (federated token file); else the Azure CLI login. A wrong configuration throws a
 * ControlError that never contains a secret.
 */
export function azureCredentialSettings(env: NodeJS.ProcessEnv = process.env): AzureCredentialSettings {
  const token = readSecret(env, AZURE_DEVOPS_ENV.token, AZURE_DEVOPS_ENV.tokenFile);
  const secret = readSecret(env, AZURE_DEVOPS_ENV.clientSecret, AZURE_DEVOPS_ENV.clientSecretFile);
  if (token) return { kind: 'pat', token };
  const authority = (blank(env[AZURE_DEVOPS_ENV.authorityHost]) ?? DEFAULT_AUTHORITY).replace(/\/+$/, '');
  if (!/^https:\/\/[^/\s]+$|^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(authority)) throw new ControlError(`${AZURE_DEVOPS_ENV.authorityHost} must be an https:// address such as ${DEFAULT_AUTHORITY}.`);
  const tenant = blank(env[AZURE_DEVOPS_ENV.tenant]) ?? blank(env[AZURE_DEVOPS_ENV.azureTenant]);
  const client = blank(env[AZURE_DEVOPS_ENV.client]) ?? blank(env[AZURE_DEVOPS_ENV.azureClient]);
  const tokenFile = blank(env[AZURE_DEVOPS_ENV.federatedTokenFile]);
  if (!secret && !tokenFile) return { kind: 'azure-cli' };
  if (!tenant || !TENANT.test(tenant)) throw new ControlError(`Set ${AZURE_DEVOPS_ENV.tenant} (or ${AZURE_DEVOPS_ENV.azureTenant}) to the Microsoft Entra tenant id.`);
  if (!client || !GUID.test(client)) throw new ControlError(`Set ${AZURE_DEVOPS_ENV.client} (or ${AZURE_DEVOPS_ENV.azureClient}) to the application (client) id of the service principal.`);
  if (secret) return { kind: 'service-principal', tenant, client, secret, authority };
  return { kind: 'workload-identity', tenant, client, tokenFile: tokenFile!, authority };
}

/** Runs `az account get-access-token`; injectable for tests. Resolves with its standard output. */
export type AzureCli = (args: string[]) => Promise<string>;
const runAzureCli: AzureCli = (args) => new Promise((done, fail) => {
  // az is a .cmd script on Windows; the arguments are fixed, nothing from outside reaches the shell.
  const child = spawn('az', args, { windowsHide: true, shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  child.once('error', () => fail(new ControlError('The Azure CLI (az) is not installed.', 503)));
  child.once('close', (code) => code === 0 ? done(output) : fail(new ControlError('The Azure CLI has no login. Run az login, or configure an Azure DevOps token for the service.', 503)));
});

/** Hands out the credential of the configured source, minting Entra tokens when needed. */
export class AzureCredentials {
  private cached: { token: string; expiresAt: number } | undefined;
  private minting: Promise<{ token: string; expiresAt: number }> | undefined;
  constructor(readonly settings: AzureCredentialSettings | Error, private readonly request: typeof fetch = fetch, private readonly azureCli: AzureCli = runAzureCli) {}

  get source(): AzureCredentialSource | null { return this.settings instanceof Error ? null : this.settings.kind; }
  /** Whether Git gets these credentials: only ones configured for the service, never a desktop's Azure CLI login. */
  forGit(): boolean { return !(this.settings instanceof Error) && this.settings.kind !== 'azure-cli'; }

  async credential(): Promise<AzureCredential> {
    const settings = this.settings;
    if (settings instanceof Error) throw new ControlError(`Azure DevOps: ${settings.message}`, 503);
    if (settings.kind === 'pat') return { authorization: `Basic ${Buffer.from(`:${settings.token}`).toString('base64')}`, password: settings.token, source: 'pat' };
    const token = await this.accessToken();
    return { authorization: `Bearer ${token.token}`, password: token.token, source: settings.kind, expiresAt: new Date(token.expiresAt).toISOString() };
  }
  async gitCredentials(): Promise<GitCredentials | undefined> {
    if (!this.forGit()) return undefined;
    const credential = await this.credential();
    return { username: GIT_USERNAME, password: credential.password, ...(credential.expiresAt ? { expiresAt: credential.expiresAt } : {}) };
  }
  /** A refused token is minted again on the next call. */
  forget(): void { this.cached = undefined; }
  /** Secret values held now: the PAT, the client secret and the current access token. */
  secrets(): string[] {
    const settings = this.settings, held: string[] = [];
    if (!(settings instanceof Error)) { if (settings.kind === 'pat') held.push(settings.token); if (settings.kind === 'service-principal') held.push(settings.secret); }
    if (this.cached) held.push(this.cached.token);
    return held;
  }

  private async accessToken(): Promise<{ token: string; expiresAt: number }> {
    if (this.cached && this.cached.expiresAt - Date.now() > TOKEN_REFRESH_MARGIN) return this.cached;
    this.minting ??= this.mint().then((token) => { this.cached = token; return token; }).finally(() => { this.minting = undefined; });
    return this.minting;
  }
  private async mint(): Promise<{ token: string; expiresAt: number }> {
    const settings = this.settings as Exclude<AzureCredentialSettings, { kind: 'pat' }>;
    if (settings.kind === 'azure-cli') {
      let value: any;
      try { value = JSON.parse(await this.azureCli(['account', 'get-access-token', '--resource', AZURE_DEVOPS_RESOURCE, '--output', 'json'])); } catch (error) { if (error instanceof ControlError) throw error; throw new ControlError('The Azure CLI returned no access token.', 503); }
      const expiresAt = Number.isFinite(Number(value?.expires_on)) ? Number(value.expires_on) * 1_000 : Date.parse(String(value?.expiresOn ?? ''));
      if (typeof value?.accessToken !== 'string' || !value.accessToken) throw new ControlError('The Azure CLI returned no access token.', 503);
      return { token: value.accessToken, expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + 30 * 60_000 };
    }
    const form = new URLSearchParams({ client_id: settings.client, scope: `${AZURE_DEVOPS_RESOURCE}/.default`, grant_type: 'client_credentials' });
    if (settings.kind === 'service-principal') form.set('client_secret', settings.secret);
    else {
      let assertion: string | undefined;
      // The platform rotates the federated token; it is read for every new access token.
      try { assertion = blank(readFileSync(settings.tokenFile, 'utf8')); } catch (error) { throw new ControlError(`${AZURE_DEVOPS_ENV.federatedTokenFile} could not be read (${(error as NodeJS.ErrnoException).code ?? 'error'}).`, 503); }
      if (!assertion) throw new ControlError(`${AZURE_DEVOPS_ENV.federatedTokenFile} is empty.`, 503);
      form.set('client_assertion_type', 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'); form.set('client_assertion', assertion);
    }
    let response: Response;
    try { response = await this.request(`${settings.authority}/${encodeURIComponent(settings.tenant)}/oauth2/v2.0/token`, { method: 'POST', signal: AbortSignal.timeout(30_000), headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() }); }
    catch { throw new ControlError('Microsoft Entra ID could not be reached for an Azure DevOps token.', 503); }
    const value = await response.json().catch(() => undefined) as { access_token?: unknown; expires_in?: unknown; error?: unknown } | undefined;
    // Entra's error description can echo request details; only its error code is reported.
    if (!response.ok || typeof value?.access_token !== 'string') throw new ControlError(`Microsoft Entra ID refused the Azure DevOps token (${typeof value?.error === 'string' ? value.error : response.status}).`, 503);
    const seconds = Number(value.expires_in);
    return { token: value.access_token, expiresAt: Date.now() + (Number.isFinite(seconds) && seconds > 0 ? seconds : 3_600) * 1_000 };
  }
}

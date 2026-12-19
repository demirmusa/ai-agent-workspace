import { spawnSync } from 'node:child_process';
import { accessSync, constants, readFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { isIPv6 } from 'node:net';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { parse } from 'yaml';
import { NodeCommandRunner } from '../../shared/core/command.js';
import { ControlError } from '../types.js';

/** Where the backend connects: a kubeconfig context (else the current one, or the in-cluster account) and a namespace (else the context's, else `default`). */
export interface KubernetesConnection { context?: string; namespace?: string }

/** The API server of the selected context and how to authenticate one request to it. */
export interface KubernetesTarget {
  /** The server URL without a trailing slash; it may carry a path (an API proxy). */
  server: string;
  namespace: string;
  /** `proxy-url` of the cluster: `http(s)://` (CONNECT) or `socks5(h)://`. */
  proxyUrl?: string;
  /** The TLS material and headers of one request; read again every time, so rotated token and certificate files take effect. */
  credentials(): Promise<KubernetesCredentials>;
}
export interface KubernetesCredentials {
  headers: Record<string, string>;
  ca?: Buffer;
  cert?: Buffer | string;
  key?: Buffer | string;
  /** `false` with `insecure-skip-tls-verify`. */
  rejectUnauthorized?: boolean;
  servername?: string;
}

/** Fields a kubeconfig may leave out are `undefined`. */
type Maybe<T> = T | undefined;
interface Cluster { name: string; server: string; caData?: Maybe<string>; caFile?: Maybe<string>; skipTLSVerify: boolean; tlsServerName?: Maybe<string>; proxyUrl?: Maybe<string> }
interface ExecConfig { command?: string; args?: string[]; env?: Array<{ name: string; value: string }> | null }
interface User {
  name: string; token?: Maybe<string>; tokenFile?: Maybe<string>; username?: Maybe<string>; password?: Maybe<string>; impersonateUser?: Maybe<string>;
  certData?: Maybe<string>; certFile?: Maybe<string>; keyData?: Maybe<string>; keyFile?: Maybe<string>;
  exec?: Maybe<ExecConfig>; authProvider?: Maybe<{ name?: string; config?: Record<string, string> & { exec?: ExecConfig } }>;
}
interface ExecCredentialStatus { token?: string; clientCertificateData?: string; clientKeyData?: string; expirationTimestamp?: string }
interface Context { name: string; cluster: string; user?: Maybe<string>; namespace?: Maybe<string> }
/** The parts of a kubeconfig the backend reads, as kubectl reads them. */
export interface KubeConfig { clusters: Cluster[]; users: User[]; contexts: Context[]; currentContext?: string }

const SERVICE_ACCOUNT = '/var/run/secrets/kubernetes.io/serviceaccount';
/** How long a token file (a user's `token-file`, the service account's token) is used before it is read again: a projected service account token rotates. */
const TOKEN_FILE_REFRESH_MS = 60_000;

const exists = (path: string, mode?: number): boolean => { try { accessSync(path, mode); return true; } catch { return false; } };
const absolute = (root: string, file: string | undefined): string | undefined => file && !isAbsolute(file) ? join(root, file) : file;
const fileOrData = (file: string | undefined, data: string | undefined): Buffer | undefined => file ? readFileSync(file) : data ? Buffer.from(data, 'base64') : undefined;

/** Parses a kubeconfig; relative certificate paths are taken from `directory`, the file's folder. */
export function parseKubeConfig(text: string, directory?: string): KubeConfig {
  const document = (parse(text) ?? {}) as Record<string, unknown>;
  const list = (key: string): Array<Record<string, any>> => Array.isArray(document[key]) ? document[key] as Array<Record<string, any>> : [];
  const root = directory ?? '';
  const clusters = list('clusters').map((item, index): Cluster => {
    if (!item.name) throw new Error(`clusters[${index}].name is missing`);
    if (!item.cluster) throw new Error(`clusters[${index}].cluster is missing`);
    if (!item.cluster.server) throw new Error(`clusters[${index}].cluster.server is missing`);
    const cluster = item.cluster as Record<string, any>;
    return { name: item.name, server: String(cluster.server).replace(/\/$/, ''), caData: cluster['certificate-authority-data'], caFile: absolute(root, cluster['certificate-authority']),
      skipTLSVerify: cluster['insecure-skip-tls-verify'] === true, tlsServerName: cluster['tls-server-name'], proxyUrl: cluster['proxy-url'] };
  });
  const users = list('users').map((item, index): User => {
    if (!item.name) throw new Error(`users[${index}].name is missing`);
    const user = (item.user ?? {}) as Record<string, any>;
    return { name: item.name, authProvider: user['auth-provider'], exec: user.exec, impersonateUser: user.as, username: user.username, password: user.password,
      certData: user['client-certificate-data'], certFile: absolute(root, user['client-certificate']), keyData: user['client-key-data'], keyFile: absolute(root, user['client-key']),
      token: user.token, tokenFile: absolute(root, user['token-file']) };
  });
  const contexts = list('contexts').map((item, index): Context => {
    if (!item.name) throw new Error(`contexts[${index}].name is missing`);
    if (!item.context) throw new Error(`contexts[${index}].context is missing`);
    if (!item.context.cluster) throw new Error(`contexts[${index}].context.cluster is missing`);
    return { name: item.name, cluster: item.context.cluster, user: item.context.user || undefined, namespace: item.context.namespace || undefined };
  });
  const currentContext = document['current-context'];
  return { clusters, users, contexts, ...(typeof currentContext === 'string' && currentContext ? { currentContext } : {}) };
}

/** Adds the entries of `next` (a later KUBECONFIG file) to `config`; its current context, if any, becomes the current one. */
function merge(config: KubeConfig, next: KubeConfig): void {
  if (next.currentContext) config.currentContext = next.currentContext;
  for (const [key, label] of [['clusters', 'cluster'], ['users', 'user'], ['contexts', 'context']] as const) {
    for (const item of next[key]) {
      if ((config[key] as Array<{ name: string }>).some((existing) => existing.name === item.name)) throw new Error(`Duplicate ${label}: ${item.name}`);
      (config[key] as Array<{ name: string }>).push(item);
    }
  }
}

/** The home folder whose `.kube/config` is read, found the way kubectl finds it (on Windows: HOME, HOMEDRIVE+HOMEPATH, USERPROFILE). */
export function kubeHome(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== 'win32') return env.HOME && exists(env.HOME) ? env.HOME : undefined;
  const homeDrive = env.HOMEDRIVE && env.HOMEPATH ? join(env.HOMEDRIVE, env.HOMEPATH) : '';
  const unique = (values: string[]): string[] => [...new Set(values.filter(Boolean))];
  const byHomeDrive = unique([env.HOME ?? '', homeDrive, env.USERPROFILE ?? '']), byProfile = unique([env.HOME ?? '', env.USERPROFILE ?? '', homeDrive]);
  return byHomeDrive.find((dir) => exists(join(dir, '.kube', 'config'))) ?? byProfile.find((dir) => exists(dir, constants.W_OK)) ?? byProfile.find((dir) => exists(dir)) ?? byProfile[0];
}

/** The pod's service account (mounted at `account`): the API server from KUBERNETES_SERVICE_HOST/PORT, its CA, token file and namespace. */
function inCluster(env: NodeJS.ProcessEnv, account: string): KubeConfig {
  const host = env.KUBERNETES_SERVICE_HOST, port = env.KUBERNETES_SERVICE_PORT;
  const scheme = port === '80' || port === '8080' || port === '8001' ? 'http' : 'https';
  const namespaceFile = join(account, 'namespace');
  return {
    clusters: [{ name: 'inCluster', server: `${scheme}://${host && isIPv6(host) ? `[${host}]` : host}:${port}`, caFile: join(account, 'ca.crt'), skipTLSVerify: false }],
    users: [{ name: 'inClusterUser', tokenFile: join(account, 'token') }],
    contexts: [{ name: 'inClusterContext', cluster: 'inCluster', user: 'inClusterUser', ...(exists(namespaceFile) ? { namespace: readFileSync(namespaceFile, 'utf8') } : {}) }],
    currentContext: 'inClusterContext',
  };
}

/** On Windows without a kubeconfig of its own: the one of the default WSL distribution, if any. */
function wslKubeConfig(): KubeConfig | undefined {
  const run = (args: string[]) => { try { return spawnSync('wsl.exe', args, { windowsHide: true }); } catch { return undefined; } };
  const variable = run(['bash', '-c', 'printenv KUBECONFIG']);
  if (variable?.status === 0 && variable.stdout.length > 0) {
    const file = run(['cat', variable.stdout.toString('utf8').trim()]);
    if (file?.status === 0) return parseKubeConfig(file.stdout.toString('utf8'));
  }
  const file = run(['cat', '~/.kube/config']);
  if (file?.status !== 0) return undefined;
  const folder = run(['wslpath', '-w', '~/.kube']);
  return parseKubeConfig(file.stdout.toString('utf8'), folder?.status === 0 ? folder.stdout.toString('utf8').trim() : undefined);
}

/**
 * The kubeconfig in the order kubectl looks for it: the files of KUBECONFIG (merged),
 * `~/.kube/config`, on Windows the WSL distribution's, inside a pod its service account, else `http://localhost:8080`.
 */
export function loadKubeConfig({ env = process.env, platform = process.platform, serviceAccount = SERVICE_ACCOUNT }: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; serviceAccount?: string } = {}): KubeConfig {
  const fromFile = (file: string): KubeConfig => parseKubeConfig(readFileSync(file, 'utf8'), dirname(file));
  const files = (env.KUBECONFIG ?? '').split(delimiter).filter(Boolean);
  if (files.length) {
    const config = fromFile(files[0]!);
    for (const file of files.slice(1)) merge(config, fromFile(file));
    return config;
  }
  const home = kubeHome(env, platform), file = home ? join(home, '.kube', 'config') : undefined;
  if (file && exists(file)) return fromFile(file);
  const wsl = platform === 'win32' ? wslKubeConfig() : undefined;
  if (wsl) return wsl;
  if (exists(join(serviceAccount, 'token'))) return inCluster(env, serviceAccount);
  return { clusters: [{ name: 'cluster', server: 'http://localhost:8080', skipTLSVerify: false }], users: [{ name: 'user' }], contexts: [{ name: 'loaded-context', cluster: 'cluster', user: 'user' }], currentContext: 'loaded-context' };
}

/** The `exp` claim of a JWT, in seconds; 0 when it has none. */
const jwtExpiry = (token: string): number => {
  try { return Number((JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { exp?: unknown }).exp) || 0; } catch { return 0; }
};

/** POSTs a form or GETs JSON over HTTPS, trusting `ca` when given: the OIDC identity provider. */
function idpRequest(url: string, ca: Buffer | undefined, form?: URLSearchParams): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const body = form?.toString();
    const request = httpsRequest(url, { method: form ? 'POST' : 'GET', ...(ca ? { ca } : {}), timeout: 30_000,
      headers: { accept: 'application/json', ...(body ? { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body) } : {}) } }, (response) => {
      let text = ''; response.setEncoding('utf8');
      response.on('data', (chunk: string) => { text += chunk; });
      response.on('end', () => {
        if ((response.statusCode ?? 0) >= 300) { reject(new Error(`The OIDC identity provider answered ${response.statusCode} to ${url}.`)); return; }
        try { resolve(JSON.parse(text) as Record<string, unknown>); } catch (error) { reject(error as Error); }
      });
    });
    request.on('timeout', () => request.destroy(new Error(`The OIDC identity provider did not answer ${url}.`)));
    request.on('error', reject);
    request.end(body);
  });
}

/** The credentials of one context: its cluster's TLS settings and its user's authentication, with what the user's plugins cache. */
function authenticator(cluster: Cluster, user: User | undefined): () => Promise<KubernetesCredentials> {
  const commands = new NodeCommandRunner();
  let tokenFile: { token: string; readAt: number } | undefined;
  let exec: Promise<ExecCredentialStatus> | undefined, execExpiry: string | undefined;
  let oidcExpiry = 0;
  /** An exec credential plugin (aws, gke-gcloud-auth-plugin, kubelogin...): its ExecCredential is kept until it expires; concurrent requests share one run. */
  const execCredential = (config: ExecConfig): Promise<ExecCredentialStatus> => {
    if (exec && (!execExpiry || Date.parse(execExpiry) > Date.now())) return exec;
    if (!config.command) return Promise.reject(new Error('No command was specified for exec authProvider!'));
    const env = Object.fromEntries((config.env ?? []).map((item) => [item.name, item.value]));
    execExpiry = undefined;
    const value = commands.run(config.command, config.args ?? [], { env }).then(({ stdout }) => {
      const status = (JSON.parse(stdout) as { status?: ExecCredentialStatus }).status ?? {};
      execExpiry = status.expirationTimestamp;
      return status;
    });
    // A failed run is tried again on the next request.
    value.catch(() => { if (exec === value) exec = undefined; });
    exec = value;
    return value;
  };
  /**
   * The id-token of the legacy `oidc` auth provider, refreshed with its refresh token once it expired. Best effort: the
   * token is not verified here (the API server validates it), and a refreshed one stays in memory, not written back to
   * the kubeconfig as kubectl's removed `oidc` plugin did.
   */
  const oidcToken = async (config: Record<string, string>): Promise<string | undefined> => {
    if (!config['id-token']) return undefined;
    oidcExpiry ||= jwtExpiry(config['id-token']);
    if (Date.now() / 1000 <= oidcExpiry) return config['id-token'];
    if (!config['client-id'] || !config['refresh-token'] || !config['idp-issuer-url']) return undefined;
    const ca = fileOrData(config['idp-certificate-authority'], config['idp-certificate-authority-data']);
    const discovery = await idpRequest(`${config['idp-issuer-url'].replace(/\/$/, '')}/.well-known/openid-configuration`, ca);
    if (typeof discovery.token_endpoint !== 'string') throw new Error('The OIDC identity provider names no token endpoint.');
    const answer = await idpRequest(discovery.token_endpoint, ca, new URLSearchParams({ grant_type: 'refresh_token', refresh_token: config['refresh-token'], client_id: config['client-id'] }));
    if (typeof answer.id_token !== 'string') throw new Error('The OIDC identity provider returned no id_token.');
    config['id-token'] = answer.id_token;
    if (typeof answer.refresh_token === 'string') config['refresh-token'] = answer.refresh_token;
    oidcExpiry = jwtExpiry(answer.id_token) || (typeof answer.expires_in === 'number' ? Date.now() / 1000 + answer.expires_in : 0);
    return answer.id_token;
  };
  /** The token in `file`, read again once it is TOKEN_FILE_REFRESH_MS old; surrounding white space is dropped, as kubectl does. */
  const fileToken = (file: string): string => {
    if (!tokenFile || Date.now() - tokenFile.readAt > TOKEN_FILE_REFRESH_MS) tokenFile = { token: readFileSync(file, 'utf8').trim(), readAt: Date.now() };
    return tokenFile.token;
  };
  return async () => {
    const credentials: KubernetesCredentials = { headers: {} }, { headers } = credentials;
    if (cluster.skipTLSVerify) credentials.rejectUnauthorized = false;
    if (cluster.tlsServerName) credentials.servername = cluster.tlsServerName;
    const ca = fileOrData(cluster.caFile, cluster.caData);
    if (ca) credentials.ca = ca;
    if (!user) return credentials;
    const cert = fileOrData(user.certFile, user.certData), key = fileOrData(user.keyFile, user.keyData);
    if (cert) credentials.cert = cert;
    if (key) credentials.key = key;
    if (user.impersonateUser != null) headers['Impersonate-User'] = user.impersonateUser;
    const provider = user.authProvider, execConfig = user.exec ?? provider?.config?.exec;
    if (execConfig) {
      const status = await execCredential(execConfig);
      if (status.clientCertificateData) credentials.cert = status.clientCertificateData;
      if (status.clientKeyData) credentials.key = status.clientKeyData;
      if (status.token) headers.Authorization = `Bearer ${status.token}`;
    } else if (provider?.name === 'oidc' && provider.config) {
      const token = await oidcToken(provider.config);
      if (token) headers.Authorization = `Bearer ${token}`;
    }
    const userToken = user.token || (user.tokenFile ? fileToken(user.tokenFile) : undefined);
    if (userToken) headers.Authorization = `Bearer ${userToken}`;
    if (user.username && !headers.Authorization) headers.Authorization = `Basic ${Buffer.from(`${user.username}:${user.password}`).toString('base64')}`;
    return credentials;
  };
}

/** The target of `connection` in the kubeconfig `config` (by default the one `loadKubeConfig` finds). */
export function kubernetesTarget(connection: KubernetesConnection, config: KubeConfig = loadKubeConfig()): KubernetesTarget {
  const find = <T extends { name: string }>(items: T[], name: string | undefined): T | undefined => name === undefined ? undefined : items.find((item) => item.name === name);
  if (connection.context && !find(config.contexts, connection.context)) throw new ControlError(`The kubeconfig has no context named ${connection.context}.`);
  const context = find(config.contexts, connection.context || config.currentContext);
  const cluster = context && find(config.clusters, context.cluster);
  if (!context || !cluster) throw new ControlError('No Kubernetes cluster is configured: set KUBECONFIG, AIWS_CONTROL_K8S_CONTEXT or run the service inside the cluster.');
  return { server: cluster.server, namespace: connection.namespace || context.namespace || 'default', ...(cluster.proxyUrl ? { proxyUrl: cluster.proxyUrl } : {}),
    credentials: authenticator(cluster, find(config.users, context.user)) };
}

/** Whether the target may be reached: plain HTTP only with `insecure-skip-tls-verify`. */
export function checkTransport(server: string, credentials: KubernetesCredentials): void {
  if (server.startsWith('http:') && credentials.rejectUnauthorized !== false) throw new Error('HTTP protocol is not allowed when skipTLSVerify is not set or false');
}

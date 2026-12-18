import type { IncomingMessage } from 'node:http';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomSecret } from '../../shared/core/hash.js';
import type { CodeHostProvider } from '../code-hosts.js';
import type { TokenGrant } from '../run-tokens.js';
import type { BlockList } from 'node:net';
import { readCookie, requestClient, tokenMatches, type RequestClient } from '../http/request.js';
import { ControlError } from '../types.js';
import { OidcClient, SignInError, type IdTokenClaims } from './oidc.js';
import { AuthStore, type ApiToken, type AuthUser, type Session, type SignInProfile } from './store.js';
import { ApiTokens, type VerifiedToken } from './api-tokens.js';
import { TOKEN_AUDIT_LIMIT, TokenAttempts } from './token-attempts.js';

/**
 * Who may use the control API, and the owner of sign-in. Without sign-in configured the service works as it always
 * did: on loopback without a credential (desktop app, local CLI), else with AIWS_CONTROL_TOKEN. With sign-in
 * (OpenID Connect and/or the sign-in of a code host plugin) people sign in in the browser and get a server-side
 * session in an HttpOnly cookie; every state-changing request of a session carries its CSRF token. The control token
 * keeps working as a bearer for the CLI and native agents, and a run token as before (server.ts). The CLI and the
 * desktop app of a person connect with a personal API token, automation with a service token (auth/api-tokens.ts),
 * both as bearers. A request with a bearer is judged by that bearer alone, never by a cookie, so it needs no CSRF
 * token: a browser does not attach a bearer to a request by itself. A first-run bootstrap
 * token makes the first person who signs in with it the administrator; a break-glass token opens a short admin session
 * while the identity provider is unreachable.
 */

/** What a request authenticated as; routes read it from RouteContext.principal, and auth/permissions.ts decides what it may do. */
export type Principal =
  /** A public sign-in request (route permission `public`), before anyone is known. */
  | { kind: 'anonymous' }
  /** Single-user mode without a control token: loopback, the desktop app and the local CLI. */
  | { kind: 'local' }
  | { kind: 'control-token' }
  | { kind: 'run'; grant: TokenGrant }
  /** A person signed in in the browser. */
  | { kind: 'user'; user: AuthUser; session: Session }
  /** A personal API token with its owner as stored now, or a service token (no user). */
  | { kind: 'api-token'; token: ApiToken; user?: AuthUser };

/** The person a request acts for: a signed-in person, or the owner of a personal API token. */
export function actingUser(principal: Principal): AuthUser | undefined {
  return principal.kind === 'user' || principal.kind === 'api-token' ? principal.user : undefined;
}
/** Who made a change, for the journal: a person (also through their personal token), a service token, or the control token. */
export function actorOf(principal: Principal): { name: string; data: { by?: string; via?: string } } {
  const user = actingUser(principal), via = principal.kind === 'api-token' ? principal.token : undefined;
  if (user) return { name: user.name, data: { by: user.id, ...(via ? { via: via.id } : {}) } };
  if (via) return { name: `The service token ${via.name}`, data: { via: via.id } };
  return { name: principal.kind === 'local' ? 'The local user' : 'The control token', data: {} };
}

export interface OidcOptions { issuer: string; clientId: string; clientSecret?: string; scopes?: string[]; name?: string; groupsClaim?: string }
export interface SignInOptions {
  /** The address people open, such as https://aiws.example.com: redirect addresses are built from it, and https makes cookies Secure. */
  publicUrl: string;
  oidc?: OidcOptions;
  /** Id of the code host whose sign-in is offered, such as "github". */
  codeHost?: string;
  /** Who may sign in: `*`, `email:<address>`, `domain:<domain>` (verified emails only) or `group:<name>`. */
  allowed: string[];
  sessionHours?: number; idleMinutes?: number;
  /** The first-run token; without it one is generated into `<data dir>/auth-bootstrap-token` until an administrator exists. */
  bootstrapToken?: string;
  breakGlassToken?: string;
}
/** Environment variables that hold sign-in secrets: redacted from the journal and never passed to agents. */
export const SIGN_IN_SECRET_ENV = ['AIWS_AUTH_OIDC_CLIENT_SECRET', 'AIWS_AUTH_BOOTSTRAP_TOKEN', 'AIWS_AUTH_BREAK_GLASS_TOKEN'] as const;
export const CSRF_HEADER = 'x-aiws-csrf';
export const BOOTSTRAP_TOKEN_FILE = 'auth-bootstrap-token';
/** The sign-in method id of OpenID Connect; every other method is a code host's id. */
export const OIDC_METHOD = 'oidc';
const BREAK_GLASS_USER: AuthUser = { id: 'break-glass', name: 'Break-glass administrator', groups: [], admin: true, identities: [], createdAt: new Date(0).toISOString(), lastSignInAt: new Date(0).toISOString() };
const BREAK_GLASS_MAX_MS = 60 * 60 * 1000, BREAK_GLASS_IDLE_MS = 15 * 60 * 1000;
const LOGIN_MAX_AGE_MS = 10 * 60 * 1000, MAX_PENDING_LOGINS = 500;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const ALLOW_ENTRY = /^(?:\*|email:[^\s@]+@[^\s@]+|domain:[^\s@]+\.[^\s@]+|group:.+)$/i;

/** Sign-in settings from the environment, or undefined when no sign-in method is configured (single-user mode). */
export function signInOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): SignInOptions | undefined {
  const value = (name: string): string | undefined => env[name]?.trim() || undefined;
  const issuer = value('AIWS_AUTH_OIDC_ISSUER'), codeHost = value('AIWS_AUTH_CODE_HOST');
  if (!issuer && !codeHost) {
    // A sign-in setting without a sign-in method would silently leave the service in single-user mode.
    const stray = Object.keys(env).find((name) => name.startsWith('AIWS_AUTH_') && env[name]);
    if (stray) throw new ControlError(`${stray} is set, but no sign-in method is: set AIWS_AUTH_OIDC_ISSUER or AIWS_AUTH_CODE_HOST.`);
    return undefined;
  }
  const list = (text: string | undefined): string[] => (text ?? '').split(/[,\s]+/).map((item) => item.trim()).filter(Boolean);
  const number = (name: string): number | undefined => { const text = value(name); return text === undefined ? undefined : Number(text); };
  const clientId = value('AIWS_AUTH_OIDC_CLIENT_ID'), clientSecret = value('AIWS_AUTH_OIDC_CLIENT_SECRET'), scopes = list(value('AIWS_AUTH_OIDC_SCOPES')), name = value('AIWS_AUTH_OIDC_NAME'), groupsClaim = value('AIWS_AUTH_OIDC_GROUPS_CLAIM');
  const sessionHours = number('AIWS_AUTH_SESSION_HOURS'), idleMinutes = number('AIWS_AUTH_IDLE_MINUTES'), bootstrapToken = value('AIWS_AUTH_BOOTSTRAP_TOKEN'), breakGlassToken = value('AIWS_AUTH_BREAK_GLASS_TOKEN');
  return {
    publicUrl: value('AIWS_CONTROL_PUBLIC_URL') ?? '', allowed: list(value('AIWS_AUTH_ALLOWED')),
    ...(issuer ? { oidc: { issuer, clientId: clientId ?? '', ...(clientSecret ? { clientSecret } : {}), ...(scopes.length ? { scopes } : {}), ...(name ? { name } : {}), ...(groupsClaim ? { groupsClaim } : {}) } } : {}),
    ...(codeHost ? { codeHost } : {}), ...(sessionHours !== undefined ? { sessionHours } : {}), ...(idleMinutes !== undefined ? { idleMinutes } : {}),
    ...(bootstrapToken ? { bootstrapToken } : {}), ...(breakGlassToken ? { breakGlassToken } : {}),
  };
}

/** The public URL's origin; sign-in needs it to build redirect addresses, and settings show code hosts the webhook address under it. */
export function publicOrigin(value: string): URL {
  let url: URL | undefined;
  try { url = new URL(value); } catch { url = undefined; }
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new ControlError('Sign-in needs AIWS_CONTROL_PUBLIC_URL: the http(s) origin people open, such as https://aiws.example.com, without a path.');
  return url;
}
const pkceChallenge = (verifier: string): string => createHash('sha256').update(verifier).digest('base64url');

/** `link`: the signed-in person who links this code host account to their own, instead of signing in with it. */
interface PendingLogin { method: string; nonce: string; verifier: string; createdAt: number; bootstrap: boolean; link?: string }
/** What the browser is sent to, and the state its login cookie must carry back. */
export interface LoginStart { location: string; state: string }
export interface SignInMethod { id: string; name: string; available: boolean }
export interface AuthConfig { mode: 'local' | 'token' | 'sign-in'; methods: SignInMethod[]; bootstrap: boolean; breakGlass: boolean }
export interface AuthenticationDeps {
  directory: string;
  controlToken: string | undefined;
  codeHost(id: string): CodeHostProvider | undefined;
  /** Writes an `auth.*` record to the audit log (audit-log.ts); `person` is who signed in, when the request had no principal yet. */
  audit(type: string, message: string, data?: Record<string, unknown>, person?: { userId: string; name: string }): void;
  /** The reverse proxies whose `X-Forwarded-For` names the client (AIWS_CONTROL_TRUSTED_PROXIES, http/request.ts). */
  trustedProxies?: BlockList | undefined;
  fetch?: typeof fetch;
  now?: () => number;
}

export class Authentication {
  readonly options: SignInOptions | undefined;
  readonly store: AuthStore | undefined;
  /** Personal and service API tokens; only with sign-in. */
  readonly tokens: ApiTokens | undefined;
  /** Cookies are Secure (and `__Host-` prefixed) when people open the service over https. */
  readonly secure: boolean;
  readonly sessionCookie: string; readonly loginCookie: string;
  private readonly oidc: OidcClient | undefined;
  private readonly pending = new Map<string, PendingLogin>();
  private readonly attempts: TokenAttempts;
  private readonly now: () => number;
  private bootstrapSecret: string | undefined;
  /** Where the generated first-run token is, while the first administrator has not signed in yet. */
  readonly bootstrapFile: string | undefined;

  constructor(options: SignInOptions | undefined, private readonly deps: AuthenticationDeps) {
    this.now = deps.now ?? Date.now;
    this.attempts = new TokenAttempts(this.now);
    this.options = options;
    const url = options ? publicOrigin(options.publicUrl) : undefined;
    this.secure = url?.protocol === 'https:';
    this.sessionCookie = this.secure ? '__Host-aiws-session' : 'aiws-session';
    this.loginCookie = this.secure ? '__Host-aiws-login' : 'aiws-login';
    if (!options) return;
    if (options.oidc) {
      if (!options.oidc.clientId) throw new ControlError('OpenID Connect sign-in needs AIWS_AUTH_OIDC_CLIENT_ID.');
      this.oidc = new OidcClient({ issuer: options.oidc.issuer, clientId: options.oidc.clientId, ...(options.oidc.clientSecret ? { clientSecret: options.oidc.clientSecret } : {}), scopes: options.oidc.scopes?.length ? options.oidc.scopes : ['openid', 'profile', 'email'] }, deps.fetch, this.now);
      if (!this.oidc.settings.scopes.includes('openid')) throw new ControlError('AIWS_AUTH_OIDC_SCOPES must include openid.');
    }
    if (options.codeHost === OIDC_METHOD) throw new ControlError('AIWS_AUTH_CODE_HOST names a code host, such as github.');
    if (!options.allowed.length) throw new ControlError('Sign-in needs AIWS_AUTH_ALLOWED: who may sign in (*, email:<address>, domain:<domain> or group:<name>, comma-separated).');
    const invalid = options.allowed.find((entry) => !ALLOW_ENTRY.test(entry));
    if (invalid) throw new ControlError(`AIWS_AUTH_ALLOWED has an entry AIWS does not understand: ${invalid}`);
    for (const [name, hours] of [['AIWS_AUTH_SESSION_HOURS', options.sessionHours], ['AIWS_AUTH_IDLE_MINUTES', options.idleMinutes]] as const) if (hours !== undefined && !(Number.isFinite(hours) && hours > 0)) throw new ControlError(`${name} must be a positive number.`);
    for (const [name, secret] of [['AIWS_AUTH_BREAK_GLASS_TOKEN', options.breakGlassToken], ['AIWS_AUTH_BOOTSTRAP_TOKEN', options.bootstrapToken]] as const) if (secret !== undefined && secret.length < 32) throw new ControlError(`${name} must be at least 32 characters long.`);
    this.store = new AuthStore(deps.directory, this.now);
    this.tokens = new ApiTokens(this.store, { audit: deps.audit, now: this.now });
    // Until the first administrator signs in, a first-run token is needed; a generated one is kept in a 0600 file, never logged.
    if (!this.store.bootstrapped) {
      if (options.bootstrapToken) this.bootstrapSecret = options.bootstrapToken;
      else {
        this.bootstrapFile = join(deps.directory, BOOTSTRAP_TOKEN_FILE);
        try { this.bootstrapSecret = readFileSync(this.bootstrapFile, 'utf8').trim() || undefined; } catch { this.bootstrapSecret = undefined; }
        if (!this.bootstrapSecret) { this.bootstrapSecret = randomSecret(); writeFileSync(this.bootstrapFile, `${this.bootstrapSecret}\n`, { mode: 0o600 }); }
      }
    }
  }

  get signIn(): boolean { return this.options !== undefined; }
  get publicUrl(): string | undefined { return this.options ? publicOrigin(this.options.publicUrl).origin : undefined; }
  /** Whether the first administrator still has to sign in with the bootstrap token. */
  get bootstrapPending(): boolean { return !!this.store && !this.store.bootstrapped && !!this.bootstrapSecret; }

  methods(): SignInMethod[] {
    const options = this.options;
    if (!options) return [];
    const host = options.codeHost ? this.deps.codeHost(options.codeHost) : undefined;
    return [
      ...(options.oidc ? [{ id: OIDC_METHOD, name: options.oidc.name ?? 'Single sign-on', available: true }] : []),
      ...(options.codeHost ? [{ id: options.codeHost, name: host?.name ?? options.codeHost, available: !!host?.signIn }] : []),
    ];
  }
  config(): AuthConfig {
    return { mode: this.signIn ? 'sign-in' : this.deps.controlToken ? 'token' : 'local', methods: this.methods(), bootstrap: this.bootstrapPending, breakGlass: !!this.options?.breakGlassToken };
  }

  /**
   * The principal of an API request, or a 401/403 ControlError. Run tokens are checked by the server before this.
   * `credential` is the bearer token (or, for the event stream and voice, the `token` query parameter). A wrong one
   * counts against the client's address, and an address with too many is refused before its token is looked at (429).
   */
  authenticate(request: IncomingMessage, method: string, credential: string | undefined): Principal {
    const token = this.deps.controlToken;
    if (!this.signIn) {
      // Single-user mode, exactly as before sign-in existed: no credential on loopback, else the control token.
      if (!token) return { kind: 'local' };
      if (credential === undefined) throw new ControlError('Control token is required.', 401);
      return this.bearer(request, credential);
    }
    // A bearer is judged alone: a cookie that comes with it is not looked at, so it cannot stand in for a missing CSRF token.
    if (credential !== undefined) return this.bearer(request, credential);
    const found = this.session(request);
    if (!found) throw new ControlError('Sign in to continue.', 401);
    const csrf = request.headers[CSRF_HEADER];
    if (!SAFE_METHODS.has(method) && !tokenMatches(typeof csrf === 'string' ? csrf : undefined, found.session.csrf)) throw new ControlError('The request has no valid CSRF token. Reload the page.', 403);
    return { kind: 'user', ...found };
  }
  /**
   * The principal as it is now, for a long-lived connection (the event stream): a person with their current account and
   * roles, or undefined when their session ended, their API token was revoked or expired, or their account was removed.
   * Other principals do not change.
   */
  current(principal: Principal): Principal | undefined {
    if (principal.kind === 'api-token') { const verified = this.tokens?.current(principal.token); return verified && { kind: 'api-token', ...verified }; }
    if (principal.kind !== 'user') return principal;
    if (!this.store?.isLive(principal.session)) return undefined;
    const user = principal.user.id === BREAK_GLASS_USER.id ? BREAK_GLASS_USER : this.store.user(principal.user.id);
    return user && { ...principal, user };
  }
  /**
   * The API token a public route was sent as its bearer (`/api/auth/session`), or undefined for none. Any bearer is
   * checked and counted as on every other route (the control token passes, a wrong token counts and a refused client
   * gets 429), so a public route answers no guesses either; only the 401 is left out, the route answers without a token.
   */
  apiToken(request: IncomingMessage, credential: string | undefined): VerifiedToken | undefined {
    if (credential === undefined || (!this.signIn && !this.deps.controlToken)) return undefined;
    try {
      const principal = this.bearer(request, credential);
      return principal.kind === 'api-token' ? principal : undefined;
    } catch (error) {
      if (error instanceof ControlError && error.statusCode === 401) return undefined;
      throw error;
    }
  }
  /** The principal of a bearer: the control token or, with sign-in, an API token. A wrong one counts against the client (401). */
  private bearer(request: IncomingMessage, credential: string): Extract<Principal, { kind: 'control-token' | 'api-token' }> {
    const client = this.checkedClient(request), token = this.deps.controlToken;
    if (token && tokenMatches(credential, token)) return { kind: 'control-token' };
    const verified = this.tokens?.verify(credential);
    if (verified) return { kind: 'api-token', ...verified };
    throw this.wrongToken(client, 'bearer', !this.signIn ? 'Control token is required.' : ApiTokens.looksLike(credential) ? 'The API token is not valid: it is unknown, expired or revoked, or its owner or team was removed.' : 'The access token is not valid.');
  }
  /** The client a request came from: the socket's peer, or behind a trusted proxy the address it forwarded (http/request.ts). */
  client(request: IncomingMessage): RequestClient { return requestClient(request, this.deps.trustedProxies); }
  /** The request's client, unless it sent too many wrong tokens: then 429 with Retry-After, before its token is compared. */
  private checkedClient(request: IncomingMessage): RequestClient {
    const client = this.client(request), wait = this.attempts.retryAfter(client);
    if (wait > 0) { const seconds = Math.ceil(wait / 1000); throw new ControlError(`Too many wrong tokens. Try again in ${seconds} seconds.`, 429, { 'Retry-After': String(seconds) }); }
    return client;
  }
  /**
   * Counts a wrong token of the client and writes the audit record TokenAttempts allows: `auth.token-failed` for each of
   * the first wrong tokens of a client, `auth.token-blocked` when it is refused, and `auth.token-flood` once when too
   * many clients failed at once, so a flood of guesses writes a bounded number of records. Never records the token.
   * Returns the 401 to throw.
   */
  private wrongToken(client: RequestClient, via: 'bearer' | 'sign-in', message: string): ControlError {
    const { count, refusedMs, audit } = this.attempts.fail(client), where = via === 'bearer' ? 'with an API request' : 'on the sign-in page';
    const data = { address: client.address, via, failures: count, ...(client.local ? { local: true } : {}) };
    if (audit === 'record' && refusedMs) { const seconds = Math.ceil(refusedMs / 1000); this.deps.audit('auth.token-blocked', `${client.address} is refused for ${seconds} seconds after too many wrong tokens.`, { ...data, seconds }); }
    else if (audit === 'record') this.deps.audit('auth.token-failed', `A wrong token was sent ${where} from ${client.address}${client.local ? ' (this computer)' : ''}.`, data);
    else if (audit !== 'none') { const until = new Date(audit.until).toISOString(); this.deps.audit('auth.token-flood', `More than ${TOKEN_AUDIT_LIMIT} wrong tokens were recorded in fifteen minutes. Until ${until} wrong tokens are still counted and refused, but not recorded.`, { limit: TOKEN_AUDIT_LIMIT, until }); }
    return new ControlError(message, 401);
  }
  /** The live session of the request's cookie and its user. */
  session(request: IncomingMessage): { user: AuthUser; session: Session } | undefined {
    const session = this.store?.session(readCookie(request, this.sessionCookie));
    const user = session && (session.userId === BREAK_GLASS_USER.id ? BREAK_GLASS_USER : this.store!.user(session.userId));
    return session && user ? { user, session } : undefined;
  }

  /**
   * Starts linking a code host account to the signed-in person: the host's own sign-in proves the account is theirs, and
   * its callback adds it to their account (`complete`) instead of opening a session. Triggers from the account's
   * comments and work items then act as this person.
   */
  async startLink(principal: Principal, methodId: string): Promise<LoginStart> {
    const user = principal.kind === 'user' ? principal.user : undefined;
    if (!user || user.id === BREAK_GLASS_USER.id) throw new ControlError('Sign in in the browser with your own account to link an account.', 403);
    if (methodId === OIDC_METHOD) throw new ControlError('Only code host accounts can be linked.', 400);
    return this.start(methodId, false, user.id);
  }
  /** Starts a sign-in with a method: the address to send the browser to, and the state for its login cookie. */
  async start(methodId: string, bootstrap = false, link?: string): Promise<LoginStart> {
    const method = this.methods().find((item) => item.id === methodId);
    if (!method) throw new SignInError('unavailable', `Unknown sign-in method ${methodId}.`, 404);
    if (!method.available) throw new SignInError('unavailable', `Sign-in with ${method.name} is not available: its plugin is not loaded or its app is not configured.`, 409);
    const state = randomSecret(), nonce = randomSecret(), verifier = randomSecret(), redirectUri = this.redirectUri(methodId), codeChallenge = pkceChallenge(verifier);
    const location = methodId === OIDC_METHOD ? await this.oidc!.authorizationUrl({ redirectUri, state, nonce, codeChallenge }) : this.deps.codeHost(methodId)!.signIn!.authorizationUrl({ redirectUri, state, codeChallenge });
    this.prunePending();
    this.pending.set(state, { method: methodId, nonce, verifier, createdAt: this.now(), bootstrap, ...(link ? { link } : {}) });
    return { location, state };
  }

  /**
   * Completes a sign-in at its callback address: `state` must be the one in the browser's login cookie and still
   * pending (once), the code is exchanged with the PKCE verifier, and the person must be allowed. Returns the new
   * session's cookie value. A link started by `startLink` must come back to the same person's session (`current`); it
   * adds the account to them and opens no session (`linked`).
   */
  async complete(methodId: string, query: URLSearchParams, cookieState: string | undefined, current?: AuthUser): Promise<{ id: string; user: AuthUser } | { linked: string; user: AuthUser }> {
    const state = query.get('state') ?? undefined, pending = state ? this.pending.get(state) : undefined;
    if (state) this.pending.delete(state);
    if (!pending || !tokenMatches(cookieState, state!) || pending.method !== methodId || this.now() - pending.createdAt > LOGIN_MAX_AGE_MS) throw new SignInError('expired', 'The sign-in was not started in this browser, was already used or took too long (state).');
    if (pending.link && pending.link !== current?.id) throw new SignInError('expired', 'The account link did not come back to the session that started it.');
    const error = query.get('error');
    if (error) throw new SignInError('denied', `The identity provider ended the sign-in: ${error.slice(0, 80)}.`);
    const code = query.get('code');
    if (!code) throw new SignInError('invalid', 'The identity provider returned no code.');
    const redirectUri = this.redirectUri(methodId);
    const profile = methodId === OIDC_METHOD
      ? this.oidcProfile(await this.oidc!.complete({ code, redirectUri, codeVerifier: pending.verifier, nonce: pending.nonce }))
      : await this.codeHostProfile(methodId, code, redirectUri, pending.verifier);
    if (pending.link) return { linked: methodId, user: await this.link(pending.link, profile) };
    // Only an account that signs its person in counts here: one an administrator linked neither signs in nor passes as an administrator.
    const store = this.store!, known = store.signInUserOf(profile.identity);
    const bootstrap = pending.bootstrap && this.bootstrapPending;
    if (!bootstrap && !known?.admin && !this.allows(profile)) throw new SignInError('not-allowed', `${profile.name} (${profile.email ?? profile.identity.login ?? profile.identity.subject}) is not allowed to sign in (AIWS_AUTH_ALLOWED).`, 403);
    const user = await store.signedIn(profile, bootstrap);
    if (bootstrap) await this.finishBootstrap(user);
    const { id } = await store.createSession(user.id, methodId, this.sessionMaxMs(), this.idleMs());
    this.deps.audit('auth.sign-in', `${user.name} signed in with ${this.methodName(methodId)}.`, { userId: user.id, method: methodId }, { userId: user.id, name: user.name });
    return { id, user };
  }

  /**
   * Signs in with a token on the sign-in page: the bootstrap token starts the first administrator's sign-in with
   * `method`; the break-glass token opens a short administrator session. Wrong tokens count against the client's
   * address like wrong bearers do.
   */
  async tokenSignIn(token: unknown, methodId: unknown, request: IncomingMessage): Promise<{ start: LoginStart } | { session: string }> {
    if (!this.signIn) throw new ControlError('Sign-in is not configured on this service.', 404);
    const client = this.checkedClient(request);
    const presented = typeof token === 'string' ? token.trim() : undefined;
    if (this.bootstrapPending && tokenMatches(presented, this.bootstrapSecret!)) {
      const methods = this.methods().filter((item) => item.available), chosen = typeof methodId === 'string' ? methodId : methods.length === 1 ? methods[0]!.id : undefined;
      if (!chosen) throw new ControlError('Choose the sign-in method of the first administrator.');
      return { start: await this.start(chosen, true) };
    }
    if (this.options!.breakGlassToken && tokenMatches(presented, this.options!.breakGlassToken)) {
      const { id } = await this.store!.createSession(BREAK_GLASS_USER.id, 'break-glass', Math.min(BREAK_GLASS_MAX_MS, this.sessionMaxMs()), Math.min(BREAK_GLASS_IDLE_MS, this.idleMs()));
      this.deps.audit('auth.break-glass', `The break-glass token opened an administrator session from ${client.address}.`, { address: client.address });
      return { session: id };
    }
    throw this.wrongToken(client, 'sign-in', 'The token is not valid.');
  }

  /** Ends the request's session. */
  async signOut(request: IncomingMessage): Promise<void> {
    const found = this.session(request), id = readCookie(request, this.sessionCookie);
    if (!found || !id) return;
    await this.store!.endSession(id);
    this.deps.audit('auth.sign-out', `${found.user.name} signed out.`, { userId: found.user.id });
  }

  /** Adds the account a code host sign-in proved to the person who asked to link it; a proved account also signs them in. */
  private async link(userId: string, profile: SignInProfile): Promise<AuthUser> {
    let user: AuthUser;
    try { user = await this.store!.linkIdentity(userId, { ...profile.identity, groups: [...profile.groups] }); }
    catch (error) { throw error instanceof ControlError && error.statusCode === 409 ? new SignInError('in-use', error.message, 409) : error; }
    const host = this.methodName(profile.identity.method), login = profile.identity.login ? `@${profile.identity.login}` : profile.identity.subject;
    this.deps.audit('user.account.linked', `${user.name} linked their ${host} account ${login}.`, { userId: user.id, method: profile.identity.method, account: profile.identity.login, accountId: profile.identity.subject }, { userId: user.id, name: user.name });
    return user;
  }
  /** Records a failed sign-in in the journal; the message never holds a code, state or token. */
  failed(methodId: string, error: unknown): void {
    this.deps.audit('auth.failed', `Sign-in with ${this.methodName(methodId)} failed: ${(error as Error)?.message ?? String(error)}`, { method: methodId, reason: error instanceof SignInError ? error.reason : 'invalid' });
  }
  close(): Promise<void> { return this.store?.flush() ?? Promise.resolve(); }

  private methodName(methodId: string): string { return this.methods().find((item) => item.id === methodId)?.name ?? methodId; }
  private redirectUri(methodId: string): string { return `${this.publicUrl}/auth/callback/${methodId}`; }
  private sessionMaxMs(): number { return (this.options?.sessionHours ?? 12) * 60 * 60 * 1000; }
  private idleMs(): number { return (this.options?.idleMinutes ?? 120) * 60 * 1000; }
  private prunePending(): void {
    const at = this.now();
    for (const [state, login] of this.pending) if (at - login.createdAt > LOGIN_MAX_AGE_MS) this.pending.delete(state);
    while (this.pending.size >= MAX_PENDING_LOGINS) this.pending.delete(this.pending.keys().next().value!);
  }
  private async finishBootstrap(user: AuthUser): Promise<void> {
    await this.store!.markBootstrapped();
    this.bootstrapSecret = undefined;
    if (this.bootstrapFile) rmSync(this.bootstrapFile, { force: true });
    this.deps.audit('auth.bootstrap', `${user.name} signed in with the bootstrap token and is the first administrator.`, { userId: user.id }, { userId: user.id, name: user.name });
  }

  /** Whether AIWS_AUTH_ALLOWED lets the person in; emails and domains count only when the provider verified the email. */
  private allows(profile: SignInProfile): boolean {
    const email = profile.emailVerified ? profile.email?.toLowerCase() : undefined;
    return this.options!.allowed.some((entry) => {
      const [kind, ...rest] = entry.split(':'), value = rest.join(':');
      if (entry === '*') return true;
      if (kind!.toLowerCase() === 'email') return !!email && email === value.toLowerCase();
      if (kind!.toLowerCase() === 'domain') return !!email && email.endsWith(`@${value.toLowerCase()}`);
      return kind!.toLowerCase() === 'group' && profile.groups.includes(value);
    });
  }
  private oidcProfile(claims: IdTokenClaims): SignInProfile {
    const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim() : undefined;
    const claim = claims[this.options!.oidc!.groupsClaim ?? 'groups'];
    const groups = (Array.isArray(claim) ? claim : typeof claim === 'string' ? [claim] : []).filter((group): group is string => typeof group === 'string');
    const email = text(claims.email), login = text(claims.preferred_username);
    return { identity: { method: OIDC_METHOD, issuer: claims.iss, subject: claims.sub, ...(login ? { login } : {}) }, name: text(claims.name) ?? login ?? email ?? claims.sub, ...(email ? { email } : {}), emailVerified: claims.email_verified === true, groups };
  }
  private async codeHostProfile(hostId: string, code: string, redirectUri: string, codeVerifier: string): Promise<SignInProfile> {
    const host = this.deps.codeHost(hostId);
    if (!host?.signIn) throw new SignInError('unavailable', `Sign-in with ${hostId} is not available any more.`, 409);
    let user;
    try { user = await host.signIn.complete({ code, redirectUri, codeVerifier }); } catch (error) { throw error instanceof SignInError ? error : new SignInError('invalid', `${host.name} did not accept the sign-in: ${(error as Error).message}`); }
    if (!user || typeof user.subject !== 'string' || !user.subject || typeof user.login !== 'string') throw new SignInError('invalid', `${host.name} returned no user.`);
    return { identity: { method: hostId, subject: user.subject, login: user.login }, name: user.name?.trim() || user.login, ...(user.email ? { email: user.email } : {}), emailVerified: user.emailVerified === true, groups: (user.groups ?? []).filter((group) => typeof group === 'string') };
  }
}

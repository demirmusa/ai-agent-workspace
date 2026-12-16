import { randomUUID } from 'node:crypto';
import { randomSecret, sha256 } from '../../shared/core/hash.js';
import { tokenMatches } from '../http/request.js';
import { ControlError } from '../types.js';
import { jsonObject } from '../validation.js';
import { actingUser, actorOf, type Principal } from './authentication.js';
import { isTeamRole } from './directory.js';
import { TOKEN_SCOPES, type ApiToken, type AuthStore, type AuthUser, type TeamRole, type TokenScope } from './store.js';

/**
 * Personal and service API tokens of a multi-user service: the one owner of creating, listing, revoking and verifying
 * them. A personal token lets the CLI or the desktop app act for a person (as a bearer, not a cookie); it never allows
 * more than the person may do at the time of each request, since roles are read anew, and stops working when the
 * person is removed. A service token acts for automation with a role in one team. Tokens are random (32 bytes), carry
 * a prefix that secret scanners and the journal recognise, are shown once and kept only as their SHA-256 digest
 * (auth.json), are compared in constant time, may expire, can be revoked, and record when they were last used. Their
 * scopes narrow what they may do further (auth/permissions.ts). Single-user mode has no API tokens.
 */

export const PERSONAL_TOKEN_PREFIX = 'aiws_pat_';
export const SERVICE_TOKEN_PREFIX = 'aiws_svc_';
/** An API token inside any text: a prefix and 32 random bytes in base64url. */
export const API_TOKEN_PATTERN = /aiws_(?:pat|svc)_[A-Za-z0-9_-]{43}/g;
export { TOKEN_SCOPES, type ApiToken, type TokenScope } from './store.js';
const MAX_PERSONAL_TOKENS = 50, MAX_SERVICE_TOKENS = 1_000, MAX_EXPIRY_DAYS = 3_650, DAY_MS = 24 * 60 * 60 * 1000;

/** What token management needs to know about roles; auth/directory.ts provides it. */
export interface TokenRoles {
  isSystemAdmin(principal: Principal): boolean;
  roleIn(principal: Principal, teamId: string): TeamRole | undefined;
  findTeam(reference: string): { id: string; name: string };
}
/** A token as lists show it: never the token or its digest. */
export interface ApiTokenView {
  id: string; kind: ApiToken['kind']; name: string;
  /** The prefix and last four characters, such as `aiws_pat_…x1Yz`. */
  hint: string;
  scopes: TokenScope[];
  userId?: string; userName?: string; teamId?: string; teamName?: string; role?: TeamRole;
  createdBy: string | null; createdAt: string; expiresAt?: string; lastUsedAt?: string; expired: boolean;
}
/** A verified token and, for a personal token, its owner as stored now. */
export interface VerifiedToken { token: ApiToken; user?: AuthUser }

const prefixOf = (kind: ApiToken['kind']): string => kind === 'personal' ? PERSONAL_TOKEN_PREFIX : SERVICE_TOKEN_PREFIX;
/** Whether a request may use administrator rights: anything but an API token without the admin scope. */
const adminRights = (principal: Principal): boolean => principal.kind !== 'api-token' || principal.token.scopes.includes('admin');

export class ApiTokens {
  private readonly now: () => number;
  constructor(private readonly store: AuthStore, private readonly deps: { audit(type: string, message: string, data?: Record<string, unknown>): void; now?: () => number }) { this.now = deps.now ?? Date.now; }

  /** Whether a bearer value is meant as an API token. */
  static looksLike(value: string | undefined): value is string { return Boolean(value && (value.startsWith(PERSONAL_TOKEN_PREFIX) || value.startsWith(SERVICE_TOKEN_PREFIX))); }

  /**
   * The live token of a bearer value and, for a personal token, its owner; undefined for an unknown, expired or
   * revoked token, or one whose owner or team is gone. Every stored digest is compared in constant time, without
   * stopping at a match. A use is recorded as the token's last use.
   */
  verify(value: string | undefined): VerifiedToken | undefined {
    if (!ApiTokens.looksLike(value)) return undefined;
    const digest = sha256(value);
    let found: ApiToken | undefined;
    for (const token of this.store.tokens) if (tokenMatches(digest, token.digest)) found = token;
    const live = found && this.live(found);
    if (live) { live.token.lastUsedAt = new Date(this.now()).toISOString(); this.store.touch(); }
    return live;
  }
  /** A token verified earlier, as it is now (for the event stream): undefined once it was revoked, expired or lost its owner. */
  current(token: ApiToken): VerifiedToken | undefined { return this.store.tokens.includes(token) ? this.live(token) : undefined; }

  /**
   * The tokens the principal may see and revoke: their own personal tokens; with administrator rights also the service
   * tokens of the teams they administer, and for a system administrator every token.
   */
  list(principal: Principal, roles: TokenRoles): ApiTokenView[] { return this.store.tokens.filter((token) => this.manages(principal, token, roles)).map((token) => this.view(token)); }

  /**
   * Creates a token and returns it once with its view. `kind` is `personal` (a signed-in person's own token) or
   * `service` (a team admin or system administrator: `team`, `role`). `scopes` from TOKEN_SCOPES (`read` is always
   * included), `expiresInDays` optional. A token never creates another one.
   */
  async create(principal: Principal, input: unknown, roles: TokenRoles): Promise<{ token: string; view: ApiTokenView }> {
    if (principal.kind === 'api-token') throw new ControlError('An API token cannot create tokens: sign in, or use the control token for a service token.', 403);
    const value = jsonObject(input), kind = value.kind ?? 'personal';
    if (kind !== 'personal' && kind !== 'service') throw new ControlError('kind must be personal or service.');
    const name = typeof value.name === 'string' ? value.name.trim() : '';
    if (!name || name.length > 80) throw new ControlError('A token name must be 1 to 80 characters.');
    const scopes = this.scopes(value.scopes);
    let expiresAt: string | undefined;
    if (value.expiresInDays !== undefined && value.expiresInDays !== null) {
      const days = value.expiresInDays;
      if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > MAX_EXPIRY_DAYS) throw new ControlError(`expiresInDays must be a whole number of days from 1 to ${MAX_EXPIRY_DAYS}, or absent for a token that does not expire.`);
      expiresAt = new Date(this.now() + days * DAY_MS).toISOString();
    }
    const owner: Partial<ApiToken> = {};
    if (kind === 'personal') {
      const user = actingUser(principal);
      // The break-glass session is not a person of the directory.
      if (!user || !this.store.user(user.id)) throw new ControlError('A personal token belongs to a signed-in person. The control token creates service tokens.', 403);
      if (this.store.tokens.filter((token) => token.userId === user.id).length >= MAX_PERSONAL_TOKENS) throw new ControlError(`A person has at most ${MAX_PERSONAL_TOKENS} personal tokens; revoke one first.`, 409);
      owner.userId = user.id;
    } else {
      if (typeof value.team !== 'string' || !value.team) throw new ControlError('A service token needs a team: its id or name.');
      const team = roles.findTeam(value.team);
      if (roles.roleIn(principal, team.id) !== 'admin') throw new ControlError(`Only an admin of team ${team.name} may create its service tokens.`, 403);
      const role = value.role ?? 'member';
      if (!isTeamRole(role)) throw new ControlError('role must be viewer, member or admin.');
      if (scopes.includes('admin')) throw new ControlError('A service token acts in its team\'s projects only; it cannot have the admin scope.');
      if (this.store.tokens.filter((token) => token.kind === 'service').length >= MAX_SERVICE_TOKENS) throw new ControlError(`A service has at most ${MAX_SERVICE_TOKENS} service tokens.`, 409);
      Object.assign(owner, { teamId: team.id, role });
    }
    const secret = `${prefixOf(kind)}${randomSecret()}`, actor = actorOf(principal);
    const record: ApiToken = { id: `token_${randomUUID()}`, kind, name, digest: sha256(secret), hint: secret.slice(-4), scopes, ...owner, createdBy: actor.data.by ?? null, createdAt: new Date(this.now()).toISOString(), ...(expiresAt ? { expiresAt } : {}) };
    await this.store.update(({ tokens }) => { tokens.push(record); });
    this.deps.audit('token.created', `${actor.name} created the ${kind} token ${name}${record.teamId ? ` for team ${roles.findTeam(record.teamId).name} (${record.role})` : ''}.`, { tokenId: record.id, kind, scopes, ...(record.teamId ? { teamId: record.teamId, role: record.role } : {}), ...(expiresAt ? { expiresAt } : {}), ...actor.data });
    return { token: secret, view: this.view(record) };
  }

  /** Revokes a token the principal manages (see `list`); a token may also revoke itself. Others are not found. */
  async revoke(principal: Principal, id: string, roles: TokenRoles): Promise<void> {
    const token = this.store.tokens.find((item) => item.id === id);
    if (!token || !(this.manages(principal, token, roles) || (principal.kind === 'api-token' && principal.token.id === token.id))) throw new ControlError(`Token not found: ${id}`, 404);
    await this.store.update((records) => { records.tokens = records.tokens.filter((item) => item.id !== id); });
    const actor = actorOf(principal);
    this.deps.audit('token.revoked', `${actor.name} revoked the ${token.kind} token ${token.name}.`, { tokenId: token.id, kind: token.kind, ...actor.data });
  }

  private manages(principal: Principal, token: ApiToken, roles: TokenRoles): boolean {
    const admin = adminRights(principal);
    if (admin && roles.isSystemAdmin(principal)) return true;
    if (token.kind === 'personal') return token.userId !== undefined && token.userId === actingUser(principal)?.id;
    return admin && token.teamId !== undefined && roles.roleIn(principal, token.teamId) === 'admin';
  }
  private expired(token: ApiToken): boolean { return !!token.expiresAt && Date.parse(token.expiresAt) <= this.now(); }
  private live(token: ApiToken): VerifiedToken | undefined {
    if (this.expired(token)) return undefined;
    if (token.kind === 'service') return this.store.teams.some((team) => team.id === token.teamId) ? { token } : undefined;
    const user = token.userId === undefined ? undefined : this.store.user(token.userId);
    return user && { token, user };
  }
  private scopes(value: unknown): TokenScope[] {
    if (value === undefined) return ['read'];
    if (!Array.isArray(value) || value.some((scope) => !(TOKEN_SCOPES as readonly unknown[]).includes(scope))) throw new ControlError(`scopes must be a list of ${TOKEN_SCOPES.join(', ')}.`);
    // Every token may read what it acts on; the other scopes add to that.
    return TOKEN_SCOPES.filter((scope) => scope === 'read' || value.includes(scope));
  }
  private view(token: ApiToken): ApiTokenView {
    const user = token.userId ? this.store.user(token.userId) : undefined, team = token.teamId ? this.store.teams.find((item) => item.id === token.teamId) : undefined;
    return { id: token.id, kind: token.kind, name: token.name, hint: `${prefixOf(token.kind)}…${token.hint}`, scopes: [...token.scopes],
      ...(token.userId ? { userId: token.userId, ...(user ? { userName: user.name } : {}) } : {}), ...(token.teamId ? { teamId: token.teamId, ...(team ? { teamName: team.name } : {}), role: token.role! } : {}),
      createdBy: token.createdBy, createdAt: token.createdAt, ...(token.expiresAt ? { expiresAt: token.expiresAt } : {}), ...(token.lastUsedAt ? { lastUsedAt: token.lastUsedAt } : {}),
      expired: this.expired(token) };
  }
}

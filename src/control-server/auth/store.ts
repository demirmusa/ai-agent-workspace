import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { randomSecret, sha256 } from '../../shared/core/hash.js';
import { writeJsonFileAtomic } from '../../shared/core/json.js';
import { ControlError } from '../types.js';
import { SignInError } from './oidc.js';

/**
 * The people who signed in to a multi-user service and their browser sessions, kept in `<data dir>/auth.json` (0600).
 * A session id lives only in the browser's HttpOnly cookie; this file keeps its SHA-256 digest, so a copy of the file
 * signs nobody in. It also keeps the teams (auth/directory.ts owns their rules), the API tokens, also as digests
 * only (auth/api-tokens.ts owns their rules), and the teams' provider credentials, encrypted
 * (auth/provider-credentials.ts owns their rules); this file only stores them.
 */
export const AUTH_FILE = 'auth.json';

/**
 * One of a person's accounts: `method` is `oidc` or a code host id; `subject` is the stable id there (OIDC `sub`, the
 * host's user id). A code host identity is also the person's linked account on that host: triggers from its comments and
 * work items run as this user (auth/permissions.ts `codeHostTrigger`). Whether it also signs the person in is `signsIn`.
 */
export interface UserIdentity {
  method: string; issuer?: string; subject: string; login?: string;
  /** The groups this method reported at its last sign-in (IdP group claims, code host organizations and teams); team group mappings match them. */
  groups?: string[];
  /**
   * Who linked the account for the person without them proving it: a system administrator's user id, or `control-token`.
   * Such an account only names its person on code host triggers; it never signs anyone in (`signsIn`). Absent: the person
   * proved it with the method's own sign-in (signing in with it, or linking it from their own session).
   */
  linkedBy?: string;
  linkedAt?: string;
}
/**
 * Whether an identity signs its person in: only one the person proved with the method's own sign-in. An account an
 * administrator linked (`linkedBy`) does not: a mistyped, renamed or re-registered login must not open someone's account.
 */
export const signsIn = (identity: UserIdentity): boolean => identity.linkedBy === undefined;
export interface AuthUser {
  id: string; name: string; email?: string; login?: string;
  /** IdP group claims or code host organizations and teams of the latest sign-in, for AIWS_AUTH_ALLOWED. */
  groups: string[];
  /** System administrator: the bootstrap admin, and the break-glass session. */
  admin: boolean;
  identities: UserIdentity[];
  createdAt: string; lastSignInAt: string;
}
/** What a sign-in learned about the person. */
export interface SignInProfile { identity: UserIdentity; name: string; email?: string; emailVerified: boolean; groups: string[] }
export interface Session {
  /** SHA-256 of the cookie value. */
  digest: string; userId: string; method: string;
  /** The synchronizer token the UI sends in X-AIWS-CSRF with every state-changing request. */
  csrf: string;
  createdAt: number; expiresAt: number; idleMs: number; lastSeenAt: number;
}
/** Roles inside a team, lowest first. A system administrator is `AuthUser.admin`, not a team role. */
export const TEAM_ROLES = ['viewer', 'member', 'admin'] as const;
export type TeamRole = typeof TEAM_ROLES[number];
/** People whose sign-in `method` reported `group` get `role` in the team. */
export interface GroupMapping { method: string; group: string; role: TeamRole }
export interface Team {
  id: string; name: string; description?: string;
  /** The role every signed-in person has in this team; absent: only members and mapped groups. */
  everyone?: TeamRole;
  groups: GroupMapping[];
  /** Members an administrator added by hand; group mappings add the others at each sign-in. */
  members: { userId: string; role: TeamRole }[];
  /** Provider credentials of the team (auth/provider-credentials.ts owns them); each value sealed, never shown again. */
  credentials?: TeamCredential[];
  /** False: runs of the team's projects never use the installation's provider credentials. Absent: they may, for providers the team has none for. */
  installationCredentials?: boolean;
  /** Most agents the team's projects run at once, next to the global and each project's limit; absent: no team limit. */
  maxConcurrent?: number;
  createdAt: string; updatedAt: string;
}
/** One provider credential variable of a team: its value sealed (SecretBox, bound to the team and the variable) and its last characters as a hint. */
export interface TeamCredential { name: string; value: string; hint: string; updatedBy: string | null; updatedAt: string }
/** The team that owns every project without another team, so a one-team installation needs no setup. */
export const DEFAULT_TEAM_ID = 'default';
const defaultTeam = (at: string): Team => ({ id: DEFAULT_TEAM_ID, name: 'Default', everyone: 'member', groups: [], members: [], createdAt: at, updatedAt: at });
/** What an API token may be used for, on top of what its owner or team role allows (auth/permissions.ts maps requests to them). */
export const TOKEN_SCOPES = ['read', 'write', 'terminal', 'admin'] as const;
export type TokenScope = typeof TOKEN_SCOPES[number];
/**
 * A personal API token (`kind: 'personal'`) acts for the person `userId`, never with more than that person may do now;
 * a service token acts for automation with `role` in team `teamId`. The token itself is shown once; only its SHA-256
 * digest is kept.
 */
export interface ApiToken {
  id: string; kind: 'personal' | 'service'; name: string;
  /** SHA-256 of the token. */
  digest: string;
  /** The token's last four characters, so people recognise it in a list. */
  hint: string;
  scopes: TokenScope[];
  userId?: string; teamId?: string; role?: TeamRole;
  /** Who created it: a user id, or null for the control token. */
  createdBy: string | null;
  createdAt: string; expiresAt?: string; lastUsedAt?: string;
}
/** What `AuthStore.update` hands to a change. */
export interface AuthRecords { users: AuthUser[]; teams: Team[]; sessions: Session[]; tokens: ApiToken[] }
interface AuthData extends AuthRecords { version: 1; bootstrapped: boolean }

/** Last-use times are written at most this often; expiry by idleness is checked in memory. */
const TOUCH_WRITE_MS = 60_000;
const sameIdentity = (a: UserIdentity, b: UserIdentity): boolean => a.method === b.method && a.subject === b.subject && (a.issuer ?? '') === (b.issuer ?? '');

export class AuthStore {
  private data: AuthData;
  private writing: Promise<void> = Promise.resolve();
  private lastWrite = 0;
  readonly path: string;

  constructor(directory: string, private readonly now: () => number = Date.now) {
    this.path = join(directory, AUTH_FILE);
    let stored: Partial<AuthData> | undefined;
    try { stored = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<AuthData>; } catch { stored = undefined; }
    const teams = Array.isArray(stored?.teams) ? stored.teams : [];
    if (!teams.some((team) => team.id === DEFAULT_TEAM_ID)) teams.unshift(defaultTeam(new Date(this.now()).toISOString()));
    this.data = { version: 1, users: Array.isArray(stored?.users) ? stored.users : [], teams, sessions: Array.isArray(stored?.sessions) ? stored.sessions : [], tokens: Array.isArray(stored?.tokens) ? stored.tokens : [], bootstrapped: stored?.bootstrapped === true };
  }

  /** Writes are serialized; the last one carries the latest data. The returned promise fails when this write fails. */
  private save(): Promise<void> {
    this.lastWrite = this.now();
    const write = this.writing.then(() => writeJsonFileAtomic(this.path, this.data));
    this.writing = write.catch(() => undefined);
    return write;
  }
  /** A write nobody waits for (a session's last use, pruning); a failure is retried by the next write. */
  private saveLater(): void { this.save().catch(() => undefined); }
  /** Saves a last-use time (a session's, a token's) later: at most once a minute, since it only informs. */
  touch(): void { if (this.now() - this.lastWrite > TOUCH_WRITE_MS) this.saveLater(); }
  /** Waits for pending writes, for a clean shutdown and tests. */
  flush(): Promise<void> { return this.writing; }

  get users(): readonly AuthUser[] { return this.data.users; }
  get teams(): readonly Team[] { return this.data.teams; }
  get tokens(): readonly ApiToken[] { return this.data.tokens; }
  /** Changes users, teams or sessions and saves them; the change validates first and throws without changing anything. */
  async update<T>(change: (records: AuthRecords) => T): Promise<T> { const result = change(this.data); await this.save(); return result; }
  user(id: string): AuthUser | undefined { return this.data.users.find((user) => user.id === id); }
  /** The person who has this account, as a way to sign in or as an account an administrator linked: one account belongs to one person. */
  userOf(identity: UserIdentity): AuthUser | undefined { return this.data.users.find((user) => user.identities.some((known) => sameIdentity(known, identity))); }
  /** The person this account signs in as (`signsIn`); undefined for an account an administrator linked. */
  signInUserOf(identity: UserIdentity): AuthUser | undefined { return this.data.users.find((user) => user.identities.some((known) => sameIdentity(known, identity) && signsIn(known))); }
  /**
   * Records a sign-in: a new user for an unknown identity, else the known one with its name, email and groups refreshed.
   * An account an administrator linked to someone is refused: it signs nobody in, and it cannot become a second person.
   */
  async signedIn(profile: SignInProfile, makeAdmin: boolean): Promise<AuthUser> {
    const at = new Date(this.now()).toISOString();
    let user = this.signInUserOf(profile.identity);
    const linked = user ? undefined : this.userOf(profile.identity);
    if (linked) throw new SignInError('not-allowed', `This ${profile.identity.method} account is linked to ${linked.name} by an administrator only for code host triggers; it does not sign in. Sign in with your own sign-in method, then link the account yourself from the account menu.`, 403);
    if (!user) { user = { id: randomUUID(), name: profile.name, groups: [], admin: false, identities: [profile.identity], createdAt: at, lastSignInAt: at }; this.data.users.push(user); }
    user.name = profile.name; user.groups = [...profile.groups]; user.lastSignInAt = at;
    if (profile.email) user.email = profile.email; else delete user.email;
    if (profile.identity.login) user.login = profile.identity.login;
    const identity = { ...profile.identity, groups: [...profile.groups] };
    user.identities = user.identities.map((known) => sameIdentity(known, identity) ? identity : known);
    if (makeAdmin) user.admin = true;
    await this.save();
    return user;
  }

  /**
   * Links another identity (a code host account) to a person, the one writer of identities besides sign-in. An identity
   * another person already has is refused: one account acts for one person. Linking one the person has again refreshes it;
   * an account the person proved stays one that signs in (`signsIn`), and proving one an administrator linked makes it one.
   */
  async linkIdentity(userId: string, identity: UserIdentity): Promise<AuthUser> {
    const user = this.user(userId), owner = this.userOf(identity);
    if (!user) throw new ControlError('User not found.', 404);
    if (owner && owner !== user) throw new ControlError(`This ${identity.method} account is already linked to ${owner.name}; unlink it there first.`, 409);
    if (!owner && user.identities.some((known) => known.method === identity.method)) throw new ControlError(`${user.name} already has a linked ${identity.method} account; unlink it first.`, 409);
    const merge = (known: UserIdentity): UserIdentity => {
      const next = { ...known, ...identity };
      if (signsIn(known) || signsIn(identity)) { delete next.linkedBy; delete next.linkedAt; }
      return next;
    };
    user.identities = owner ? user.identities.map((known) => sameIdentity(known, identity) ? merge(known) : known) : [...user.identities, identity];
    await this.save();
    return user;
  }
  /** Removes a person's identity of `method`; their last one that signs in stays, so the account can still be signed in to. */
  async unlinkIdentity(userId: string, method: string): Promise<UserIdentity> {
    const user = this.user(userId), identity = user?.identities.find((known) => known.method === method);
    if (!user || !identity) throw new ControlError(`No linked ${method} account.`, 404);
    if (signsIn(identity) && user.identities.filter(signsIn).length === 1) throw new ControlError(`The ${method} account is how ${user.name} signs in; it cannot be unlinked.`, 409);
    user.identities = user.identities.filter((known) => known !== identity);
    await this.save();
    return identity;
  }

  get bootstrapped(): boolean { return this.data.bootstrapped || this.data.users.some((user) => user.admin); }
  async markBootstrapped(): Promise<void> { this.data.bootstrapped = true; await this.save(); }

  /** A new session; returns the cookie value, which is not kept. */
  async createSession(userId: string, method: string, maxAgeMs: number, idleMs: number): Promise<{ id: string; session: Session }> {
    const id = randomSecret(), at = this.now();
    const session: Session = { digest: sha256(id), userId, method, csrf: randomSecret(), createdAt: at, expiresAt: at + maxAgeMs, idleMs, lastSeenAt: at };
    this.prune(); this.data.sessions.push(session); await this.save();
    return { id, session };
  }
  /** The live session of a cookie value; using it extends its idle time. Expired sessions are removed. */
  session(id: string | undefined): Session | undefined {
    if (!id) return undefined;
    const digest = sha256(id), at = this.now();
    const session = this.data.sessions.find((item) => item.digest === digest);
    if (!session) return undefined;
    if (!this.live(session, at)) { this.prune(); this.saveLater(); return undefined; }
    session.lastSeenAt = at;
    this.touch();
    return session;
  }
  /** Whether a session found earlier is still live: not signed out, removed or expired. Does not count as a use. */
  isLive(session: Session): boolean { return this.data.sessions.includes(session) && this.live(session, this.now()); }
  async endSession(id: string): Promise<boolean> {
    const digest = sha256(id), before = this.data.sessions.length;
    this.data.sessions = this.data.sessions.filter((session) => session.digest !== digest);
    if (this.data.sessions.length === before) return false;
    await this.save(); return true;
  }
  private live(session: Session, at: number): boolean { return session.expiresAt > at && session.lastSeenAt + session.idleMs > at; }
  private prune(): void { const at = this.now(); this.data.sessions = this.data.sessions.filter((session) => this.live(session, at)); }
}

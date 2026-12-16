import { randomUUID } from 'node:crypto';
import { ControlError, type Project, type ProjectTeam } from '../types.js';
import { jsonObject } from '../validation.js';
import type { CodeHostProvider } from '../code-hosts.js';
import { actingUser, actorOf, OIDC_METHOD, type Principal } from './authentication.js';
import { DEFAULT_TEAM_ID, TEAM_ROLES, type AuthStore, type AuthUser, type GroupMapping, type Team, type TeamRole, type UserIdentity } from './store.js';

/**
 * Users, teams and roles of a multi-user service: the one owner of who belongs to which team with which role, and of
 * which team owns a project. Roles are a system administrator (`AuthUser.admin`) and, per team, `admin`, `member` or
 * `viewer`. A person's role in a team is the highest of its sources: added by hand, a group mapping that matches a
 * group their sign-in method reported (IdP group claims, code host organizations and teams), and the team's role for
 * everyone. Group memberships are not stored: they follow the groups of the latest sign-in and the team's mappings,
 * so a changed mapping applies at once and a person who left a group leaves the team at their next sign-in.
 * Every project belongs to a team; projects without one belong to the default team, so a one-team installation needs
 * no setup. A team may limit how many agents its projects run at once (`maxConcurrent`); only a system administrator
 * sets it, and the run launcher checks it together with the global and project limits. Single-user mode has no directory.
 */

export { DEFAULT_TEAM_ID, TEAM_ROLES, type Team, type TeamRole } from './store.js';
export type MembershipSource = { kind: 'manual' | 'everyone'; role: TeamRole } | { kind: 'group'; role: TeamRole; method: string; group: string };
export interface Membership { teamId: string; role: TeamRole; sources: MembershipSource[] }
export interface UserView {
  id: string; name: string; email?: string; login?: string; admin: boolean;
  /**
   * Each account of the person, with the groups it reported last time; a code host's is also their linked account there.
   * `linkedBy`: an administrator linked it (the person did not prove it), so it only names them on triggers and does not sign in.
   */
  identities: { method: string; login?: string; groups: string[]; linkedBy?: string }[];
  teams: Membership[]; createdAt: string; lastSignInAt: string;
}
export interface TeamView {
  id: string; name: string; description?: string; everyone?: TeamRole; groups: GroupMapping[]; maxConcurrent?: number;
  /** Everyone with a role in the team, whatever the source. */
  members: { userId: string; role: TeamRole; sources: MembershipSource[] }[];
  projectIds: string[]; isDefault: boolean; createdAt: string; updatedAt: string;
}
export interface DirectoryDependencies {
  /** The sign-in methods group mappings may name (`oidc` and the code host id). */
  methods(): { id: string; name: string }[];
  projects(): readonly Project[];
  /** A project or the general workspace; throws 404 for an unknown id. */
  project(projectId: string): Project;
  setProjectTeam(projectId: string, teamId: string | undefined): Project;
  /** A registered code host, whose accounts can be linked to people. */
  codeHost(id: string): CodeHostProvider | undefined;
  audit(type: string, message: string, data?: Record<string, unknown>): void;
  /** Checks a team's limit on concurrent runs against the bound of the execution mode (ExecutionBackendsService.concurrencyLimit). */
  concurrencyLimit(value: unknown): number;
  /** A team's name or limit changed: what the service shows and counts per project's team (`projectTeam`) changed. */
  teamsChanged(): void;
}

const MAX_TEAMS = 1_000, MAX_GROUPS = 200, MAX_MEMBERS = 10_000;
const rank = (role: TeamRole): number => TEAM_ROLES.indexOf(role);
export const isTeamRole = (value: unknown): value is TeamRole => typeof value === 'string' && (TEAM_ROLES as readonly string[]).includes(value);
/** Whether `role` is `minimum` or a higher role. */
export const roleAtLeast = (role: TeamRole | undefined, minimum: TeamRole): boolean => role !== undefined && rank(role) >= rank(minimum);
function teamRole(value: unknown, name: string): TeamRole {
  if (!isTeamRole(value)) throw new ControlError(`${name} must be one of ${TEAM_ROLES.join(', ')}.`);
  return value;
}
const fold = (value: string): string => value.trim().toLowerCase();

/** The groups a sign-in method reported; accounts from before teams existed kept them only on the user. */
function identityGroups(user: AuthUser, identity: UserIdentity): string[] { return identity.groups ?? (user.identities.length === 1 ? user.groups : []); }

/** A person's role in each team they belong to, with where it comes from. */
export function membershipsOf(user: AuthUser, teams: readonly Team[]): Membership[] {
  const result: Membership[] = [];
  for (const team of teams) {
    const sources: MembershipSource[] = [];
    if (team.everyone) sources.push({ kind: 'everyone', role: team.everyone });
    const manual = team.members.find((member) => member.userId === user.id);
    if (manual) sources.push({ kind: 'manual', role: manual.role });
    for (const mapping of team.groups) if (user.identities.some((identity) => identity.method === mapping.method && identityGroups(user, identity).includes(mapping.group))) sources.push({ kind: 'group', role: mapping.role, method: mapping.method, group: mapping.group });
    if (sources.length) result.push({ teamId: team.id, role: sources.reduce<TeamRole>((best, source) => rank(source.role) > rank(best) ? source.role : best, sources[0]!.role), sources });
  }
  return result;
}

export class Directory {
  constructor(private readonly store: AuthStore, private readonly deps: DirectoryDependencies) {}

  // Reading

  /**
   * Who the principal is in the directory: system administrators (also the control token and break-glass) manage
   * everything. A personal API token is its owner (auth/permissions.ts lets only a token with the admin scope reach
   * administration); a service token is nobody here.
   */
  isSystemAdmin(principal: Principal): boolean { return principal.kind === 'control-token' || !!actingUser(principal)?.admin; }
  /** The principal's role in a team: a system administrator counts as the team's admin. */
  roleIn(principal: Principal, teamId: string): TeamRole | undefined {
    if (this.isSystemAdmin(principal)) return 'admin';
    const user = actingUser(principal);
    return user && membershipsOf(user, this.store.teams).find((membership) => membership.teamId === teamId)?.role;
  }
  memberships(user: AuthUser): Membership[] { return membershipsOf(user, this.store.teams); }
  /** The teams a person belongs to and their role in each, for their own session. */
  teamRoles(user: AuthUser): { id: string; name: string; role: TeamRole }[] { return this.memberships(user).map(({ teamId, role }) => ({ id: teamId, name: this.findTeam(teamId).name, role })); }
  /** The person a code host account is linked to, by the host's stable account id (never the login, which can be renamed). */
  userOfAccount(hostId: string, accountId: string): AuthUser | undefined { return accountId ? this.store.userOf({ method: hostId, subject: accountId }) : undefined; }
  /** The team that owns a project; a project without one, or whose team was lost, belongs to the default team. */
  teamOf(project: Project): string { return project.teamId && this.store.teams.some((team) => team.id === project.teamId) ? project.teamId : DEFAULT_TEAM_ID; }
  /** The team that owns a project, with its limit on concurrent runs: what the run launcher counts and the project settings show. */
  projectTeam(project: Project): ProjectTeam {
    const teamId = this.teamOf(project), team = this.store.teams.find((item) => item.id === teamId)!;
    return { id: team.id, name: team.name, ...(team.maxConcurrent ? { maxConcurrent: team.maxConcurrent } : {}) };
  }

  /** System administrators see every team; a team admin sees the teams they manage. */
  teams(principal: Principal): TeamView[] { return this.store.teams.filter((team) => roleAtLeast(this.roleIn(principal, team.id), 'admin')).map((team) => this.teamView(team)); }
  team(principal: Principal, reference: string): TeamView { const team = this.findTeam(reference); this.requireTeamAdmin(principal, team); return this.teamView(team); }
  /**
   * The people who signed in; system administrators and team admins (who add them to their teams) may list them. A team
   * admin sees everyone's name and login, but the email, sign-in groups and memberships only as far as the teams they
   * manage reach.
   */
  users(principal: Principal): UserView[] {
    if (this.isSystemAdmin(principal)) return this.store.users.map((user) => this.userView(user));
    const managed = new Set(this.store.teams.filter((team) => this.roleIn(principal, team.id) === 'admin').map((team) => team.id));
    if (!managed.size) throw new ControlError('Only administrators may list users.', 403);
    return this.store.users.map((user) => {
      const view = this.userView(user), teams = view.teams.filter((membership) => managed.has(membership.teamId));
      const { email: _email, ...rest } = view;
      return { ...rest, ...(teams.length && view.email ? { email: view.email } : {}), identities: view.identities.map(({ groups: _groups, ...identity }) => ({ ...identity, groups: [] })), teams };
    });
  }

  // Changing

  async createTeam(principal: Principal, input: unknown): Promise<TeamView> {
    this.requireSystemAdmin(principal);
    const value = jsonObject(input), at = new Date().toISOString();
    if (this.store.teams.length >= MAX_TEAMS) throw new ControlError(`A service has at most ${MAX_TEAMS} teams.`, 409);
    const team: Team = { id: `team_${randomUUID()}`, name: '', groups: [], members: [], createdAt: at, updatedAt: at };
    this.apply(team, { ...value, name: value.name ?? '' });
    await this.store.update(({ teams }) => { teams.push(team); });
    this.audit(principal, 'team.created', `created team ${team.name}`, { teamId: team.id, ...(team.maxConcurrent ? { maxConcurrent: team.maxConcurrent } : {}) });
    return this.teamView(team);
  }
  /**
   * Changes a team's name, description, role for everyone, group mappings, (replacing the list) its hand-added members,
   * or its limit on concurrent runs. The limit shares one controller between teams, so a team admin cannot raise it.
   */
  async updateTeam(principal: Principal, reference: string, input: unknown): Promise<TeamView> {
    const team = this.findTeam(reference), value = jsonObject(input);
    this.requireTeamAdmin(principal, team);
    const next = structuredClone(team);
    this.apply(next, value);
    // The role for everyone reaches every signed-in person, so only a system administrator makes everyone a team admin.
    if (next.everyone === 'admin' && team.everyone !== 'admin') this.requireSystemAdmin(principal, 'Only a system administrator may make everyone an admin of a team.');
    if (next.maxConcurrent !== team.maxConcurrent) this.requireSystemAdmin(principal, 'Only a system administrator may change the agent limit of a team.');
    const changed = (['name', 'description', 'everyone', 'groups', 'members', 'maxConcurrent'] as const).filter((key) => JSON.stringify(team[key]) !== JSON.stringify(next[key]));
    if (!changed.length) return this.teamView(team);
    next.updatedAt = new Date().toISOString();
    await this.store.update(({ teams }) => { teams[teams.indexOf(team)] = next; });
    const limit = changed.includes('maxConcurrent') ? { maxConcurrent: next.maxConcurrent ?? null, previousMaxConcurrent: team.maxConcurrent ?? null } : {};
    this.audit(principal, 'team.changed', `changed ${changed.join(', ')} of team ${next.name}`, { teamId: next.id, changed, ...limit });
    if (changed.includes('name') || changed.includes('maxConcurrent')) this.deps.teamsChanged();
    return this.teamView(next);
  }
  async deleteTeam(principal: Principal, reference: string): Promise<void> {
    const team = this.findTeam(reference);
    this.requireSystemAdmin(principal);
    if (team.id === DEFAULT_TEAM_ID) throw new ControlError('The default team cannot be deleted.', 409);
    const owned = this.deps.projects().filter((project) => this.teamOf(project) === team.id);
    if (owned.length) throw new ControlError(`Team ${team.name} owns ${owned.length} project(s); move them to another team first.`, 409);
    // The team's service tokens go with it.
    await this.store.update((records) => { records.teams.splice(records.teams.indexOf(team), 1); records.tokens = records.tokens.filter((token) => token.teamId !== team.id); });
    this.audit(principal, 'team.deleted', `deleted team ${team.name}`, { teamId: team.id });
  }
  /** Adds a person to a team by hand with a role, changes that role, or with `null` removes the hand-added membership. */
  async setMember(principal: Principal, teamReference: string, userReference: string, role: unknown): Promise<TeamView> {
    const team = this.findTeam(teamReference), user = this.findUser(userReference);
    this.requireTeamAdmin(principal, team);
    const value = role === null ? null : teamRole(role, 'role');
    if (value === null && !team.members.some((member) => member.userId === user.id)) throw new ControlError(`${user.name} was not added to team ${team.name} by hand; group mappings and the role for everyone are changed on the team.`, 409);
    if (value && !team.members.some((member) => member.userId === user.id) && team.members.length >= MAX_MEMBERS) throw new ControlError(`A team has at most ${MAX_MEMBERS} members added by hand.`, 409);
    await this.store.update(() => {
      team.members = team.members.filter((member) => member.userId !== user.id);
      if (value) team.members.push({ userId: user.id, role: value });
      team.updatedAt = new Date().toISOString();
    });
    this.audit(principal, 'team.member', value ? `gave ${user.name} the ${value} role in team ${team.name}` : `removed ${user.name} from team ${team.name}`, { teamId: team.id, userId: user.id, role: value });
    return this.teamView(team);
  }
  /** Makes a person a system administrator or takes it away; the last administrator stays one. */
  async setAdmin(principal: Principal, userReference: string, admin: unknown): Promise<UserView> {
    this.requireSystemAdmin(principal);
    if (typeof admin !== 'boolean') throw new ControlError('admin must be true or false.');
    const user = this.findUser(userReference);
    if (!admin && user.admin && this.admins() === 1) throw new ControlError(`${user.name} is the last administrator; make someone else an administrator first.`, 409);
    if (user.admin !== admin) {
      await this.store.update(() => { user.admin = admin; });
      this.audit(principal, 'user.admin', admin ? `made ${user.name} a system administrator` : `took system administration from ${user.name}`, { userId: user.id, admin });
    }
    return this.userView(user);
  }
  /** Removes a person, their sessions, personal API tokens and hand-added memberships. If AIWS_AUTH_ALLOWED still lets them in, signing in makes a new account. */
  async removeUser(principal: Principal, userReference: string): Promise<void> {
    this.requireSystemAdmin(principal);
    const user = this.findUser(userReference);
    if (actingUser(principal)?.id === user.id) throw new ControlError('You cannot remove your own account.', 409);
    if (user.admin && this.admins() === 1) throw new ControlError(`${user.name} is the last administrator.`, 409);
    await this.store.update((records) => {
      records.users.splice(records.users.indexOf(user), 1);
      records.sessions = records.sessions.filter((session) => session.userId !== user.id);
      records.tokens = records.tokens.filter((token) => token.userId !== user.id);
      for (const team of records.teams) team.members = team.members.filter((member) => member.userId !== user.id);
    });
    this.audit(principal, 'user.removed', `removed the account of ${user.name}`, { userId: user.id });
  }
  /**
   * Links a person's account on a code host, looked up there by login (or id) and kept by its stable id, so that their
   * comments and work items act as them. Only a system administrator links an account for someone, and such an account
   * only names its person on triggers: it never signs in (store.ts `signsIn`), since nobody proved it is theirs. People
   * link their own account by signing in with the host from the account menu; that one also signs them in.
   */
  async linkAccount(principal: Principal, userReference: string, hostId: string, input: unknown): Promise<UserView> {
    this.requireSystemAdmin(principal, 'Only a system administrator may link an account for someone; people link their own from the account menu.');
    const user = this.findUser(userReference), host = this.deps.codeHost(hostId), value = jsonObject(input);
    if (!host) throw new ControlError(`Unknown code host ${hostId}.`, 404);
    if (!host.users) throw new ControlError(`${host.name} cannot look up accounts; ${user.name} links theirs by signing in with ${host.name} from the account menu.`, 409);
    const reference = typeof value.account === 'string' ? value.account.trim() : '';
    if (!reference || reference.length > 100) throw new ControlError('account must be the login or id of the account on the code host.');
    const found = await host.users.lookup(reference);
    if (!found) throw new ControlError(`${host.name} has no account ${reference}.`, 404);
    if (typeof found.id !== 'string' || !found.id || typeof found.login !== 'string') throw new ControlError(`${host.name} returned no account id.`, 502);
    await this.store.linkIdentity(user.id, { method: host.id, subject: found.id, login: found.login, linkedBy: actingUser(principal)?.id ?? principal.kind, linkedAt: new Date().toISOString() });
    this.audit(principal, 'user.account.linked', `linked the ${host.name} account @${found.login} to ${user.name}`, { userId: user.id, method: host.id, account: found.login, accountId: found.id });
    return this.userView(user);
  }
  /** Unlinks a person's code host account: the person themselves or a system administrator. Their only way to sign in stays. */
  async unlinkAccount(principal: Principal, userReference: string, hostId: string): Promise<UserView> {
    const user = this.findUser(userReference);
    if (actingUser(principal)?.id !== user.id) this.requireSystemAdmin(principal, 'Only the person or a system administrator may unlink an account.');
    if (hostId === OIDC_METHOD) throw new ControlError('Single sign-on is not a linked account.', 409);
    const identity = await this.store.unlinkIdentity(user.id, hostId), name = this.deps.codeHost(hostId)?.name ?? hostId;
    this.audit(principal, 'user.account.unlinked', `unlinked the ${name} account ${identity.login ? `@${identity.login} ` : ''}from ${user.name}`, { userId: user.id, method: hostId, ...(identity.login ? { account: identity.login } : {}), accountId: identity.subject });
    return this.userView(user);
  }
  /** Moves a project to a team. */
  async setProjectTeam(principal: Principal, teamReference: string, projectId: string): Promise<TeamView> {
    this.requireSystemAdmin(principal);
    const team = this.findTeam(teamReference), project = this.deps.project(projectId);
    if (project.general) throw new ControlError('The general workspace belongs to the default team.', 409);
    if (this.teamOf(project) !== team.id) {
      this.deps.setProjectTeam(project.id, team.id === DEFAULT_TEAM_ID ? undefined : team.id);
      this.audit(principal, 'project.team', `moved project ${project.name} to team ${team.name}`, { projectId: project.id, teamId: team.id });
    }
    return this.teamView(team);
  }

  /** A team by id or name (case-insensitive). */
  findTeam(reference: string): Team {
    const team = this.store.teams.find((item) => item.id === reference) ?? this.store.teams.find((item) => fold(item.name) === fold(reference));
    if (!team) throw new ControlError(`Team not found: ${reference}`, 404);
    return team;
  }
  /** A person by id, email or login (case-insensitive); several people with the same login need the id. */
  findUser(reference: string): AuthUser {
    const byId = this.store.user(reference);
    if (byId) return byId;
    const key = fold(reference), found = this.store.users.filter((user) => (user.email && fold(user.email) === key) || (user.login && fold(user.login) === key) || user.identities.some((identity) => identity.login && fold(identity.login) === key));
    if (found.length > 1) throw new ControlError(`Several people match ${reference}; use the user id.`, 409);
    if (!found[0]) throw new ControlError(`User not found: ${reference}`, 404);
    return found[0];
  }

  private requireSystemAdmin(principal: Principal, message = 'Only a system administrator may do this.'): void { if (!this.isSystemAdmin(principal)) throw new ControlError(message, 403); }
  private requireTeamAdmin(principal: Principal, team: Team): void { if (this.roleIn(principal, team.id) !== 'admin') throw new ControlError(`Only an admin of team ${team.name} may do this.`, 403); }
  private admins(): number { return this.store.users.filter((user) => user.admin).length; }
  private audit(principal: Principal, type: string, action: string, data: Record<string, unknown>): void {
    const actor = actorOf(principal);
    this.deps.audit(type, `${actor.name} ${action}.`, { ...data, ...actor.data });
  }

  /** Validates and applies the fields of a team the input names; throws before changing anything. */
  private apply(team: Team, value: Record<string, unknown>): void {
    const next: Partial<Team> = {}, cleared: ('description' | 'everyone' | 'maxConcurrent')[] = [];
    if (value.name !== undefined) {
      const name = typeof value.name === 'string' ? value.name.trim() : '';
      if (!name || name.length > 80) throw new ControlError('A team name must be 1 to 80 characters.');
      if (this.store.teams.some((other) => other.id !== team.id && fold(other.name) === fold(name))) throw new ControlError(`A team named ${name} already exists.`, 409);
      next.name = name;
    }
    if (value.description !== undefined) {
      if (value.description !== null && (typeof value.description !== 'string' || value.description.length > 500)) throw new ControlError('description must be text, at most 500 characters.');
      const description = typeof value.description === 'string' ? value.description.trim() : '';
      if (description) next.description = description; else cleared.push('description');
    }
    if (value.everyone === null || value.everyone === '') cleared.push('everyone');
    else if (value.everyone !== undefined) next.everyone = teamRole(value.everyone, 'everyone');
    if (value.maxConcurrent === null || value.maxConcurrent === '') cleared.push('maxConcurrent');
    else if (value.maxConcurrent !== undefined && value.maxConcurrent !== team.maxConcurrent) next.maxConcurrent = this.deps.concurrencyLimit(value.maxConcurrent);
    if (value.groups !== undefined) {
      if (!Array.isArray(value.groups) || value.groups.length > MAX_GROUPS) throw new ControlError(`groups must be a list of at most ${MAX_GROUPS} group mappings.`);
      const methods = new Set(this.deps.methods().map((method) => method.id)), seen = new Set<string>();
      next.groups = value.groups.map((entry: unknown) => {
        const mapping = jsonObject(entry), method = mapping.method, group = typeof mapping.group === 'string' ? mapping.group.trim() : '';
        if (typeof method !== 'string' || !methods.has(method)) throw new ControlError(`A group mapping's method must be a sign-in method of this service: ${[...methods].join(', ')}.`);
        if (!group || group.length > 200) throw new ControlError('A group mapping needs a group name of at most 200 characters.');
        const key = `${method}\n${group}`;
        if (seen.has(key)) throw new ControlError(`Group ${group} of ${method} is mapped twice.`);
        seen.add(key);
        return { method, group, role: teamRole(mapping.role, 'A group mapping\'s role') };
      });
    }
    if (value.members !== undefined) {
      if (!Array.isArray(value.members) || value.members.length > MAX_MEMBERS) throw new ControlError(`members must be a list of at most ${MAX_MEMBERS} members.`);
      const seen = new Set<string>();
      next.members = value.members.map((entry: unknown) => {
        const member = jsonObject(entry);
        if (typeof member.userId !== 'string') throw new ControlError('A member needs a userId.');
        const user = this.findUser(member.userId);
        if (seen.has(user.id)) throw new ControlError(`${user.name} is listed twice.`);
        seen.add(user.id);
        return { userId: user.id, role: teamRole(member.role, 'A member\'s role') };
      });
    }
    Object.assign(team, next);
    for (const key of cleared) delete team[key];
  }

  private userView(user: AuthUser): UserView {
    return { id: user.id, name: user.name, ...(user.email ? { email: user.email } : {}), ...(user.login ? { login: user.login } : {}), admin: user.admin,
      identities: user.identities.map((identity) => ({ method: identity.method, ...(identity.login ? { login: identity.login } : {}), groups: identityGroups(user, identity), ...(identity.linkedBy ? { linkedBy: identity.linkedBy } : {}) })),
      teams: this.memberships(user), createdAt: user.createdAt, lastSignInAt: user.lastSignInAt };
  }
  private teamView(team: Team): TeamView {
    const members = this.store.users.flatMap((user) => membershipsOf(user, [team]).map((membership) => ({ userId: user.id, role: membership.role, sources: membership.sources })));
    return { id: team.id, name: team.name, ...(team.description ? { description: team.description } : {}), ...(team.everyone ? { everyone: team.everyone } : {}), ...(team.maxConcurrent ? { maxConcurrent: team.maxConcurrent } : {}), groups: structuredClone(team.groups), members,
      projectIds: this.deps.projects().filter((project) => this.teamOf(project) === team.id).map((project) => project.id), isDefault: team.id === DEFAULT_TEAM_ID, createdAt: team.createdAt, updatedAt: team.updatedAt };
  }
}

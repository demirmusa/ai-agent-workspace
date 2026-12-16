import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CSRF_HEADER } from '../auth/authentication.js';
import { AUTH_FILE, type AuthUser, type Team } from '../auth/store.js';
import { membershipsOf, roleAtLeast } from '../auth/directory.js';
import type { CodeHostProvider } from '../code-hosts.js';
import type { RunningControlServer } from '../server.js';
import { MASTER, oidcOptions, signInTestKit, signedIn } from './helpers/sign-in.js';

const { temporary, provider, boot, start, stop } = signInTestKit();

/** A JSON request with the control token (the CLI), or with a session cookie and its CSRF token (the browser). */
type Caller = { cookie: string; csrf: string } | 'token';
async function call(server: RunningControlServer, caller: Caller, path: string, method = 'GET', body?: unknown): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = caller === 'token' ? { authorization: `Bearer ${MASTER}` } : { cookie: caller.cookie, [CSRF_HEADER]: caller.csrf };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${server.url}/api${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}
const ok = async (request: Promise<{ status: number; body: any }>): Promise<any> => { const result = await request; expect(result.status, JSON.stringify(result.body)).toBeLessThan(300); return result.body; };
function project(server: RunningControlServer, name: string): string {
  const folder = join(temporary(), name); mkdirSync(folder);
  return server.service.createProject({ name, repositoryPath: folder }).id;
}

describe('users, teams and roles', () => {
  it('needs no setup with one team: the default team owns every project and everyone who signs in is a member', async () => {
    const idp = await provider(), { server } = await boot(oidcOptions(idp), MASTER);
    const projectId = project(server, 'alpha');
    const ada = await signedIn(server, idp);
    expect(ada.session.user.teams).toEqual([{ id: 'default', name: 'Default', role: 'member' }]);
    const [team] = await ok(call(server, 'token', '/teams'));
    expect(team).toMatchObject({ id: 'default', name: 'Default', everyone: 'member', isDefault: true, groups: [], projectIds: [projectId] });
    expect(team.members).toEqual([{ userId: ada.session.user.id, role: 'member', sources: [{ kind: 'everyone', role: 'member' }] }]);
    expect(server.service.project(projectId).teamId).toBeUndefined();
  });

  it('syncs team membership from IdP group claims at every sign-in, next to members added by hand', async () => {
    const idp = await provider(), { server } = await boot(oidcOptions(idp), MASTER);
    const engineering = await ok(call(server, 'token', '/teams', 'POST', { name: 'Engineering', description: 'Builds things', groups: [{ method: 'oidc', group: 'engineering', role: 'member' }, { method: 'oidc', group: 'leads', role: 'admin' }] }));
    expect(engineering).toMatchObject({ name: 'Engineering', description: 'Builds things', groups: [{ method: 'oidc', group: 'engineering', role: 'member' }, { method: 'oidc', group: 'leads', role: 'admin' }], members: [], isDefault: false });
    const role = async (claims: Record<string, unknown>) => (await signedIn(server, idp, claims)).session.user.teams.find((team: any) => team.id === engineering.id)?.role;
    expect(await role({ groups: ['engineering'] })).toBe('member');
    expect(await role({ groups: ['engineering', 'leads'] })).toBe('admin');
    // Leaving the groups at the identity provider ends the membership at the next sign-in.
    expect(await role({ groups: [] })).toBeUndefined();
    // A member added by hand stays, whatever the groups say; the highest role of all sources counts.
    const userId = server.auth.store!.users[0]!.id;
    await ok(call(server, 'token', `/teams/${engineering.id}/members/${userId}`, 'PUT', { role: 'viewer' }));
    expect(await role({ groups: [] })).toBe('viewer');
    expect(await role({ groups: ['engineering'] })).toBe('member');
    const view = await ok(call(server, 'token', `/teams/${engineering.id}`));
    expect(view.members).toEqual([{ userId, role: 'member', sources: [{ kind: 'manual', role: 'viewer' }, { kind: 'group', role: 'member', method: 'oidc', group: 'engineering' }] }]);
    // A changed mapping applies at once to the groups of the latest sign-in.
    await ok(call(server, 'token', `/teams/${engineering.id}`, 'PATCH', { groups: [{ method: 'oidc', group: 'engineering', role: 'admin' }] }));
    expect((await ok(call(server, 'token', `/teams/${engineering.id}`))).members[0].role).toBe('admin');
    // Removing the hand-added membership leaves the group membership; a group member cannot be removed by hand.
    await ok(call(server, 'token', `/teams/${engineering.id}/members/${userId}`, 'DELETE'));
    expect((await call(server, 'token', `/teams/${engineering.id}/members/${userId}`, 'DELETE')).status).toBe(409);
    expect((await ok(call(server, 'token', '/users')))[0]).toMatchObject({ identities: [{ method: 'oidc', groups: ['engineering'] }], teams: [{ teamId: 'default', role: 'member' }, { teamId: engineering.id, role: 'admin', sources: [{ kind: 'group' }] }] });
    // Mappings name a sign-in method of this service, a group and a role.
    for (const groups of [[{ method: 'github', group: 'acme', role: 'member' }], [{ method: 'oidc', group: '', role: 'member' }], [{ method: 'oidc', group: 'x', role: 'owner' }], [{ method: 'oidc', group: 'x', role: 'member' }, { method: 'oidc', group: 'x', role: 'admin' }]])
      expect((await call(server, 'token', `/teams/${engineering.id}`, 'PATCH', { groups })).status).toBe(400);
  });

  it('maps code host organizations and teams the same way, without code host specific code', async () => {
    const idp = await provider(), { server } = await boot(oidcOptions(idp, { codeHost: 'forge', allowed: ['*'] }), MASTER);
    const host: CodeHostProvider = { id: 'forge', name: 'Forge', signIn: { authorizationUrl: ({ state }) => `https://forge.example/oauth?state=${state}`, complete: async () => ({ subject: '42', login: 'octo', name: 'Octo Cat', groups: ['acme', 'acme/devs'] }) } };
    server.service.codeHosts.register('acme.forge', host);
    const devs = await ok(call(server, 'token', '/teams', 'POST', { name: 'Devs', groups: [{ method: 'forge', group: 'acme/devs', role: 'viewer' }, { method: 'oidc', group: 'acme/devs', role: 'admin' }] }));
    const login = await fetch(`${server.url}/auth/login/forge`, { redirect: 'manual' }), state = new URL(login.headers.get('location')!).searchParams.get('state')!;
    const callback = await fetch(`${server.url}/auth/callback/forge?code=c&state=${state}`, { redirect: 'manual', headers: { cookie: `aiws-login=${state}` } });
    const cookie = `aiws-session=${/aiws-session=([^;]+)/.exec(callback.headers.getSetCookie().join(';'))![1]}`;
    const me = await (await fetch(`${server.url}/api/auth/session`, { headers: { cookie } })).json() as any;
    // The same group name from another method does not count: mappings belong to one sign-in method.
    expect(me.user.teams).toEqual([{ id: 'default', name: 'Default', role: 'member' }, { id: devs.id, name: 'Devs', role: 'viewer' }]);
  });

  it('lets only administrators assign roles: team admins manage their own team, system administrators everything', async () => {
    const idp = await provider(), { server, data } = await boot(oidcOptions(idp), MASTER);
    const ada = await signedIn(server, idp, { sub: 'ada', email: 'ada@example.com', name: 'Ada', groups: [] });
    const bob = await signedIn(server, idp, { sub: 'bob', email: 'bob@example.com', name: 'Bob', groups: [] });
    const adaId = ada.session.user.id, bobId = bob.session.user.id;
    // A member can neither list people nor change roles.
    expect((await call(server, ada, '/users')).status).toBe(403);
    expect((await call(server, ada, '/teams')).body).toEqual([]);
    expect((await call(server, ada, '/teams', 'POST', { name: 'Mine' })).status).toBe(403);
    expect((await call(server, ada, `/users/${adaId}`, 'PATCH', { admin: true })).status).toBe(403);
    expect((await call(server, ada, `/teams/default/members/${adaId}`, 'PUT', { role: 'admin' })).status).toBe(403);
    // The CLI (control token) is a system administrator; people are found by id, email or login.
    const team = await ok(call(server, 'token', '/teams', 'POST', { name: 'Platform' }));
    expect((await call(server, 'token', '/teams', 'POST', { name: 'platform' })).status).toBe(409);
    expect((await call(server, 'token', '/teams', 'POST', { name: ' ' })).status).toBe(400);
    expect((await ok(call(server, 'token', `/teams/Platform/members/ada@example.com`, 'PUT', { role: 'admin' }))).members).toEqual([{ userId: adaId, role: 'admin', sources: [{ kind: 'manual', role: 'admin' }] }]);
    expect((await call(server, 'token', `/teams/Platform/members/ada@example.com`, 'PUT', { role: 'owner' })).status).toBe(400);
    expect((await call(server, 'token', `/teams/Platform/members/nobody@example.com`, 'PUT', { role: 'member' })).status).toBe(404);
    // A team admin sees and manages their team only, and may list people to add them.
    expect((await ok(call(server, ada, '/teams'))).map((item: any) => item.id)).toEqual([team.id]);
    expect((await ok(call(server, ada, '/users'))).map((user: any) => user.name)).toEqual(['Ada', 'Bob']);
    expect((await ok(call(server, ada, `/teams/${team.id}`, 'PATCH', { members: [{ userId: adaId, role: 'admin' }, { userId: bobId, role: 'viewer' }], everyone: 'viewer' }))).members.map((member: any) => [member.userId, member.role])).toEqual([[adaId, 'admin'], [bobId, 'viewer']]);
    expect((await call(server, ada, `/teams/default`, 'PATCH', { name: 'Taken over' })).status).toBe(403);
    expect((await call(server, ada, `/teams/${team.id}`, 'DELETE')).status).toBe(403);
    expect((await call(server, bob, `/teams/${team.id}`, 'PATCH', { name: 'Bob was here' })).status).toBe(403);
    // A browser request still needs its CSRF token.
    expect((await call(server, { cookie: ada.cookie, csrf: 'wrong' }, `/teams/${team.id}`, 'PATCH', { name: 'X' })).status).toBe(403);
    // System administrators: made by an administrator, never fewer than one.
    expect((await ok(call(server, 'token', `/users/${adaId}`, 'PATCH', { admin: true }))).admin).toBe(true);
    expect((await call(server, ada, `/users/${adaId}`, 'PATCH', { admin: false })).status).toBe(409);
    expect((await call(server, ada, `/users/${adaId}`, 'DELETE')).status).toBe(409);
    expect((await call(server, ada, `/users/${adaId}`, 'PATCH', { admin: 'yes' })).status).toBe(400);
    expect((await ok(call(server, ada, '/teams'))).map((item: any) => item.name)).toEqual(['Default', 'Platform']);
    // Project ownership: only system administrators move projects; a team that owns projects cannot be deleted.
    const projectId = project(server, 'beta');
    expect((await call(server, bob, `/teams/${team.id}/projects/${projectId}`, 'PUT', {})).status).toBe(403);
    expect((await ok(call(server, ada, `/teams/${team.id}/projects/${projectId}`, 'PUT', {}))).projectIds).toEqual([projectId]);
    expect(server.service.project(projectId).teamId).toBe(team.id);
    expect((await call(server, ada, `/teams/${team.id}`, 'DELETE')).status).toBe(409);
    expect((await call(server, ada, '/teams/default', 'DELETE')).status).toBe(409);
    expect((await call(server, ada, '/teams/Platform/projects/project_general', 'PUT', {})).status).toBe(409);
    // Removing a person ends their sessions and hand-added memberships.
    await ok(call(server, ada, `/users/${bobId}`, 'DELETE'));
    expect((await fetch(`${server.url}/api/state`, { headers: { cookie: bob.cookie } })).status).toBe(401);
    expect((await ok(call(server, ada, `/teams/${team.id}`))).members.map((member: any) => member.userId)).toEqual([adaId]);
    const events = server.service.snapshot().events.map((event) => [event.type, event.message]);
    expect(events).toEqual(expect.arrayContaining([['team.created', 'The control token created team Platform.'], ['team.member', 'The control token gave Ada the admin role in team Platform.'], ['team.changed', 'Ada changed everyone, members of team Platform.'], ['user.admin', 'The control token made Ada a system administrator.'], ['project.team', 'Ada moved project beta to team Platform.'], ['user.removed', 'Ada removed the account of Bob.']]));
    // Teams, roles and ownership survive a restart.
    await stop(server);
    const restarted = await start(data, oidcOptions(idp), MASTER);
    expect(restarted.service.project(projectId).teamId).toBe(team.id);
    expect((await ok(call(restarted, ada, '/teams'))).map((item: any) => [item.name, item.projectIds])).toEqual([['Default', []], ['Platform', [projectId]]]);
    // Moving the project back to the default team clears the field; then the team can go.
    await ok(call(restarted, ada, `/teams/default/projects/${projectId}`, 'PUT', {}));
    expect(restarted.service.project(projectId).teamId).toBeUndefined();
    await ok(call(restarted, ada, `/teams/${team.id}`, 'DELETE'));
    expect(JSON.parse(readFileSync(join(data, AUTH_FILE), 'utf8')).teams.map((item: Team) => item.id)).toEqual(['default']);
  });

  it('keeps single-user mode without users and teams', async () => {
    const { server, data } = await boot(null);
    for (const path of ['/api/users', '/api/teams']) {
      const response = await fetch(`${server.url}${path}`);
      expect(response.status).toBe(404); expect((await response.json() as any).error).toMatch(/only with sign-in/);
    }
    expect(existsSync(join(data, AUTH_FILE))).toBe(false);
  });

  it('computes the role from every source, highest first', () => {
    const at = new Date(0).toISOString();
    const user: AuthUser = { id: 'u', name: 'U', groups: ['old'], admin: false, identities: [{ method: 'oidc', subject: 's' }], createdAt: at, lastSignInAt: at };
    const team = (extra: Partial<Team>): Team => ({ id: 't', name: 'T', groups: [], members: [], createdAt: at, updatedAt: at, ...extra });
    expect(membershipsOf(user, [team({})])).toEqual([]);
    expect(membershipsOf(user, [team({ everyone: 'viewer', members: [{ userId: 'u', role: 'member' }] })])[0]!.role).toBe('member');
    // An account from before teams existed keeps its groups on the user only; they count for its single identity.
    expect(membershipsOf(user, [team({ groups: [{ method: 'oidc', group: 'old', role: 'admin' }] })])[0]!.role).toBe('admin');
    expect(roleAtLeast('admin', 'member')).toBe(true); expect(roleAtLeast('viewer', 'member')).toBe(false); expect(roleAtLeast(undefined, 'viewer')).toBe(false);
  });
});

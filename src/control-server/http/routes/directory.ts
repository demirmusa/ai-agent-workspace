import { ControlError } from '../../types.js';
import type { Directory } from '../../auth/directory.js';
import type { ProviderCredentials } from '../../auth/provider-credentials.js';
import { route, type Route, type RouteContext } from './context.js';

/**
 * /api/users and /api/teams: people, teams, roles and project ownership of a multi-user service (auth/directory.ts checks
 * who may change what), and each team's provider credentials and usage (auth/provider-credentials.ts).
 */
function directory(c: RouteContext): Directory {
  if (!c.app.directory) throw new ControlError('Users and teams exist only with sign-in: set AIWS_AUTH_OIDC_ISSUER or AIWS_AUTH_CODE_HOST.', 404);
  return c.app.directory;
}

function credentials(c: RouteContext): ProviderCredentials {
  if (!c.app.credentials) throw new ControlError('Team provider credentials exist only with sign-in: set AIWS_AUTH_OIDC_ISSUER or AIWS_AUTH_CODE_HOST. A single-user service takes them from its environment.', 404);
  return c.app.credentials;
}

export const directoryRoutes: readonly Route[] = [
  route('GET', 'users', (c) => c.send(200, directory(c).users(c.principal))),
  route('PATCH', 'users/:user', async (c) => { const users = directory(c), body = await c.body() as { admin?: unknown } | null; return c.send(200, await users.setAdmin(c.principal, c.args.user!, body?.admin)); }),
  route('DELETE', 'users/:user', async (c) => { await directory(c).removeUser(c.principal, c.args.user!); return c.ok(); }),
  // A person's linked code host accounts (auth/directory.ts): a system administrator links one by its login; the person or an administrator unlinks it.
  route('PUT', 'users/:user/accounts/:host', async (c) => { const users = directory(c); return c.send(200, await users.linkAccount(c.principal, c.args.user!, c.args.host!, await c.body())); }),
  route('DELETE', 'users/:user/accounts/:host', async (c) => c.send(200, await directory(c).unlinkAccount(c.principal, c.args.user!, c.args.host!))),
  route('GET', 'teams', (c) => c.send(200, directory(c).teams(c.principal))),
  route('POST', 'teams', async (c) => { const teams = directory(c); return c.send(201, await teams.createTeam(c.principal, await c.body())); }),
  route('GET', 'teams/:team', (c) => c.send(200, directory(c).team(c.principal, c.args.team!))),
  route('PATCH', 'teams/:team', async (c) => { const teams = directory(c); return c.send(200, await teams.updateTeam(c.principal, c.args.team!, await c.body())); }),
  route('DELETE', 'teams/:team', async (c) => { await directory(c).deleteTeam(c.principal, c.args.team!); return c.ok(); }),
  route('PUT', 'teams/:team/members/:user', async (c) => { const teams = directory(c), body = await c.body() as { role?: unknown } | null; return c.send(200, await teams.setMember(c.principal, c.args.team!, c.args.user!, body?.role)); }),
  route('DELETE', 'teams/:team/members/:user', async (c) => c.send(200, await directory(c).setMember(c.principal, c.args.team!, c.args.user!, null))),
  route('PUT', 'teams/:team/projects/:project', async (c) => { const teams = directory(c); await c.body(); return c.send(200, await teams.setProjectTeam(c.principal, c.args.team!, c.args.project!)); }),
  // A team's provider credentials (auth/provider-credentials.ts): values are write-only; replies show which variables are set.
  route('GET', 'teams/:team/credentials', (c) => c.send(200, credentials(c).view(c.principal, c.args.team!))),
  route('PATCH', 'teams/:team/credentials', async (c) => { const store = credentials(c); return c.send(200, await store.setPolicy(c.principal, c.args.team!, await c.body())); }),
  route('PUT', 'teams/:team/credentials/:variable', async (c) => { const store = credentials(c); return c.send(200, await store.set(c.principal, c.args.team!, c.args.variable!, await c.body())); }),
  route('DELETE', 'teams/:team/credentials/:variable', async (c) => c.send(200, await credentials(c).remove(c.principal, c.args.team!, c.args.variable!))),
  route('GET', 'teams/:team/usage', (c) => c.send(200, credentials(c).usage(c.principal, c.args.team!, c.query.get('days')))),
];

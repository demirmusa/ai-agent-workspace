import { ControlError } from '../../types.js';
import type { Directory } from '../../auth/directory.js';
import type { RouteContext, RouteHandler } from './context.js';

/** /api/users and /api/teams: people, teams, roles and project ownership of a multi-user service (auth/directory.ts checks who may change what). */
function directory(c: RouteContext): Directory {
  if (!c.app.directory) throw new ControlError('Users and teams exist only with sign-in: set AIWS_AUTH_OIDC_ISSUER or AIWS_AUTH_CODE_HOST.', 404);
  return c.app.directory;
}

export const directoryRoutes: Record<string, RouteHandler> = {
  async users(c) {
    const users = directory(c), id = c.id;
    if (!id && c.method === 'GET') return c.send(200, users.users(c.principal));
    if (!id || c.action) return false;
    if (c.method === 'PATCH') { const body = await c.body() as { admin?: unknown } | null; return c.send(200, await users.setAdmin(c.principal, id, body?.admin)); }
    if (c.method === 'DELETE') { await users.removeUser(c.principal, id); return c.ok(); }
    return false;
  },
  async teams(c) {
    const teams = directory(c), id = c.id, item = c.parts[4];
    if (!id) {
      if (c.method === 'GET') return c.send(200, teams.teams(c.principal));
      if (c.method === 'POST') return c.send(201, await teams.createTeam(c.principal, await c.body()));
      return false;
    }
    if (!c.action) {
      if (c.method === 'GET') return c.send(200, teams.team(c.principal, id));
      if (c.method === 'PATCH') return c.send(200, await teams.updateTeam(c.principal, id, await c.body()));
      if (c.method === 'DELETE') { await teams.deleteTeam(c.principal, id); return c.ok(); }
      return false;
    }
    if (!item || c.parts[5]) return false;
    if (c.action === 'members' && c.method === 'PUT') { const body = await c.body() as { role?: unknown } | null; return c.send(200, await teams.setMember(c.principal, id, item, body?.role)); }
    if (c.action === 'members' && c.method === 'DELETE') return c.send(200, await teams.setMember(c.principal, id, item, null));
    if (c.action === 'projects' && c.method === 'PUT') { await c.body(); return c.send(200, await teams.setProjectTeam(c.principal, id, item)); }
    return false;
  },
};

import { describe, expect, it } from 'vitest';
import { mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '../../shared/core/hash.js';
import { API_TOKEN_PATTERN, ApiTokens, PERSONAL_TOKEN_PREFIX, SERVICE_TOKEN_PREFIX, type TokenRoles } from '../auth/api-tokens.js';
import { CSRF_HEADER, type Principal } from '../auth/authentication.js';
import { AUTH_FILE, AuthStore, type AuthUser } from '../auth/store.js';
import { requiredScope } from '../auth/permissions.js';
import { startControlServer } from '../server.js';
import { MASTER, call, ok, oidcOptions, openStream, signInTestKit, signedIn, status } from './helpers/sign-in.js';

const { temporary, provider, boot } = signInTestKit();
const SHAPE = /^aiws_(?:pat|svc)_[A-Za-z0-9_-]{43}$/;

/** Every file of the data directory, to check that no token is kept anywhere. */
function dataText(directory: string): string {
  return readdirSync(directory, { recursive: true, encoding: 'utf8' }).map((name) => join(directory, name)).filter((path) => statSync(path).isFile()).map((path) => readFileSync(path, 'latin1')).join('\n');
}

describe('API tokens (unit)', () => {
  /** A store with one person, and roles where the person administers nothing. */
  function setup(admin = false) {
    let clock = Date.parse('2026-12-16T10:00:00Z');
    const directory = temporary(), store = new AuthStore(directory, () => clock), audits: { type: string; message: string; data?: Record<string, unknown> }[] = [];
    const user: AuthUser = { id: 'u1', name: 'Mia', groups: [], admin, identities: [], createdAt: '', lastSignInAt: '' };
    (store.users as AuthUser[]).push(user);
    const tokens = new ApiTokens(store, { audit: (type, message, data) => audits.push({ type, message, ...(data ? { data } : {}) }), now: () => clock });
    const roles: TokenRoles = { isSystemAdmin: (principal) => principal.kind === 'control-token' || (principal.kind === 'user' && principal.user.admin), roleIn: (principal) => principal.kind === 'control-token' ? 'admin' : undefined, findTeam: () => ({ id: 'default', name: 'Default' }) };
    const mia: Principal = { kind: 'user', user, session: {} as never };
    return { store, tokens, roles, mia, user, audits, directory, advance: (ms: number) => { clock += ms; } };
  }

  it('creates a random prefixed token, shows it once and keeps only its digest', async () => {
    const { store, tokens, roles, mia, audits, directory } = setup();
    const first = await tokens.create(mia, { name: 'laptop CLI', scopes: ['write'] }, roles), second = await tokens.create(mia, { name: 'desktop' }, roles);
    expect(first.token).toMatch(SHAPE); expect(first.token.startsWith(PERSONAL_TOKEN_PREFIX)).toBe(true); expect(first.token).not.toBe(second.token);
    // `read` is always part of a token's scopes; no scope given means read only.
    expect(first.view).toMatchObject({ kind: 'personal', name: 'laptop CLI', scopes: ['read', 'write'], userId: 'u1', userName: 'Mia', createdBy: 'u1', expired: false, hint: `${PERSONAL_TOKEN_PREFIX}…${first.token.slice(-4)}` });
    expect(second.view.scopes).toEqual(['read']);
    expect(JSON.stringify(first.view)).not.toContain(first.token); expect('digest' in first.view).toBe(false);
    const stored = store.tokens[0]!;
    expect(stored.digest).toBe(sha256(first.token)); expect(JSON.stringify(stored)).not.toContain(first.token);
    await store.flush();
    const file = readFileSync(join(directory, AUTH_FILE), 'utf8');
    expect(file).toContain(stored.digest); expect(file).not.toContain(first.token); expect(file).not.toContain(second.token);
    // The list never shows a token either.
    expect(JSON.stringify(tokens.list(mia, roles))).not.toMatch(API_TOKEN_PATTERN);
    expect(audits.map((entry) => entry.type)).toEqual(['token.created', 'token.created']);
    expect(JSON.stringify(audits)).not.toContain(first.token);
    // Verification finds the token by its digest; a changed character or another prefix is not a token.
    expect(tokens.verify(first.token)?.token.id).toBe(first.view.id);
    expect(tokens.verify(`${first.token.slice(0, -1)}${first.token.endsWith('A') ? 'B' : 'A'}`)).toBeUndefined();
    expect(tokens.verify(first.token.replace(PERSONAL_TOKEN_PREFIX, SERVICE_TOKEN_PREFIX))).toBeUndefined();
    expect(tokens.verify(stored.digest)).toBeUndefined(); expect(tokens.verify(undefined)).toBeUndefined();
  });

  it('validates the name, scopes, expiry and kind, and lets no token create another', async () => {
    const { tokens, roles, mia } = setup();
    for (const input of [{ name: '' }, { name: 'x'.repeat(81) }, { name: 'a', scopes: ['root'] }, { name: 'a', scopes: 'write' }, { name: 'a', expiresInDays: 0 }, { name: 'a', expiresInDays: 1.5 }, { name: 'a', expiresInDays: 4000 }, { name: 'a', kind: 'robot' }]) {
      await expect(tokens.create(mia, input, roles), JSON.stringify(input)).rejects.toMatchObject({ statusCode: 400 });
    }
    const { token } = await tokens.create(mia, { name: 'a' }, roles), verified = tokens.verify(token)!;
    await expect(tokens.create({ kind: 'api-token', ...verified }, { name: 'b' }, roles)).rejects.toMatchObject({ statusCode: 403 });
    // The control token and the break-glass session are not people: they have no personal tokens.
    await expect(tokens.create({ kind: 'control-token' }, { name: 'b' }, roles)).rejects.toMatchObject({ statusCode: 403 });
    await expect(tokens.create({ kind: 'user', user: { id: 'break-glass', name: 'Break-glass', admin: true } as AuthUser, session: {} as never }, { name: 'b' }, roles)).rejects.toMatchObject({ statusCode: 403 });
    // A service token needs a team admin, and never has the admin scope.
    await expect(tokens.create(mia, { name: 'ci', kind: 'service', team: 'default' }, roles)).rejects.toMatchObject({ statusCode: 403 });
    await expect(tokens.create({ kind: 'control-token' }, { name: 'ci', kind: 'service', team: 'default', scopes: ['admin'] }, roles)).rejects.toMatchObject({ statusCode: 400 });
    await expect(tokens.create({ kind: 'control-token' }, { name: 'ci', kind: 'service', team: 'default', role: 'owner' }, roles)).rejects.toMatchObject({ statusCode: 400 });
    await expect(tokens.create({ kind: 'control-token' }, { name: 'ci', kind: 'service' }, roles)).rejects.toMatchObject({ statusCode: 400 });
    const service = await tokens.create({ kind: 'control-token' }, { name: 'ci', kind: 'service', team: 'default', role: 'viewer', scopes: ['write'] }, roles);
    expect(service.token.startsWith(SERVICE_TOKEN_PREFIX)).toBe(true);
    expect(service.view).toMatchObject({ kind: 'service', teamId: 'default', teamName: 'Default', role: 'viewer', scopes: ['read', 'write'], createdBy: null });
  });

  it('expires tokens, records their last use, and stops a revoked token or one whose owner left', async () => {
    const { store, tokens, roles, mia, user, audits, advance } = setup();
    const day = 24 * 60 * 60 * 1000, short = await tokens.create(mia, { name: 'short', expiresInDays: 1 }, roles), long = await tokens.create(mia, { name: 'long' }, roles);
    expect(short.view.expiresAt).toBe('2026-12-17T10:00:00.000Z'); expect(long.view.expiresAt).toBeUndefined();
    expect(short.view.lastUsedAt).toBeUndefined();
    advance(1000);
    expect(tokens.verify(short.token)?.user).toBe(user);
    expect(tokens.list(mia, roles).find((view) => view.id === short.view.id)?.lastUsedAt).toBe('2026-12-16T10:00:01.000Z');
    advance(day);
    expect(tokens.verify(short.token)).toBeUndefined();
    expect(tokens.list(mia, roles).find((view) => view.id === short.view.id)?.expired).toBe(true);
    expect(tokens.verify(long.token)).toBeDefined();
    // A verified token, as the event stream holds it, is checked again: revoked means gone.
    const held = tokens.verify(long.token)!.token;
    expect(tokens.current(held)).toBeDefined();
    // Someone else's token is not found, so nobody learns it exists.
    const other: Principal = { kind: 'user', user: { ...user, id: 'u2', name: 'Carl' }, session: {} as never };
    await expect(tokens.revoke(other, long.view.id, roles)).rejects.toMatchObject({ statusCode: 404 });
    await tokens.revoke(mia, long.view.id, roles);
    expect(tokens.verify(long.token)).toBeUndefined(); expect(tokens.current(held)).toBeUndefined();
    expect(audits.at(-1)).toMatchObject({ type: 'token.revoked', message: 'Mia revoked the personal token long.', data: { tokenId: long.view.id, by: 'u1' } });
    // A token of a person who was removed does not work, even if the record were left behind.
    const kept = await tokens.create(mia, { name: 'kept' }, roles);
    (store.users as AuthUser[]).splice(0, 1);
    expect(tokens.verify(kept.token)).toBeUndefined();
  });

  it('maps every route permission to the scope a token needs', () => {
    expect(requiredScope('public', 'POST')).toBeUndefined();
    expect([requiredScope('signed-in', 'GET'), requiredScope('signed-in', 'HEAD'), requiredScope('signed-in', 'POST'), requiredScope('signed-in', 'DELETE')]).toEqual(['read', 'read', 'write', 'write']);
    expect([requiredScope('system', 'GET'), requiredScope('directory', 'GET')]).toEqual(['admin', 'admin']);
    expect([requiredScope('view', 'POST'), requiredScope('run', 'POST'), requiredScope('answer', 'POST'), requiredScope('merge', 'POST'), requiredScope('manage', 'PATCH'), requiredScope('terminal', 'GET')]).toEqual(['read', 'write', 'write', 'write', 'write', 'terminal']);
    expect(requiredScope({ action: 'terminal' }, 'GET')).toBe('terminal');
  });
});

describe('API tokens on a multi-user service', () => {
  /** Team A owns project alpha, team B project beta; Mia is a member of A, Ada its admin, Carl a member of B, Root a system administrator. */
  async function service() {
    const idp = await provider(), { server, data } = await boot(oidcOptions(idp), MASTER);
    const folder = (name: string): string => { const path = join(temporary(), name); mkdirSync(path); return path; };
    const pa = server.service.createProject({ name: 'alpha', repositoryPath: folder('alpha') }).id, pb = server.service.createProject({ name: 'beta', repositoryPath: folder('beta') }).id;
    const a = await ok(call(server, 'token', '/teams', 'POST', { name: 'A' })), b = await ok(call(server, 'token', '/teams', 'POST', { name: 'B' }));
    await ok(call(server, 'token', `/teams/${a.id}/projects/${pa}`, 'PUT', {})); await ok(call(server, 'token', `/teams/${b.id}/projects/${pb}`, 'PUT', {}));
    await ok(call(server, 'token', '/teams/default', 'PATCH', { everyone: null }));
    const person = async (sub: string, team: string | null, role: string) => {
      const session = await signedIn(server, idp, { sub, email: `${sub}@example.com`, name: sub, groups: [] });
      if (team) await ok(call(server, 'token', `/teams/${team}/members/${session.session.user.id}`, 'PUT', { role }));
      return session;
    };
    const mia = await person('mia', a.id, 'member'), ada = await person('ada', a.id, 'admin'), carl = await person('carl', b.id, 'member'), root = await person('root', null, '');
    await ok(call(server, 'token', `/users/${root.session.user.id}`, 'PATCH', { admin: true }));
    const ta = server.service.createTask({ projectId: pa, title: 'Alpha work' }), tb = server.service.createTask({ projectId: pb, title: 'Beta secret' });
    /** A personal token of a signed-in person, created in the browser. */
    const personal = async (who: { cookie: string; csrf: string }, scopes: string[], extra: Record<string, unknown> = {}) => (await ok(call(server, who, '/tokens', 'POST', { name: `token ${scopes.join(' ')}`, scopes, ...extra }))) as { token: string; view: { id: string } };
    return { server, data, idp, pa, pb, a, b, mia, ada, carl, root, ta, tb, personal };
  }

  it('lets the CLI act as the person: their projects only, within the token\'s scopes, without a cookie or CSRF token', async () => {
    const { server, data, pa, pb, mia, ta, tb, personal } = await service();
    const reader = await personal(mia, ['read']), writer = await personal(mia, ['read', 'write']), terminal = await personal(mia, ['terminal']);
    expect(reader.token).toMatch(SHAPE);
    // Who the token is, as `aiws control whoami` shows it.
    const whoami = await ok(call(server, { bearer: writer.token }, '/auth/session'));
    expect(whoami.user).toMatchObject({ name: 'mia', method: 'api-token', admin: false }); expect(whoami.token).toMatchObject({ id: writer.view.id, kind: 'personal', scopes: ['read', 'write'] });
    expect(whoami.csrfToken).toBeUndefined();
    // Reading: only team A's records, as for Mia herself.
    const state = await ok(call(server, { bearer: reader.token }, '/state'));
    expect(state.projects.map((project: any) => project.id)).toEqual([pa]); expect(JSON.stringify(state)).not.toContain(tb.id);
    expect(state.access).toEqual({ roles: { [pa]: 'member' }, actions: { view: 'viewer' } });
    expect(await status(call(server, { bearer: reader.token }, `/tasks/${tb.id}`))).toBe(404);
    // Changing needs the write scope; terminals and files the terminal scope; administration the admin scope (and the role).
    expect(await status(call(server, { bearer: reader.token }, '/tasks', 'POST', { projectId: pa, title: 'x' }))).toBe(403);
    const created = await ok(call(server, { bearer: writer.token }, '/tasks', 'POST', { projectId: pa, title: 'From the CLI' }));
    expect(await status(call(server, { bearer: writer.token }, '/tasks', 'POST', { projectId: pb, title: 'x' }))).toBe(404);
    expect(await status(call(server, { bearer: writer.token }, `/tasks/${ta.id}`, 'PATCH', { title: 'Renamed' }))).toBe(200);
    expect(await status(call(server, { bearer: writer.token }, `/projects/${pa}/terminals`))).toBe(403);
    expect(await status(call(server, { bearer: terminal.token }, `/projects/${pa}/terminals`))).toBe(200);
    expect(await status(call(server, { bearer: terminal.token }, `/tasks/${ta.id}`, 'PATCH', { title: 'x' }))).toBe(403);
    expect(await status(call(server, { bearer: writer.token }, '/teams'))).toBe(403);
    expect((await call(server, { bearer: reader.token }, '/task-draft', 'PUT', { title: 'x' })).body.error).toMatch(/write scope/);
    // A token never creates a token, but lists and revokes its owner's.
    expect(await status(call(server, { bearer: writer.token }, '/tokens', 'POST', { name: 'more' }))).toBe(403);
    expect((await ok(call(server, { bearer: reader.token }, '/tokens'))).map((view: any) => view.id).sort()).toEqual([reader.view.id, writer.view.id, terminal.view.id].sort());
    expect(server.service.task(created.id).title).toBe('From the CLI');
    // No token is kept in the state, the journal or any file of the data directory.
    await server.auth.close();
    const everything = `${JSON.stringify(server.service.store.state)}\n${dataText(data)}`;
    for (const value of [reader.token, writer.token, terminal.token]) expect(everything).not.toContain(value);
    expect(everything).toContain(sha256(writer.token));
  });

  it('applies role changes and removal at once, and stops revoked and expired tokens', async () => {
    const { server, a, pa, mia, ada, root, carl, personal } = await service();
    const work = await personal(mia, ['write']), mine = await personal(mia, ['write']);
    expect(await status(call(server, { bearer: work.token }, '/tasks', 'POST', { projectId: pa, title: 'x' }))).toBe(201);
    // Mia becomes a viewer: her token can no longer change anything, whatever its scopes.
    await ok(call(server, 'token', `/teams/${a.id}/members/${mia.session.user.id}`, 'PUT', { role: 'viewer' }));
    expect(await status(call(server, { bearer: work.token }, '/tasks', 'POST', { projectId: pa, title: 'x' }))).toBe(403);
    // Others cannot revoke her token (not found); she can, from the browser or with the token itself; an administrator can too.
    expect(await status(call(server, carl, `/tokens/${work.view.id}`, 'DELETE'))).toBe(404);
    expect(await status(call(server, ada, `/tokens/${work.view.id}`, 'DELETE'))).toBe(404);
    expect(await status(call(server, { bearer: mine.token }, `/tokens/${mine.view.id}`, 'DELETE'))).toBe(200);
    expect((await call(server, { bearer: mine.token }, '/state')).status).toBe(401);
    expect(await status(call(server, root, `/tokens/${work.view.id}`, 'DELETE'))).toBe(200);
    expect((await call(server, { bearer: work.token }, '/state')).body.error).toMatch(/API token is not valid/);
    // Removing the person ends every token of theirs.
    const again = await personal(mia, ['read']);
    expect(await status(call(server, { bearer: again.token }, '/state'))).toBe(200);
    await ok(call(server, 'token', `/users/${mia.session.user.id}`, 'DELETE'));
    expect(await status(call(server, { bearer: again.token }, '/state'))).toBe(401);
    // An expired token is refused; the journal records creation and revocation, never a token.
    const expiring = await personal(ada, ['read'], { expiresInDays: 1 });
    const record = server.auth.store!.tokens.find((token) => token.id === expiring.view.id)!;
    record.expiresAt = new Date(Date.now() - 1000).toISOString();
    expect(await status(call(server, { bearer: expiring.token }, '/state'))).toBe(401);
    expect((await ok(call(server, ada, '/tokens'))).find((view: any) => view.id === expiring.view.id).expired).toBe(true);
    const events = server.service.auditLog.query({ categories: ['token'] }, 500).items;
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining(['token.created', 'token.revoked']));
    const revoked = events.find((event) => event.type === 'token.revoked' && (event.data as any).tokenId === mine.view.id);
    expect(revoked?.data).toMatchObject({ by: mia.session.user.id, via: mine.view.id });
    expect(revoked?.actor).toMatchObject({ kind: 'user', userId: mia.session.user.id, tokenId: mine.view.id });
  });

  it('gives an administrator\'s token administration only with the admin scope, and service tokens their team role', async () => {
    const { server, a, b, pa, pb, ada, root, mia, personal } = await service();
    const narrow = await personal(root, ['read', 'write']), full = await personal(root, ['read', 'write', 'terminal', 'admin']);
    expect(await status(call(server, { bearer: narrow.token }, '/system/metrics'))).toBe(403);
    expect(await status(call(server, { bearer: narrow.token }, '/users'))).toBe(403);
    expect(await status(call(server, { bearer: narrow.token }, `/projects/${pb}/terminals`))).toBe(403);
    expect(await status(call(server, { bearer: narrow.token }, `/tasks?projectId=${pb}`))).toBe(200);
    // The interface hides what the token may not do: every project, no terminals, no service administration.
    expect((await ok(call(server, { bearer: narrow.token }, '/state'))).access).toEqual({ all: true, actions: { view: 'viewer', run: 'member', answer: 'member', merge: 'member', manage: 'admin' } });
    expect(await status(call(server, { bearer: full.token }, '/system/metrics'))).toBe(200);
    expect((await ok(call(server, { bearer: full.token }, '/state'))).access).toBeUndefined();
    // Administration through a token without the admin scope does not see other people's tokens.
    expect((await ok(call(server, { bearer: narrow.token }, '/tokens'))).map((view: any) => view.id).sort()).toEqual([narrow.view.id, full.view.id].sort());
    const others = await personal(mia, ['read']);
    expect((await ok(call(server, { bearer: narrow.token }, '/tokens'))).some((view: any) => view.id === others.view.id)).toBe(false);
    expect((await ok(call(server, { bearer: full.token }, '/tokens'))).some((view: any) => view.id === others.view.id)).toBe(true);

    // Service tokens: a team admin for their own team, the control token for any; never the admin scope.
    expect(await status(call(server, mia, '/tokens', 'POST', { name: 'ci', kind: 'service', team: a.id }))).toBe(403);
    expect(await status(call(server, ada, '/tokens', 'POST', { name: 'ci', kind: 'service', team: b.id }))).toBe(403);
    expect(await status(call(server, ada, '/tokens', 'POST', { name: 'ci', kind: 'service', team: a.id, scopes: ['admin'] }))).toBe(400);
    const ci = (await ok(call(server, ada, '/tokens', 'POST', { name: 'ci', kind: 'service', team: a.id, role: 'member', scopes: ['write'] }))) as { token: string; view: { id: string } };
    expect(ci.token.startsWith(SERVICE_TOKEN_PREFIX)).toBe(true);
    const created = await ok(call(server, { bearer: ci.token }, '/tasks', 'POST', { projectId: pa, title: 'From CI' }));
    expect(created.projectId).toBe(pa);
    expect(await status(call(server, { bearer: ci.token }, '/tasks', 'POST', { projectId: pb, title: 'x' }))).toBe(404);
    expect(await status(call(server, { bearer: ci.token }, '/teams'))).toBe(403);
    expect(await status(call(server, { bearer: ci.token }, `/projects/${pa}`, 'PATCH', { name: 'x' }))).toBe(403);
    expect((await ok(call(server, { bearer: ci.token }, '/auth/session')))).toMatchObject({ user: null, token: { kind: 'service', teamId: a.id, role: 'member' } });
    expect((await ok(call(server, ada, '/tokens'))).some((view: any) => view.id === ci.view.id)).toBe(true);
    expect((await ok(call(server, mia, '/tokens'))).some((view: any) => view.id === ci.view.id)).toBe(false);
    const viaControl = (await ok(call(server, 'token', '/tokens', 'POST', { name: 'deploy', kind: 'service', team: b.id, role: 'viewer' }))) as { token: string };
    expect(await status(call(server, { bearer: viaControl.token }, `/tasks?projectId=${pb}`))).toBe(200);
    expect(await status(call(server, { bearer: viaControl.token }, '/tasks', 'POST', { projectId: pb, title: 'x' }))).toBe(403);
    // Moving the team's project away ends the token's reach there; deleting the team ends the token.
    await ok(call(server, 'token', `/teams/default/projects/${pb}`, 'PUT', {}));
    expect(await ok(call(server, { bearer: viaControl.token }, '/projects'))).toEqual([]);
    await ok(call(server, 'token', `/teams/${b.id}`, 'DELETE'));
    expect(await status(call(server, { bearer: viaControl.token }, '/state'))).toBe(401);
    expect(server.auth.store!.tokens.some((token) => token.teamId === b.id)).toBe(false);
  });

  it('never lets a bearer stand in for a session, nor a browser send a token across sites', async () => {
    const { server, pa, mia, personal } = await service();
    const work = await personal(mia, ['write']);
    // A session cookie with a foreign bearer: the bearer alone is judged and refused; the cookie is not looked at.
    const both = await fetch(`${server.url}/api/tasks`, { method: 'POST', headers: { cookie: mia.cookie, authorization: 'Bearer not-a-token', 'content-type': 'application/json' }, body: JSON.stringify({ projectId: pa, title: 'x' }) });
    expect(both.status).toBe(401);
    // Without the CSRF header, the cookie alone is refused; the token as a bearer works without one.
    expect((await fetch(`${server.url}/api/tasks`, { method: 'POST', headers: { cookie: mia.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ projectId: pa, title: 'x' }) })).status).toBe(403);
    expect((await fetch(`${server.url}/api/tasks`, { method: 'POST', headers: { authorization: `Bearer ${work.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ projectId: pa, title: 'x' }) })).status).toBe(201);
    // A page of another site cannot use a token: cross-origin and cross-site requests are refused before authentication.
    for (const headers of [{ origin: 'https://evil.example' }, { 'sec-fetch-site': 'cross-site' }]) {
      expect((await fetch(`${server.url}/api/state`, { headers: { authorization: `Bearer ${work.token}`, ...headers } })).status).toBe(403);
    }
    // Only a bearer counts: the token in a cookie or a query parameter of another route is no credential.
    expect((await fetch(`${server.url}/api/state?token=${work.token}`)).status).toBe(401);
    expect((await fetch(`${server.url}/api/state`, { headers: { cookie: `aiws-session=${work.token}` } })).status).toBe(401);
    // Sessions still need their CSRF token, also next to a valid session.
    expect((await fetch(`${server.url}/api/tasks`, { method: 'POST', headers: { cookie: mia.cookie, [CSRF_HEADER]: mia.csrf, 'content-type': 'application/json' }, body: JSON.stringify({ projectId: pa, title: 'x' }) })).status).toBe(201);
  });

  it('streams what the token may see and ends the stream when the token is revoked', async () => {
    const { server, pa, tb, mia, personal } = await service();
    const reader = await personal(mia, ['read']);
    const stream = await openStream(server, { authorization: `Bearer ${reader.token}` }), first = JSON.parse((await stream.next())!);
    expect(first.state.projects.map((project: any) => project.id)).toEqual([pa]); expect(JSON.stringify(first.state)).not.toContain(tb.id);
    await ok(call(server, mia, `/tokens/${reader.view.id}`, 'DELETE'));
    server.service.createTask({ projectId: pa, title: 'After revocation' });
    await stream.ended;
    stream.close();
  });

  it('keeps single-user mode without API tokens, and refuses an API token as a service\'s own control token', async () => {
    const { server } = await boot(null, MASTER);
    expect(await status(call(server, 'token', '/tokens'))).toBe(404);
    expect(await status(call(server, { bearer: `${PERSONAL_TOKEN_PREFIX}${'a'.repeat(43)}` }, '/state'))).toBe(401);
    const local = await boot(null);
    expect(await status(call(local.server, { bearer: 'anything' }, '/state'))).toBe(200);
    await expect(startControlServer({ host: '127.0.0.1', port: 0, dataDir: join(temporary(), 'data'), signIn: null, token: `${PERSONAL_TOKEN_PREFIX}${'b'.repeat(43)}` })).rejects.toThrow(/API token/);
  });

  it('redacts API tokens from the audit log by their shape', async () => {
    const { server, mia, personal } = await service();
    const { token } = await personal(mia, ['read']);
    server.service.audit('test.leak', `pasted ${token} by mistake`, { value: `x ${token}` });
    const event = server.service.auditLog.query({ type: 'test.leak' }).items[0]!;
    expect(event.message).toBe('pasted [redacted] by mistake'); expect(JSON.stringify(event.data)).not.toContain(token);
  });
});

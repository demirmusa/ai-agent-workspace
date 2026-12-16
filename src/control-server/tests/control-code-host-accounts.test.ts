import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startControlServer, type RunningControlServer } from '../server.js';
import type { SignInOptions } from '../auth/authentication.js';
import type { MockOidcProvider } from './helpers/mock-oidc.js';
import { removeTempRoot } from './helpers/temp-root.js';
import { fake, fakeHostFixture, forgetFakeHost, waitFor } from './helpers/fake-code-host.js';
import { MASTER, call, cookies, ok, oidcOptions, signInTestKit, signedIn, status } from './helpers/sign-in.js';

const { provider } = signInTestKit();
const roots: string[] = [], servers: RunningControlServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const root of roots.splice(0)) removeTempRoot(root);
  forgetFakeHost();
});

/** A service (without sign-in when `signIn` returns null) where the fake code host plugin is installed and knows three accounts. */
async function setup(signIn: (idp: MockOidcProvider) => SignInOptions | null) {
  const root = mkdtempSync(join(tmpdir(), 'aiws-code-host-accounts-')); roots.push(root);
  const { repository, plugin } = fakeHostFixture(root), idp = await provider();
  const server = await startControlServer({ host: '127.0.0.1', port: 0, dataDir: join(root, 'data'), skills: { home: join(root, 'home') }, signIn: signIn(idp), token: MASTER }); servers.push(server);
  await ok(call(server, 'token', '/plugins', 'POST', { path: plugin }));
  fake().accounts.push({ id: '101', login: 'alice', email: 'alice@example.com' }, { id: '102', login: 'bob' }, { id: '103', login: 'carol' });
  return { server, service: server.service, idp, repository };
}
const withHost = (idp: MockOidcProvider): SignInOptions => oidcOptions(idp, { codeHost: 'fakehost' });
const person = (name: string) => ({ sub: name, name: name[0]!.toUpperCase() + name.slice(1), email: `${name}@example.com`, groups: [] });
let nextComment = 1;
/** A comment on ticket `workItem`; `authorId` is the account's stable id on the host. */
const comment = (workItem: number, author: string, authorId: string | undefined, body: string, trusted = true) => {
  const id = nextComment++;
  return { id, workItem, body, author, ...(authorId ? { authorId } : {}), trusted, createdAt: new Date(Date.now() + 1000).toISOString(), url: `https://fake.test/c/${id}` };
};
const longRunning = { executable: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'] };

/** Starts linking the host account from a signed-in browser and returns the host's callback answer for the account `code` signs in as. */
async function linkFromBrowser(server: RunningControlServer, browser: { cookie: string; csrf: string }, code: string, accountId: string, withSession = true): Promise<string> {
  const response = await fetch(`${server.url}/api/auth/link/fakehost`, { method: 'POST', headers: { cookie: browser.cookie, 'x-aiws-csrf': browser.csrf } });
  expect(response.status).toBe(200);
  const login = cookies(response).values['aiws-login']!, state = new URL((await response.json() as { redirect: string }).redirect).searchParams.get('state')!;
  fake().signInCodes[code] = accountId;
  const callback = await fetch(`${server.url}/auth/callback/fakehost?code=${code}&state=${encodeURIComponent(state)}`, { redirect: 'manual', headers: { cookie: `aiws-login=${login}${withSession ? `; ${browser.cookie}` : ''}` } });
  expect(callback.status).toBe(302);
  return callback.headers.get('location')!;
}

describe('linking code host accounts to AIWS users', () => {
  it('links by the host\'s stable account id: an administrator through the host\'s lookup, a person through the host\'s sign-in', async () => {
    const { server, idp } = await setup(withHost);
    const alice = await signedIn(server, idp, person('alice')), bob = await signedIn(server, idp, person('bob'));
    const aliceId = alice.session.user.id, bobId = bob.session.user.id;

    // A system administrator links someone's account by its login; AIWS keeps the host's stable id.
    const linked = await ok(call(server, 'token', '/users/alice@example.com/accounts/fakehost', 'PUT', { account: 'alice' }));
    expect(linked.identities).toEqual([{ method: 'oidc', groups: [] }, { method: 'fakehost', login: 'alice', groups: [], linkedBy: 'control-token' }]);
    expect(server.auth.store!.user(aliceId)!.identities[1]).toMatchObject({ method: 'fakehost', subject: '101', login: 'alice' });
    // Only a system administrator links for someone; the account must exist, may act for one person only, and one per host.
    expect(await status(call(server, bob, '/users/bob@example.com/accounts/fakehost', 'PUT', { account: 'bob' }))).toBe(403);
    expect(await status(call(server, 'token', '/users/bob@example.com/accounts/fakehost', 'PUT', { account: 'nobody' }))).toBe(404);
    expect(await status(call(server, 'token', '/users/bob@example.com/accounts/fakehost', 'PUT', { account: 'alice' }))).toBe(409);
    expect(await status(call(server, 'token', '/users/alice@example.com/accounts/fakehost', 'PUT', { account: 'carol' }))).toBe(409);
    expect(await status(call(server, 'token', '/users/bob@example.com/accounts/nohost', 'PUT', { account: 'bob' }))).toBe(404);

    // A person links their own account by signing in with the host from their session; it opens no new session.
    expect(await linkFromBrowser(server, bob, 'code-bob', '102')).toBe('/?account-linked=fakehost');
    const session = await ok(call(server, bob, '/auth/session'));
    expect(session.user).toMatchObject({ id: bobId, accounts: [{ method: 'fakehost', login: 'bob' }] });
    expect(server.auth.store!.user(bobId)!.identities[1]).toEqual({ method: 'fakehost', subject: '102', login: 'bob', groups: [] });
    // An account someone else has is refused, and a link must come back to the session that started it.
    expect(await linkFromBrowser(server, alice, 'code-bob-again', '102')).toBe('/?account-link-error=in-use');
    expect(await linkFromBrowser(server, bob, 'code-no-session', '103', false)).toBe('/?sign-in-error=expired');
    expect(server.auth.store!.userOf({ method: 'fakehost', subject: '103' })).toBeUndefined();
    // Only code host accounts are linked, only from a browser session.
    expect(await status(call(server, bob, '/auth/link/oidc', 'POST'))).toBe(400);
    expect(await status(call(server, 'token', '/auth/link/fakehost', 'POST'))).toBe(403);

    // A linked account signs in as its person.
    const login = await fetch(`${server.url}/auth/login/fakehost`, { redirect: 'manual' });
    fake().signInCodes['code-alice'] = '101';
    const state = new URL(login.headers.get('location')!).searchParams.get('state')!;
    const callback = await fetch(`${server.url}/auth/callback/fakehost?code=code-alice&state=${encodeURIComponent(state)}`, { redirect: 'manual', headers: { cookie: `aiws-login=${cookies(login).values['aiws-login']}` } });
    const hostSession = await ok(call(server, { cookie: `aiws-session=${cookies(callback).values['aiws-session']}`, csrf: '' }, '/auth/session'));
    expect(hostSession.user.id).toBe(aliceId);

    // The person or a system administrator unlinks; the way someone signs in stays.
    expect(await status(call(server, bob, `/users/${aliceId}/accounts/fakehost`, 'DELETE'))).toBe(403);
    expect((await ok(call(server, bob, `/users/${bobId}/accounts/fakehost`, 'DELETE'))).identities).toEqual([{ method: 'oidc', groups: [] }]);
    expect(await status(call(server, 'token', `/users/${aliceId}/accounts/oidc`, 'DELETE'))).toBe(409);
    await ok(call(server, 'token', `/users/${aliceId}/accounts/fakehost`, 'DELETE'));
    expect(await status(call(server, 'token', `/users/${aliceId}/accounts/fakehost`, 'DELETE'))).toBe(404);

    // Every link and unlink is in the audit log, by who did it.
    const audit = server.service.auditLog.query({ type: 'user.account' }).items.map((record) => [record.type, record.actor.name]).reverse();
    expect(audit).toEqual([['user.account.linked', 'The control token'], ['user.account.linked', 'Bob'], ['user.account.unlinked', 'Bob'], ['user.account.unlinked', 'The control token']]);
  }, 30_000);
});

describe('code host triggers from linked users', () => {
  it('lets only linked people with permission start, request and answer when the project asks; the default keeps write access as the rule', async () => {
    const { server, service, idp, repository } = await setup(withHost);
    const alice = (await signedIn(server, idp, person('alice'))).session.user, bob = (await signedIn(server, idp, person('bob'))).session.user;
    // The project belongs to team Ops: Alice is a member, Bob a viewer; both accounts are linked.
    const project = service.createProject({ name: 'App', repositoryPath: repository, useWorktree: false });
    const ops = await ok(call(server, 'token', '/teams', 'POST', { name: 'Ops', members: [{ userId: alice.id, role: 'member' }, { userId: bob.id, role: 'viewer' }] }));
    await ok(call(server, 'token', `/teams/${ops.id}/projects/${project.id}`, 'PUT'));
    await ok(call(server, 'token', `/users/${alice.id}/accounts/fakehost`, 'PUT', { account: 'alice' }));
    await ok(call(server, 'token', `/users/${bob.id}/accounts/fakehost`, 'PUT', { account: 'bob' }));
    await ok(call(server, 'token', `/projects/${project.id}/connect`, 'POST', {}));
    service.updateSettings({ systemEnabled: false });
    await service.sync(project.id);
    const taskOf = (number: number) => service.snapshot().tasks.find((task) => task.projectId === project.id && task.workItem?.number === number)!;
    const events = (type: string) => service.snapshot().events.filter((event) => event.type === type);

    // Default: anyone with write access may ask, linked or not; a linked account is named as its person.
    fake().items.push({ number: 1, title: 'Old way', body: 'Plain.' });
    await service.sync(project.id);
    fake().comments.push(comment(1, 'carol', '103', '/ai have a look'), comment(1, 'alice', '101', '/ai and a test'));
    await service.sync(project.id);
    expect(taskOf(1).remoteInstructions).toHaveLength(2);
    expect(taskOf(1).triggeredBy).toEqual({ host: 'fakehost', hostName: 'Fake Host', account: 'alice', userId: alice.id, name: 'Alice' });
    expect(events('fakehost.request').map((event) => event.message)).toEqual(['@carol: have a look', 'Alice (@alice): and a test']);
    service.updateTask(taskOf(1).id, { status: 'backlog' });

    // Linked users only.
    expect(await status(call(server, 'token', `/projects/${project.id}`, 'PATCH', { linkedUsersOnly: 'yes' }))).toBe(400);
    expect((await ok(call(server, 'token', `/projects/${project.id}`, 'PATCH', { linkedUsersOnly: true }))).linkedUsersOnly).toBe(true);
    fake().items.push({ number: 2, title: 'Dark mode', body: 'Someday.', command: longRunning });
    await service.sync(project.id);
    const refusedFrom = fake().reactions.length, postedFrom = fake().posted.length;
    const carol = comment(2, 'carol', '103', '/ai do it'), viewer = comment(2, 'bob', '102', '/ai do it'), stranger = comment(2, 'mallory', '999', '/ai do it', false), anonymous = comment(2, 'ghost', undefined, '/ai do it'), member = comment(2, 'alice', '101', '/ai please do it');
    fake().comments.push(carol, viewer, stranger, anonymous, member);
    await service.sync(project.id);
    // Refused requests get the "cannot start" reaction and a comment that says why; people without write access stay ignored silently.
    expect(fake().reactions.slice(refusedFrom)).toEqual([{ id: carol.id, reaction: 'failed' }, { id: viewer.id, reaction: 'failed' }, { id: anonymous.id, reaction: 'failed' }, { id: member.id, reaction: 'seen' }]);
    const posted = await waitFor(() => fake().posted.slice(postedFrom), (items) => items.length === 3);
    expect(posted.map((item) => item.workItem)).toEqual([2, 2, 2]);
    expect(posted[0]!.body).toContain('AIWS could not start this request:** @carol has not linked their Fake Host account to an AIWS user.');
    expect(posted[1]!.body).toContain('Bob (@bob) may not start work or send requests in this project: it needs the member role');
    expect(posted[2]!.body).toContain('Fake Host did not say who wrote this');
    expect(events('fakehost.comment.ignored').map((event) => event.message)).toEqual([expect.stringContaining('@mallory')]);
    // Only the member's request reached the task, and the run it starts is hers.
    expect(taskOf(2)).toMatchObject({ status: 'ready', remoteInstructions: [expect.stringContaining('please do it')], triggeredBy: { userId: alice.id, account: 'alice' } });
    service.updateSettings({ systemEnabled: true });
    const started = await waitFor(() => taskOf(2), (task) => task.currentRunId !== null);
    const run = service.run(started.currentRunId!);
    expect(run.triggeredBy).toEqual({ host: 'fakehost', hostName: 'Fake Host', account: 'alice', userId: alice.id, name: 'Alice' });
    expect(service.task(started.id).triggeredBy).toBeUndefined();
    const startedEvent = service.snapshot().events.find((event) => event.runId === run.id && event.type === 'started')!;
    expect(startedEvent.message).toContain('Requested by Alice (@alice) on Fake Host.');
    expect(startedEvent.data).toEqual({ triggeredBy: run.triggeredBy });

    // Answers: a viewer may not answer the agent, a member may.
    const question = service.ask(run.id, { text: 'Which database?' });
    fake().comments.push(comment(2, 'bob', '102', 'Use MySQL'), comment(2, 'alice', '101', 'Use Postgres'));
    await service.sync(project.id);
    expect(service.store.state.questions.find((item) => item.id === question.id)).toMatchObject({ status: 'answered', answer: 'Use Postgres' });
    await waitFor(() => fake().posted, (items) => items.some((item) => item.body.includes('AIWS could not take this answer:** Bob (@bob) may not answer agents in this project')));
    await service.stop(run.id);

    // New tickets: one by an unlinked account stays in Backlog with an explanation; one by a member starts as hers.
    service.updateSettings({ systemEnabled: false });
    fake().items.push({ number: 3, title: 'Fix it', body: '/ai fix it', author: { id: '103', login: 'carol' } }, { number: 4, title: 'Fix that', body: '/ai fix that', author: { id: '101', login: 'alice' } });
    await service.sync(project.id);
    expect(taskOf(3).status).toBe('backlog');
    await waitFor(() => fake().posted, (items) => items.some((item) => item.workItem === 3 && item.body.includes('@carol has not linked their Fake Host account')));
    expect(taskOf(4)).toMatchObject({ status: 'ready', triggeredBy: { userId: alice.id } });
    expect(events('fakehost.intake').at(-1)!.message).toBe('Fake Host ticket #4 is ready: it addresses the agent with /ai. Alice (@alice) opened it.');

    // The audit log names the AIWS user behind each trigger and keeps the refused ones.
    const audit = service.auditLog.query({ sources: ['code-host'] }).items.reverse().map((record) => [record.type, record.actor.kind, record.actor.userId ?? record.actor.name]);
    expect(audit).toEqual([
      ['task.requested', 'code-host', '@carol on Fake Host'], ['task.requested', 'user', alice.id],
      ['trigger.refused', 'code-host', '@carol on Fake Host'], ['trigger.refused', 'user', bob.id], ['trigger.refused', 'code-host', '@ghost on Fake Host'], ['task.requested', 'user', alice.id],
      ['trigger.refused', 'user', bob.id], ['question.answered', 'user', alice.id],
      ['trigger.refused', 'code-host', '@carol on Fake Host'], ['task.queued', 'user', alice.id],
    ]);
  }, 60_000);

  it('refuses every trigger of a project that lets only linked users trigger on a service without sign-in', async () => {
    const { server, service, repository } = await setup(() => null);
    const project = service.createProject({ name: 'App', repositoryPath: repository, useWorktree: false });
    await ok(call(server, 'token', `/projects/${project.id}/connect`, 'POST', {}));
    await ok(call(server, 'token', `/projects/${project.id}`, 'PATCH', { linkedUsersOnly: true }));
    // Accounts cannot be linked without sign-in.
    expect(await status(call(server, 'token', '/users/someone/accounts/fakehost', 'PUT', { account: 'alice' }))).toBe(404);
    fake().items.push({ number: 1, title: 'Fix it', body: '/ai fix it', author: { id: '101', login: 'alice' } });
    await service.sync(project.id);
    expect(service.snapshot().tasks.find((task) => task.workItem?.number === 1)!.status).toBe('backlog');
    await waitFor(() => fake().posted, (items) => items.some((item) => item.body.includes('this service has no sign-in to link them')));
  }, 30_000);
});

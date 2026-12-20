import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, verify, type KeyObject } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GITHUB_APP_ENV, GitHubApp, INSTALLATIONS_BACKOFF, JWT_CLOCK_SKEW, TOKEN_REFRESH_MARGIN, githubAppSettings, parseInstallations, type GitHubAppSettings } from '../../plugins/github/app.js';
import { GITHUB_TOKEN_ENV, pathScope } from '../../plugins/github/api.js';
import { ControlGitHub, githubCodeHost } from '../../plugins/github/index.js';
import { CodeHosts } from '../code-hosts.js';
import { remoteGit } from '../git.js';
import { Journal } from '../service/journal.js';
import type { ControlStore } from '../store.js';
import type { ControlProject } from '../types.js';
import { removeTempRoot } from './helpers/temp-root.js';
import { startGitHttpServer, type GitHttpServer } from './helpers/git-http-server.js';

// The machine's own gh login never stands in for the credentials a test gives.
vi.mock('../../shared/github/gh-token.js', () => ({ ghAuthToken: async () => undefined }));

const { privateKey: KEY, publicKey: PUBLIC } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = KEY.export({ type: 'pkcs1', format: 'pem' }).toString();
const PERSONAL = 'ghp_personal0123456789abcdef';
const roots: string[] = [], closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); for (const root of roots.splice(0)) await removeTempRoot(root); });
const tempRoot = () => { const root = mkdtempSync(join(tmpdir(), 'aiws-github-app-')); roots.push(root); return root; };
const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
const settings = (extra: Partial<GitHubAppSettings> = {}): GitHubAppSettings => ({ appId: '4242', privateKey: KEY, ...extra });

interface Recorded { method: string; path: string; authorization: string; body: any }
/**
 * A loopback stand-in for api.github.com: it checks the app's JWT with the public key, mints numbered installation tokens
 * (`ghs_<installation>_<n>`), answers the REST and GraphQL calls the tests make and records who made each.
 */
async function fakeGitHub(options: { publicKey?: KeyObject; installations?: Array<{ id: number; login: string; type?: string }>; lifetime?: number; refuse?: Set<string>; now?: () => number; listFails?: () => boolean } = {}) {
  const clock = options.now ?? (() => Date.now());
  const publicKey = options.publicKey ?? PUBLIC;
  const installations = options.installations ?? [{ id: 11, login: 'acme', type: 'Organization' }, { id: 22, login: 'octo', type: 'User' }];
  const requests: Recorded[] = [], minted: string[] = [];
  const jwtValid = (authorization: string): boolean => {
    const [header, payload, signature] = authorization.replace(/^Bearer /, '').split('.');
    if (!header || !payload || !signature || decode(header).alg !== 'RS256') return false;
    if (!verify('sha256', Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url'))) return false;
    const claims = decode(payload), now = Math.floor(clock() / 1000);
    return claims.iss === 4242 && claims.iat <= now && claims.exp > now && claims.exp - claims.iat <= 600;
  };
  const tokenValid = (authorization: string) => minted.includes(authorization.replace(/^Bearer /, '')) && !options.refuse?.has(authorization.replace(/^Bearer /, ''));
  const read = (request: IncomingMessage) => new Promise<string>((done) => { let text = ''; request.on('data', (chunk) => { text += chunk; }); request.on('end', () => done(text)); });
  const server: Server = createServer(async (request, response) => {
    const raw = await read(request), body = raw ? JSON.parse(raw) : undefined, authorization = String(request.headers.authorization ?? '');
    const path = request.url!.replace(/^\//, '');
    requests.push({ method: request.method!, path, authorization, body });
    const send = (status: number, value: unknown) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
    if (path === 'app' || path.startsWith('app/')) {
      if (!jwtValid(authorization)) { send(401, { message: 'A JSON web token could not be decoded' }); return; }
      if (path === 'app') { send(200, { slug: 'aiws-test', name: 'AIWS Test' }); return; }
      if (path.startsWith('app/installations?') && options.listFails?.()) { send(503, { message: 'Service Unavailable' }); return; }
      if (path.startsWith('app/installations?')) { send(200, installations.map(({ id, login, type }) => ({ id, account: { login, type: type ?? 'Organization' }, repository_selection: 'all' }))); return; }
      const mint = /^app\/installations\/(\d+)\/access_tokens$/.exec(path);
      if (mint && request.method === 'POST' && installations.some((entry) => entry.id === Number(mint[1]))) {
        const token = `ghs_${mint[1]}_${minted.length + 1}_secretpart`; minted.push(token);
        send(201, { token, expires_at: new Date(clock() + (options.lifetime ?? 3600_000)).toISOString(), permissions: { contents: 'write', issues: 'write', pull_requests: 'write', organization_projects: 'write' } }); return;
      }
      send(404, { message: 'Not Found' }); return;
    }
    const personal = authorization === `Bearer ${PERSONAL}`;
    if (!personal && !tokenValid(authorization)) { send(401, { message: 'Bad credentials' }); return; }
    const login = personal ? 'musa' : 'aiws-test[bot]';
    if (path === 'user') { send(personal ? 200 : 403, personal ? { login } : { message: 'Resource not accessible by integration' }); return; }
    const account = /^(?:users\/octo-cat|user\/583231)$/.test(path);
    if (account) { send(200, { id: 583231, login: 'octo-cat', html_url: 'https://github.com/octo-cat' }); return; }
    if (path === 'graphql') { send(200, { data: { search: { pageInfo: { hasNextPage: false }, nodes: [{ number: 3, updatedAt: '2026-12-01T00:00:00Z', repository: { nameWithOwner: 'acme/app' } }] }, b0: { projectV2: { id: 'PVT_1', updatedAt: '2026-12-02T00:00:00Z' } } } }); return; }
    const comment = /^repos\/([\w-]+\/[\w-]+)\/issues\/(\d+)\/comments$/.exec(path);
    if (comment && request.method === 'POST') { send(201, { id: 900, html_url: `https://github.com/${comment[1]}/issues/${comment[2]}#issuecomment-900`, body: body.body, user: { login } }); return; }
    const issue = /^repos\/([\w-]+\/[\w-]+)\/issues\/(\d+)$/.exec(path);
    if (issue) { send(200, { number: Number(issue[2]), title: 'Issue', body: '', html_url: `https://github.com/${issue[1]}/issues/${issue[2]}`, state: 'open', node_id: 'I_1' }); return; }
    const pulls = /^repos\/([\w-]+\/[\w-]+)\/pulls(\?.*)?$/.exec(path);
    if (pulls && request.method === 'GET') { send(200, []); return; }
    if (pulls && request.method === 'POST') { send(201, { number: 7, html_url: `https://github.com/${pulls[1]}/pull/7`, user: { login } }); return; }
    send(404, { message: 'Not Found' });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  closers.push(() => new Promise<void>((done) => server.close(() => done())));
  /** fetch that sends what the client addresses to api.github.com to this server instead. */
  const request = ((input: string | URL | Request, init?: RequestInit) => fetch(String(input).replace('https://api.github.com', url), init)) as typeof fetch;
  const used = (pattern: RegExp) => requests.filter((entry) => pattern.test(entry.path)).map((entry) => entry.authorization.replace(/^Bearer /, ''));
  return { request, requests, minted, used, mints: () => requests.filter((entry) => /access_tokens$/.test(entry.path)).length, lists: () => requests.filter((entry) => entry.path.startsWith('app/installations?')).length };
}

describe('GitHub App JWT', () => {
  it('is signed with RS256, backdated for clock skew, lives under ten minutes and is reused until shortly before it expires', () => {
    let now = Date.parse('2026-12-16T10:00:00Z');
    const app = new GitHubApp(settings(), fetch, () => now);
    const jwt = app.jwt(), [header, payload, signature] = jwt.split('.');
    expect(decode(header!)).toEqual({ alg: 'RS256', typ: 'JWT' });
    const claims = decode(payload!);
    expect(claims).toEqual({ iat: (now - JWT_CLOCK_SKEW) / 1000, exp: now / 1000 + 540, iss: 4242 });
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
    expect(verify('sha256', Buffer.from(`${header}.${payload}`), PUBLIC, Buffer.from(signature!, 'base64url'))).toBe(true);
    // The private key never appears in the token.
    expect(jwt).not.toContain(PEM.split('\n')[1]);
    now += 7 * 60_000; expect(app.jwt()).toBe(jwt);
    now += 90_000; const next = app.jwt();
    expect(next).not.toBe(jwt); expect(decode(next.split('.')[1]!).iat).toBe((now - JWT_CLOCK_SKEW) / 1000);
    // A client ID is the issuer as it is.
    expect(decode(new GitHubApp(settings({ appId: 'Iv23liAbCdEf' }), fetch, () => now).jwt().split('.')[1]!).iss).toBe('Iv23liAbCdEf');
  });
});

describe('GitHub App settings', () => {
  it('read the key from a secret file or the environment, remove an inline key from the environment and never quote it', () => {
    const root = tempRoot(), file = join(root, 'app.pem'); writeFileSync(file, PEM);
    expect(githubAppSettings({})).toBeUndefined();
    const fromFile = githubAppSettings({ [GITHUB_APP_ENV.id]: '4242', [GITHUB_APP_ENV.privateKeyFile]: file })!;
    expect(fromFile.appId).toBe('4242'); expect(fromFile.privateKey.asymmetricKeyType).toBe('rsa'); expect(fromFile.installations).toBeUndefined();
    // .env files carry the PEM on one line with literal \n.
    const env: NodeJS.ProcessEnv = { [GITHUB_APP_ENV.id]: '4242', [GITHUB_APP_ENV.privateKey]: PEM.replace(/\n/g, '\\n'), [GITHUB_APP_ENV.installations]: 'acme, Octo=22' };
    const inline = githubAppSettings(env)!;
    expect(inline.privateKey.asymmetricKeyType).toBe('rsa');
    expect(env[GITHUB_APP_ENV.privateKey]).toBeUndefined();
    expect([...inline.installations!]).toEqual([['acme', null], ['octo', 22]]);

    // A cut-off key: the message must not quote the lines it has.
    const broken = PEM.slice(0, 400), secretLine = PEM.split('\n')[3]!;
    const errors = [
      () => githubAppSettings({ [GITHUB_APP_ENV.privateKeyFile]: file }),
      () => githubAppSettings({ [GITHUB_APP_ENV.id]: 'my app', [GITHUB_APP_ENV.privateKeyFile]: file }),
      () => githubAppSettings({ [GITHUB_APP_ENV.id]: '4242' }),
      () => githubAppSettings({ [GITHUB_APP_ENV.id]: '4242', [GITHUB_APP_ENV.privateKeyFile]: join(root, 'missing.pem') }),
      () => githubAppSettings({ [GITHUB_APP_ENV.id]: '4242', [GITHUB_APP_ENV.privateKey]: broken }),
      () => githubAppSettings({ [GITHUB_APP_ENV.id]: '4242', [GITHUB_APP_ENV.privateKey]: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() }),
    ];
    for (const run of errors) { let message = ''; try { run(); } catch (error) { message = (error as Error).message; } expect(message).toMatch(/AIWS_GITHUB_APP|GitHub App private key/); expect(message).not.toContain(secretLine); }
    expect(() => parseInstallations('acme=1=2')).toThrow(GITHUB_APP_ENV.installations);
    expect(() => parseInstallations('acme=abc')).toThrow(GITHUB_APP_ENV.installations);
  });
});

describe('GitHub App installation tokens', () => {
  it('pick the installation of the repository owner and fall back to the personal token elsewhere', async () => {
    const fake = await fakeGitHub(), github = new ControlGitHub(PERSONAL, fake.request, settings());
    await github.lookupIssue({ connection: { host: 'github', repository: 'acme/app' } } as unknown as ControlProject, 5);
    await github.lookupIssue({ connection: { host: 'github', repository: 'Octo/tools' } } as unknown as ControlProject, 6);
    await github.lookupIssue({ connection: { host: 'github', repository: 'elsewhere/lib' } } as unknown as ControlProject, 7);
    expect(fake.used(/^repos\/acme\/app\/issues\/5$/)).toEqual(['ghs_11_1_secretpart']);
    expect(fake.used(/^repos\/Octo\/tools\/issues\/6$/)).toEqual(['ghs_22_2_secretpart']);
    expect(fake.used(/^repos\/elsewhere\/lib\/issues\/7$/)).toEqual([PERSONAL]);
    expect(await github.gitCredentials('acme/app')).toEqual({ username: 'x-access-token', password: 'ghs_11_1_secretpart', expiresAt: expect.any(String) });
    expect(await github.gitCredentials('elsewhere/lib')).toEqual({ username: 'x-access-token', password: PERSONAL });
    // GraphQL calls name the account they act on.
    const project = { connection: { host: 'github', repository: 'acme/app', owner: 'acme', ownerType: 'organization', number: 1 } } as unknown as ControlProject;
    expect((await github.pollChanges({ scope: 'acme', projects: [project], cursor: null })).changes).toEqual([{ kind: 'workItem', repository: 'acme/app', workItem: 3 }]);
    expect(fake.used(/^graphql$/)).toEqual(['ghs_11_1_secretpart']);
    expect(fake.mints()).toBe(2);
  });

  it('only act for the accounts AIWS_GITHUB_APP_INSTALLATIONS lists, using a given installation ID without a lookup', async () => {
    const fake = await fakeGitHub(), github = new ControlGitHub(undefined, fake.request, settings({ installations: parseInstallations('acme=11') }));
    expect((await github.gitCredentials('acme/app'))?.password).toBe('ghs_11_1_secretpart');
    expect(await github.gitCredentials('octo/tools')).toBeUndefined();
    expect(fake.requests.some((entry) => entry.path.startsWith('app/installations?'))).toBe(false);
  });

  it('are cached, shared by concurrent calls and minted again shortly before they expire or after GitHub refuses one', async () => {
    let now = Date.now();
    const fake = await fakeGitHub({ now: () => now });
    const app = new GitHubApp(settings(), fake.request, () => now);
    const tokens = await Promise.all([1, 2, 3, 4, 5].map(() => app.token('acme')));
    expect(new Set(tokens.map((entry) => entry!.token))).toEqual(new Set(['ghs_11_1_secretpart']));
    expect(fake.mints()).toBe(1);
    now += 60 * 60_000 - TOKEN_REFRESH_MARGIN - 60_000;
    expect((await app.token('acme'))!.token).toBe('ghs_11_1_secretpart');
    now += 2 * 60_000;
    expect((await app.token('acme'))!.token).toBe('ghs_11_2_secretpart');
    expect(fake.mints()).toBe(2);
    // The replaced token still works at GitHub until it expires, so it stays redacted until then.
    expect(app.secrets()).toEqual(['ghs_11_2_secretpart', 'ghs_11_1_secretpart']);
    expect(await app.token('nobody')).toBeUndefined();

    // A token GitHub refuses (401) is dropped, so the next call gets a new one.
    const refused = new Set<string>(), strict = await fakeGitHub({ refuse: refused }), github = new ControlGitHub(undefined, strict.request, settings());
    await github.lookupIssue({ connection: { host: 'github', repository: 'acme/app' } } as unknown as ControlProject, 5);
    refused.add('ghs_11_1_secretpart');
    await expect(github.lookupIssue({ connection: { host: 'github', repository: 'acme/app' } } as unknown as ControlProject, 5)).rejects.toThrow('Bad credentials');
    await github.lookupIssue({ connection: { host: 'github', repository: 'acme/app' } } as unknown as ControlProject, 5);
    expect(strict.used(/^repos\/acme\/app\/issues\/5$/)).toEqual(['ghs_11_1_secretpart', 'ghs_11_1_secretpart', 'ghs_11_2_secretpart']);
  });

  it('stay redacted after they are replaced or refused, until they expire', async () => {
    let now = Date.now();
    const fake = await fakeGitHub({ now: () => now }), app = new GitHubApp(settings(), fake.request, () => now);
    const first = (await app.token('acme'))!;
    now += 60 * 60_000 - TOKEN_REFRESH_MARGIN + 1000;
    const second = (await app.token('acme'))!;
    expect(second.token).not.toBe(first.token);
    expect(app.secrets()).toEqual([second.token, first.token]);
    // A token forgotten after a 401 also stays in the set; a new one is minted next.
    app.forget(11);
    const third = (await app.token('acme'))!;
    expect(app.secrets()).toEqual([third.token, first.token, second.token]);
    // Past the first token's expiry it leaves the set; the others are still valid.
    now = Date.parse(first.expiresAt) + 1;
    expect(app.secrets()).toEqual([third.token, second.token]);
    // The journal redacts a replaced token through CodeHosts like the current one.
    const journal = new Journal({} as ControlStore, () => undefined, () => [], () => app.secrets());
    expect(journal.redact(`push failed: ${second.token}`)).toBe('push failed: [redacted]');
  });

  it('keep the last installation list while GitHub cannot list it, back off, and fail closed only where the app is known to act', async () => {
    let now = Date.now(), failing = false;
    const fake = await fakeGitHub({ now: () => now, listFails: () => failing });
    // The client's app gets the test clock.
    const github = new ControlGitHub(PERSONAL, fake.request, settings()), app = new GitHubApp(settings(), fake.request, () => now);
    (github as unknown as { app: GitHubApp }).app = app;
    const project = (repository: string) => ({ connection: { host: 'github', repository } }) as unknown as ControlProject;
    await github.lookupIssue(project('acme/app'), 1);
    expect(fake.lists()).toBe(1);
    // The list is old and GitHub fails to give a new one: installed accounts keep the app, others the personal token.
    now += 11 * 60_000; failing = true;
    await github.lookupIssue(project('acme/app'), 2);
    await github.lookupIssue(project('elsewhere/lib'), 3);
    expect(fake.used(/^repos\/acme\/app\/issues\/2$/)[0]).toMatch(/^ghs_11_/);
    expect(fake.used(/^repos\/elsewhere\/lib\/issues\/3$/)).toEqual([PERSONAL]);
    // No new attempt before the back-off ends, then one, then a doubled wait.
    const attempts = fake.lists();
    await github.lookupIssue(project('elsewhere/lib'), 4);
    expect(fake.lists()).toBe(attempts);
    now += INSTALLATIONS_BACKOFF + 1;
    await app.installation('elsewhere');
    expect(fake.lists()).toBe(attempts + 1);
    now += INSTALLATIONS_BACKOFF + 1;
    await app.installation('elsewhere');
    expect(fake.lists()).toBe(attempts + 1);
    // Once GitHub lists again, the list is read afresh.
    failing = false; now += 2 * INSTALLATIONS_BACKOFF;
    await app.installation('elsewhere');
    expect(fake.lists()).toBe(attempts + 2);

    // With no list read yet nothing is known: every call fails closed, without a request per call.
    failing = true;
    const cold = await fakeGitHub({ listFails: () => failing }), coldGitHub = new ControlGitHub(PERSONAL, cold.request, settings());
    await expect(coldGitHub.lookupIssue(project('elsewhere/lib'), 5)).rejects.toThrow('GitHub is unavailable (503)');
    await expect(coldGitHub.gitCredentials('acme/app')).rejects.toThrow('GitHub is unavailable (503)');
    expect(cold.lists()).toBe(1);

    // An account AIWS_GITHUB_APP_INSTALLATIONS names (without an ID) that the last list lacks fails closed too.
    failing = false;
    const listed = await fakeGitHub({ now: () => now, listFails: () => failing, installations: [{ id: 22, login: 'octo' }] });
    const named = new GitHubApp(settings({ installations: parseInstallations('acme, octo') }), listed.request, () => now);
    expect(await named.installation('octo')).toBe(22);
    now += 11 * 60_000; failing = true;
    expect(await named.installation('octo')).toBe(22);
    await expect(named.installation('acme')).rejects.toThrow('GitHub is unavailable (503)');
    expect(await named.installation('stranger')).toBeUndefined();
  });

  it('are refused for a JWT signed with another key, with a message that points at the configuration', async () => {
    const fake = await fakeGitHub({ publicKey: createPublicKey(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey) });
    const github = new ControlGitHub(undefined, fake.request, settings());
    await expect(github.gitCredentials('acme/app')).rejects.toThrow(/refused the app's credentials.*AIWS_GITHUB_APP_ID/);
    const status = await github.authStatus();
    expect(status).toMatchObject({ authenticated: false, source: 'app' });
  });
});

describe('GitHub App identity', () => {
  it('reports the app bot and its installations, never a token or the key', async () => {
    const fake = await fakeGitHub(), github = new ControlGitHub(undefined, fake.request, settings());
    await github.gitCredentials('acme/app');
    const status = await github.authStatus();
    expect(status).toMatchObject({ authenticated: true, source: 'app', login: 'aiws-test[bot]', scopes: null, missing: [], app: { name: 'AIWS Test', slug: 'aiws-test', installUrl: 'https://github.com/apps/aiws-test/installations/new' } });
    expect(status.app!.installations.map((entry) => entry.account)).toEqual(['acme', 'octo']);
    const text = JSON.stringify(status);
    expect(text).not.toContain('ghs_'); expect(text).not.toContain(PEM.split('\n')[1]);
    const host = githubCodeHost(github);
    expect(await host.identity!.authorize!()).toMatchObject({ launched: false, message: expect.stringContaining('https://github.com/apps/aiws-test/installations/new') });
    expect(host.identity!.credentialEnv).toContain(GITHUB_APP_ENV.privateKey);
  });

  it('posts comments and opens pull requests as the app bot', async () => {
    const fake = await fakeGitHub(), github = new ControlGitHub(PERSONAL, fake.request, settings());
    const project = { id: 'project_1', name: 'App', repositoryPath: '.', connection: { host: 'github', repository: 'acme/app', owner: 'acme', number: 1 } } as unknown as ControlProject;
    await github.comment(project, 5, 'Done.');
    expect(fake.used(/^repos\/acme\/app\/issues\/5\/comments$/)).toEqual(['ghs_11_1_secretpart']);
    // The pull request call itself: the same installation token, so GitHub shows the bot as its author.
    const pull = await github.api<{ user: { login: string } }>('repos/acme/app/pulls', 'POST', { title: 'Task', head: 'aiws/task', base: 'main' });
    expect(pull.user.login).toBe('aiws-test[bot]');
    expect(fake.used(/^repos\/acme\/app\/pulls$/)).toEqual(['ghs_11_1_secretpart']);
    // Write access comes from the installation's permissions, not from the repository's collaborator flags.
    expect(await github.canPush('acme/app', {})).toBe(true);
    expect(await github.canPush('elsewhere/lib', { permissions: { push: false } })).toBe(false);
    expect(fake.requests.every((entry) => entry.authorization !== `Bearer ${PERSONAL}`)).toBe(true);
  });

  it('fails closed while the app configuration is wrong instead of acting as a person', async () => {
    const fake = await fakeGitHub(), github = new ControlGitHub(PERSONAL, fake.request, new Error('AIWS_GITHUB_APP_ID is required for GitHub App authentication.'));
    await expect(github.api('repos/acme/app/issues/1')).rejects.toThrow('GitHub App: AIWS_GITHUB_APP_ID is required');
    await expect(githubCodeHost(github).identity!.gitCredentials!('acme/app')).rejects.toThrow('GitHub App');
    expect(await github.authStatus()).toMatchObject({ authenticated: false, source: 'app', message: expect.stringContaining('AIWS_GITHUB_APP_ID') });
    expect(fake.requests).toEqual([]);
  });

  it('looks accounts up with an installation token of an account the app acts for, and says clearly when it cannot', async () => {
    const fake = await fakeGitHub(), host = githubCodeHost(new ControlGitHub(undefined, fake.request, settings()));
    expect(await host.users!.lookup('octo-cat')).toMatchObject({ id: '583231', login: 'octo-cat' });
    expect(await host.users!.lookup('583231')).toMatchObject({ id: '583231', login: 'octo-cat' });
    expect(fake.used(/^users?\//)).toEqual(['ghs_11_1_secretpart', 'ghs_11_1_secretpart']);
    // Only the accounts AIWS_GITHUB_APP_INSTALLATIONS lists are used.
    const listed = await fakeGitHub(), only = githubCodeHost(new ControlGitHub(undefined, listed.request, settings({ installations: parseInstallations('octo') })));
    expect(await only.users!.lookup('octo-cat')).toMatchObject({ id: '583231' });
    expect(listed.used(/^users\//)).toEqual(['ghs_22_1_secretpart']);
    // An app installed nowhere AIWS may use, without a personal token: a clear error instead of a call as someone else.
    const saved = Object.fromEntries(GITHUB_TOKEN_ENV.map((name) => [name, process.env[name]]));
    for (const name of GITHUB_TOKEN_ENV) delete process.env[name];
    try {
      const nowhere = await fakeGitHub({ installations: [] }), lonely = githubCodeHost(new ControlGitHub(undefined, nowhere.request, settings()));
      await expect(lonely.users!.lookup('octo-cat')).rejects.toThrow(/^AIWS cannot look up GitHub accounts: .*neither AIWS_GITHUB_TOKEN nor gh auth login/);
      expect(nowhere.used(/^users\//)).toEqual([]);
    } finally { for (const [name, value] of Object.entries(saved)) if (value !== undefined) process.env[name] = value; }
  });

  it('names the account a REST path acts on', () => {
    expect(pathScope('repos/acme/app/issues?state=all')).toBe('acme');
    expect(pathScope('orgs/acme/repos')).toBe('acme');
    expect(pathScope('users/octo')).toBe('octo');
    for (const path of ['user', 'user/repos', 'graphql', 'app', 'repos']) expect(pathScope(path), path).toBeUndefined();
  });
});

describe('GitHub App end to end', () => {
  // The machine's own Git configuration (a credential manager, gh) stays out, as on a server image without helpers.
  const saved = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM };
  let home = '';
  beforeAll(() => { home = mkdtempSync(join(tmpdir(), 'aiws-github-app-home-')); writeFileSync(join(home, 'gitconfig'), ''); process.env.GIT_CONFIG_GLOBAL = join(home, 'gitconfig'); process.env.GIT_CONFIG_NOSYSTEM = '1'; });
  afterAll(async () => {
    await removeTempRoot(home);
    if (saved.global === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved.global;
    if (saved.nosystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = saved.nosystem;
  });

  it('signs a JWT, mints the installation token, pushes through the askpass helper and calls the API with it, storing it nowhere', async () => {
    const fake = await fakeGitHub();
    const root = tempRoot(), served = join(root, 'served'), bare = join(served, 'app.git'), local = join(root, 'local');
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    mkdirSync(served); git(root, 'init', '--bare', '-b', 'main', bare);
    // The first token the fake mints for installation 11 is the only password the Git server takes.
    const server: GitHttpServer = await startGitHttpServer(served, [{ username: 'x-access-token', password: 'ghs_11_1_secretpart' }]); closers.push(() => server.close());
    const remote = `${server.url}/app.git`;
    git(root, 'init', '-b', 'main', local); git(local, 'config', 'user.name', 'Test'); git(local, 'config', 'user.email', 'test@localhost');
    writeFileSync(join(local, 'a.txt'), '1'); git(local, 'add', '.'); git(local, 'commit', '-m', 'First'); git(local, 'remote', 'add', 'origin', remote);

    const github = new ControlGitHub(undefined, fake.request, settings()), host = githubCodeHost(github);
    const hosts = new CodeHosts(() => true);
    // The served repository stands in for github.com/acme/app: the host names it, the GitHub plugin gives its credentials.
    hosts.register('aiws.github', { ...host, repositories: { ...host.repositories!, fromRemote: (url) => url === remote ? 'acme/app' : null } });
    await remoteGit(local, 'origin', ['push', 'origin', 'refs/heads/main:refs/heads/main'], hosts.gitAuth);
    expect(git(bare, 'rev-parse', 'main')).toBe(git(local, 'rev-parse', 'HEAD'));
    expect(server.requests.some((request) => request.authorized && request.user === 'x-access-token')).toBe(true);
    await github.comment({ connection: { host: 'github', repository: 'acme/app', owner: 'acme', number: 1 } } as unknown as ControlProject, 5, 'Pushed.');
    expect(fake.used(/^repos\/acme\/app\/issues\/5\/comments$/)).toEqual(['ghs_11_1_secretpart']);
    expect(fake.mints()).toBe(1);
    expect(fake.requests.filter((entry) => entry.path.startsWith('app')).every((entry) => entry.authorization.split('.').length === 3)).toBe(true);

    // Nowhere on disk, and redacted wherever the service writes text.
    const config = readFileSync(join(local, '.git', 'config'), 'utf8') + git(local, 'remote', '-v');
    expect(config).not.toContain('ghs_');
    expect(hosts.secrets()).toEqual(['ghs_11_1_secretpart']);
    const state = { events: [] as unknown[], messages: [] as unknown[] };
    const store = { journal: { appendEvent: (entry: unknown) => state.events.push(entry), appendMessage: (entry: unknown) => state.messages.push(entry) } };
    const journal = new Journal(store as unknown as ControlStore, () => undefined, () => [], () => hosts.secrets());
    journal.event(null, null, 'test', 'git said https://x-access-token:ghs_11_1_secretpart@github.com');
    expect(JSON.stringify(state)).not.toContain('ghs_11_1_secretpart');
    expect(JSON.stringify(state)).toContain('[redacted]');
  });

  it('gives the synchronous base fetch a token that is not about to expire', async () => {
    const fake = await fakeGitHub({ lifetime: 4 * 60_000 });
    const github = new ControlGitHub(undefined, fake.request, settings()), host = githubCodeHost(github);
    const hosts = new CodeHosts(() => true); hosts.register('aiws.github', host);
    const first = await hosts.gitAuth('https://github.com/acme/app.git');
    // A token with less than the refresh margin left is replaced at once.
    const second = await hosts.gitAuth('https://github.com/acme/app.git');
    expect(first!.password).toBe('ghs_11_1_secretpart'); expect(second!.password).toBe('ghs_11_2_secretpart');
    expect(hosts.cachedGitAuth('https://github.com/acme/app.git')?.password).toBe('ghs_11_2_secretpart');
  });
});


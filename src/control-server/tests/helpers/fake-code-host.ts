import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * An installed plugin whose server code registers a code host for https://fake.test/<owner>/<repo> remotes. It keeps
 * its work items, comments, pull requests and accounts in memory, on globalThis so a test can play the people on the
 * host. Its sign-in sends the browser to https://fake.test/login and answers a code with the account `signInCodes`
 * names for it.
 */
const FAKE_HOST_SERVER = String.raw`
import { randomUUID } from 'node:crypto';
export function activate(context) {
  const host = globalThis.__fakeCodeHost = { items: [], comments: [], posted: [], reactions: [], created: [], merged: [], deleted: [], accounts: [], signInCodes: {}, nextComment: 1000 };
  const url = (number) => 'https://fake.test/acme/app/tickets/' + number;
  const now = () => new Date().toISOString();
  context.codeHosts.register({
    id: 'fakehost', name: 'Fake Host',
    identity: { status: async () => ({ authenticated: true, source: 'test', login: 'aiws-bot', scopes: [], missing: [] }) },
    repositories: {
      fromRemote: (remote) => /^https:\/\/fake\.test\/([^/]+\/[^/.]+)(?:\.git)?$/.exec(remote)?.[1] ?? null,
      detect: async () => ({ repository: 'acme/app', defaultBranch: 'main' }),
    },
    connections: {
      validate: (input) => ({ host: 'fakehost', repository: String(input.repository) }),
      connect: async () => ({ host: 'fakehost', repository: 'acme/app' }),
    },
    workItems: {
      noun: 'ticket',
      // Tickets of people without write access (trusted: false) never become tasks; the ones opened since the connection are reported as opened, with their author.
      async sync(project, tasks, options) {
        const result = tasks.map((task) => ({ ...task })), untrusted = [], opened = [], openedBy = {};
        for (const item of host.items) {
          if (result.some((task) => task.workItem?.number === item.number) || options.ignored?.includes(item.number)) continue;
          if (item.trusted === false) { untrusted.push(item.number); continue; }
          result.push({ id: 'task_' + randomUUID(), projectId: project.id, title: item.title, description: item.body, status: 'backlog', tags: item.labels ?? [],
            ...(item.command ? { provider: 'command', command: item.command } : { provider: options.defaultProvider }),
            priority: 0, dependsOn: [], autoStart: false, currentRunId: null, createdAt: now(), updatedAt: now(), workItem: { number: item.number, url: url(item.number) } });
          if ((item.createdAt ?? now()) >= options.connectedAt) { opened.push(item.number); if (item.author) openedBy[item.number] = item.author; }
        }
        return { tasks: result, labels: [], untrusted, opened, openedBy };
      },
      download: async () => ({ repository: 'acme/app', tasks: [], labels: [], untrusted: 0 }),
      async lookup(project, number) {
        const item = host.items.find((entry) => entry.number === number);
        if (!item) throw new Error('No such ticket.');
        return { number, title: item.title, body: item.body, url: url(number), state: 'open' };
      },
    },
    comments: {
      list: async (project, since) => host.comments.filter((comment) => comment.createdAt >= since),
      post: async (project, workItem, body) => { host.posted.push({ workItem, body }); return { id: host.nextComment++, url: url(workItem) + '#comment' }; },
      react: async (project, id, reaction) => { host.reactions.push({ id, reaction }); },
    },
    pullRequests: {
      create: async (project, task) => { host.created.push(task.id); return { number: 7, url: 'https://fake.test/acme/app/pull/7' }; },
      changes: async () => ({ root: null, branch: null, base: null, files: [] }),
      merge: async (project, task) => { host.merged.push(task.pullRequest?.number); return { number: 7, url: 'https://fake.test/acme/app/pull/7', merged: false, message: 'Fake Host waits for checks.', headSha: 'a'.repeat(40) }; },
      deleteBranch: async (project, branch) => { host.deleted.push(branch); return true; },
    },
    users: { lookup: async (login) => host.accounts.find((account) => account.login === login || account.id === login) ?? null },
    signIn: {
      authorizationUrl: ({ redirectUri, state }) => 'https://fake.test/login?state=' + encodeURIComponent(state) + '&redirect_uri=' + encodeURIComponent(redirectUri),
      async complete({ code }) {
        const account = host.accounts.find((entry) => entry.id === host.signInCodes[code]);
        if (!account) throw new Error('Unknown code.');
        return { subject: account.id, login: account.login, name: account.name ?? account.login, ...(account.email ? { email: account.email, emailVerified: true } : {}), groups: [] };
      },
    },
  });
}`;

export interface FakeAccount { id: string; login: string; name?: string; email?: string }
export interface FakeItem { number: number; title: string; body: string; trusted?: boolean; createdAt?: string; labels?: string[]; command?: { executable: string; args: string[] }; author?: FakeAccount }
export interface FakeHost {
  items: FakeItem[]; comments: Array<Record<string, unknown>>; posted: Array<{ workItem: number; body: string }>; reactions: Array<{ id: number; reaction: string }>; created: string[]; merged: number[];
  /** Accounts `users.lookup` and the sign-in know; `signInCodes` maps a sign-in code to an account id. */
  accounts: FakeAccount[]; signInCodes: Record<string, string>;
}
/** The running fake host's records. */
export const fake = (): FakeHost => (globalThis as unknown as { __fakeCodeHost: FakeHost }).__fakeCodeHost;
/** Forgets the fake host after a test. */
export const forgetFakeHost = (): void => { delete (globalThis as { __fakeCodeHost?: unknown }).__fakeCodeHost; };

/** Polls until `done` holds for what `read` returns. */
export async function waitFor<T>(read: () => T, done: (value: T) => boolean, timeout = 10_000): Promise<T> {
  const started = Date.now();
  for (;;) { const value = read(); if (done(value)) return value; if (Date.now() - started > timeout) throw new Error(`Timed out: ${JSON.stringify(value)?.slice(0, 500)}`); await new Promise((resolve) => setTimeout(resolve, 25)); }
}

/** A Git repository with a fake.test origin, and the fake host plugin's folder (to install with POST /api/plugins), under `root`. */
export function fakeHostFixture(root: string): { repository: string; plugin: string } {
  const repository = join(root, 'app'); mkdirSync(repository);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repository, encoding: 'utf8' });
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.test');
  writeFileSync(join(repository, 'README.md'), 'app\n'); git('add', '.'); git('commit', '-q', '-m', 'init');
  git('remote', 'add', 'origin', 'https://fake.test/acme/app.git');
  const plugin = join(root, 'acme.fakehost'); mkdirSync(plugin);
  writeFileSync(join(plugin, 'plugin.json'), JSON.stringify({ id: 'acme.fakehost', name: 'Fake host', version: '1.0.0', server: 'server.js' }));
  writeFileSync(join(plugin, 'server.js'), FAKE_HOST_SERVER);
  return { repository, plugin };
}

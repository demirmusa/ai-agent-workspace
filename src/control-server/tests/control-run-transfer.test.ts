import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { startControlServer, type RunningControlServer } from '../server.js';
import { executionBackends, type AgentPaths, type ExecutionBackend, type LaunchSpec, type PreparedLaunch, type RuntimeCallbacks, type RuntimeHandle } from '../execution-backends/index.js';
import { commitTaskBranch } from '../worktrees.js';
import type { CodeHostProvider } from '../code-hosts.js';
import type { Project, Task } from '../types.js';
import { downloadRunWorkspace, uploadRunResult, type TransferTarget } from '../../cli/commands/control/transfer.js';
import { writeZipArchive } from '../../shared/core/zip-archive.js';
import { createProgram } from '../../cli/program.js';
import { removeTempRoot } from './helpers/temp-root.js';
import { everyProvider } from './helpers/every-provider.js';

/** A remote backend like Kubernetes: the agent runs elsewhere, shares no disk with the service and gets a run token; `work` plays the worker. */
class TransferBackend implements ExecutionBackend {
  readonly id = 'transfer-remote';
  readonly name = 'Transfer test workers';
  readonly label = 'Transfer test workers';
  readonly capabilities = { host: false, pause: false, pty: false };
  work: (spec: LaunchSpec, callbacks: RuntimeCallbacks) => Promise<void> = async () => {};
  launches: LaunchSpec[] = [];
  /** Why a worker failed, so a test can show it. */
  failures: string[] = [];
  agentPaths(): AgentPaths { return { workspace: '/worker/workspace', input: '/worker/input', skills: '/worker/skills', join: posix.join }; }
  prepare(spec: LaunchSpec): PreparedLaunch { return { executable: 'worker', args: [], input: spec.invocation.input, env: {} }; }
  launch(spec: LaunchSpec, _prepared: PreparedLaunch, callbacks: RuntimeCallbacks): RuntimeHandle {
    this.launches.push(spec);
    let closed = false;
    const close = (code: number, error?: string): void => { if (!closed) { closed = true; callbacks.close(code, error); } };
    // The worker's init, agent and finish steps run after launch returns, as a pod would.
    setTimeout(() => { this.work(spec, { ...callbacks, close }).catch((error: unknown) => { this.failures.push(String((error as Error).stack ?? error)); close(1, (error as Error).message); }); }, 10);
    return { pid: undefined, pause: async () => 'suspended', resume: async () => {}, stop: async () => { close(137, 'Removed.'); } };
  }
}

const roots: string[] = [], servers: RunningControlServer[] = [], fakes: Server[] = [];
let backend: TransferBackend;
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(fakes.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  executionBackends.unregister('transfer-remote');
  for (const root of roots.splice(0)) await removeTempRoot(root);
});

const gitIn = (cwd: string) => (...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
async function waitFor<T>(read: () => T, done: (value: T) => boolean, timeout = 20_000): Promise<T> {
  const started = Date.now();
  for (;;) { const value = read(); if (done(value)) return value; if (Date.now() - started > timeout) throw new Error(`Timed out: ${JSON.stringify(value)?.slice(0, 500)}`); await new Promise((resolve) => setTimeout(resolve, 25)); }
}

/**
 * A service with a Git project whose origin is a local bare repository, a code host that opens pull requests for it
 * (it commits and pushes the task branch with the service's Git, as a real host does), and the transfer backend.
 */
async function setup(options: { protectedPaths?: string[] } = {}) {
  backend = new TransferBackend(); executionBackends.register(backend);
  const root = mkdtempSync(join(tmpdir(), 'aiws-transfer-')); roots.push(root);
  const origin = join(root, 'origin.git'), repository = join(root, 'app');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  mkdirSync(repository); const git = gitIn(repository);
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.test'); git('config', 'core.autocrlf', 'false');
  writeFileSync(join(repository, 'README.md'), 'app\n');
  if (options.protectedPaths) { mkdirSync(join(repository, '.aiworkspace')); writeFileSync(join(repository, '.aiworkspace', 'config.json'), JSON.stringify({ security: { protectedPaths: options.protectedPaths } })); }
  git('add', '.'); git('commit', '-q', '-m', 'init'); git('remote', 'add', 'origin', origin); git('push', '-q', 'origin', 'main');
  const running = await startControlServer({ host: '127.0.0.1', port: 0, dataDir: everyProvider(join(root, 'data')), skills: { home: join(root, 'home') }, transfer: { maxBytes: 64 * 1024 * 1024, timeoutMs: 30_000 } }); servers.push(running);
  const host = { created: [] as Array<{ taskId: string; headSha: string }> };
  const provider: CodeHostProvider = {
    id: 'test-host', name: 'Test Host',
    repositories: { fromRemote: (remote) => remote.endsWith('origin.git') ? 'acme/app' : null, detect: async () => ({ repository: 'acme/app', defaultBranch: 'main' }) },
    pullRequests: {
      create: async (_project: Project, task: Task) => {
        const tree = task.worktree!; commitTaskBranch(task, tree.path, tree.branch);
        const headSha = gitIn(tree.path)('rev-parse', 'HEAD'); gitIn(tree.path)('push', '-q', 'origin', `refs/heads/${tree.branch}:refs/heads/${tree.branch}`);
        host.created.push({ taskId: task.id, headSha }); return { number: 7, url: 'https://test.host/acme/app/pull/7', headSha };
      },
      changes: async () => ({ root: null, branch: null, base: null, files: [], patches: {}, additions: 0, deletions: 0, truncated: false }),
      merge: async () => { throw new Error('Not merged in this test.'); },
      deleteBranch: async () => true,
    },
  } as CodeHostProvider;
  running.service.codeHosts.register('test-host-plugin', provider);
  const service = running.service;
  const project = service.createProject({ name: 'App', repositoryPath: repository, useWorktree: true, mainBranch: 'main', taskMergeMode: 'pull-request' });
  service.updateSettings({ executionMode: 'transfer-remote' });
  const call = async (path: string, init: { method?: string; token?: string; body?: Buffer | string; type?: string } = {}) => {
    const response = await fetch(`${running.url}${path}`, { method: init.method ?? 'GET', headers: { ...(init.token ? { authorization: `Bearer ${init.token}` } : {}), ...(init.type ? { 'content-type': init.type } : {}) }, ...(init.body === undefined ? {} : { body: init.body }) });
    const text = await response.text(); let body: any = text; try { body = JSON.parse(text); } catch { /* Not JSON. */ }
    return { status: response.status, body };
  };
  const target = (spec: LaunchSpec): TransferTarget => ({ url: running.url, token: spec.options.token, runId: spec.run.id, timeoutMs: 30_000 });
  return { root, origin, repository, running, service, project, host, call, target };
}

/** Starts a task whose worker waits until `release` is called; returns its launch. */
async function waitingRun(context: Awaited<ReturnType<typeof setup>>, title = 'Remote work') {
  let release!: () => void; const released = new Promise<void>((resolve) => { release = resolve; });
  backend.work = async (_spec, callbacks) => { await released; callbacks.close(0); };
  const task = context.service.createTask({ projectId: context.project.id, title, description: 'Change the app.', provider: 'command', command: { executable: 'worker', args: [] } });
  const run = context.service.startTask(task.id);
  const spec = await waitFor(() => backend.launches.find((item) => item.run.id === run.id), Boolean);
  return { task, run, spec, release };
}

/** A worker's clone of the run's source with one more commit, and a bundle of it. */
async function workerCommit(context: Awaited<ReturnType<typeof setup>>, spec: LaunchSpec, files: Record<string, string>, name = 'worker') {
  const workspace = join(context.root, name);
  const downloaded = await downloadRunWorkspace(context.target(spec), { workspace });
  const git = gitIn(workspace); git('config', 'user.name', 'Worker'); git('config', 'user.email', 'worker@example.test'); git('config', 'core.autocrlf', 'false');
  for (const [path, content] of Object.entries(files)) { mkdirSync(join(workspace, posix.dirname(path)), { recursive: true }); writeFileSync(join(workspace, path), content); }
  git('add', '--all'); git('commit', '-q', '-m', 'Worker change');
  return { workspace, git, downloaded };
}
const bundleOf = (cwd: string, ...revisions: string[]): Buffer => {
  const file = join(cwd, '..', `upload-${Math.random().toString(36).slice(2)}.bundle`);
  gitIn(cwd)('bundle', 'create', '--quiet', file, ...revisions); return readFileSync(file);
};

describe('run workspace transfer', () => {
  it('moves a run to a remote worker and delivers its result through the code host with the service\'s credentials', async () => {
    const context = await setup(), { service, host, call } = context;
    let downloaded: any, completed: any, finished: any;
    backend.work = async (spec, callbacks) => {
      const workspace = join(context.root, 'pod', 'workspace'), input = join(context.root, 'pod', 'input');
      // The worker has its run token and the control URL, nothing else.
      vi.stubEnv('AIWS_CONTROL_TOKEN', spec.options.token!);
      const cli = async (...args: string[]) => {
        let printed = ''; const write = vi.spyOn(process.stdout, 'write').mockImplementation((value) => { printed += String(value); return true; });
        const error = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        try { await createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', '--url', context.running.url, ...args, '--run', spec.run.id]); }
        finally { write.mockRestore(); error.mockRestore(); }
        return JSON.parse(printed);
      };
      // Init step: input and source.
      downloaded = await cli('transfer', 'download', '--workspace', workspace, '--input', input);
      expect(readFileSync(join(input, 'prompt.md'), 'utf8')).toContain('Change the app.');
      expect(existsSync(join(input, 'agents.json'))).toBe(true);
      const git = gitIn(workspace); git('config', 'user.name', 'Worker'); git('config', 'user.email', 'worker@example.test');
      // The worker's clone carries no remote, so no URL or credential of the service.
      expect(git('remote')).toBe('');
      expect(readFileSync(join(workspace, '.git', 'config'), 'utf8')).not.toMatch(/\burl\s*=/);
      // The agent commits, leaves one change uncommitted and completes: the result is uploaded before the run ends.
      writeFileSync(join(workspace, 'feature.txt'), 'remote work\n'); git('add', 'feature.txt'); git('commit', '-q', '-m', 'Add the feature');
      writeFileSync(join(workspace, 'notes.txt'), 'left over\n');
      completed = await cli('complete', '--workspace', workspace, '--summary', 'Done remotely.');
      // After completion the token reaches only the result upload, until the worker exits.
      expect((await call(`/api/runs/${spec.run.id}`, { token: spec.options.token })).status).toBe(401);
      // Finish step: what came after the completion.
      writeFileSync(join(workspace, 'after.txt'), 'after\n'); git('add', 'after.txt'); git('commit', '-q', '-m', 'After completion');
      finished = await cli('transfer', 'upload', '--workspace', workspace);
      callbacks.close(0);
    };
    // A provider that may still finish its turn after completing keeps the worker alive for its finish step.
    const task = service.createTask({ projectId: context.project.id, title: 'Remote feature', description: 'Change the app.', provider: 'claude' });
    const run = service.startTask(task.id);
    await waitFor(() => service.task(task.id).pullRequest ?? backend.failures[0], Boolean);
    const branch = `aiws/${task.id}`, tree = service.task(task.id).worktree!, main = gitIn(context.repository)('rev-parse', 'main');
    expect(backend.failures).toEqual([]);
    expect(downloaded).toMatchObject({ runId: run.id, branch, commit: main });
    expect(completed).toMatchObject({ id: run.id, status: 'completed' });
    expect(finished).toMatchObject({ runId: run.id, branch, commits: 1 });
    expect(service.run(run.id).status).toBe('completed');
    // The branch moved on the server, the host opened the pull request from it, and origin received it from the service.
    expect(service.task(task.id).pullRequest).toMatchObject({ number: 7 });
    expect(host.created).toEqual([{ taskId: task.id, headSha: gitIn(tree.path)('rev-parse', 'HEAD') }]);
    for (const [file, content] of [['feature.txt', 'remote work'], ['notes.txt', 'left over'], ['after.txt', 'after']]) expect(gitIn(context.origin)('show', `refs/heads/${branch}:${file}`)).toBe(content);
    expect(gitIn(context.origin)('rev-list', '--count', `main..refs/heads/${branch}`)).toBe('3');
    expect(gitIn(context.repository)('rev-parse', 'main')).toBe(main);
    expect(service.snapshot().events.filter((event) => event.runId === run.id && event.type === 'transfer.result')).toHaveLength(2);
    // The token died with the worker; no bundle stayed behind.
    expect((await call(`/api/runs/${run.id}/workspace/source`, { token: backend.launches[0]!.options.token })).status).toBe(401);
    expect(readdirSync(join(context.root, 'data', 'runs', run.id, 'transfer'))).toEqual([]);
  }, 60_000);

  it('refuses bundles that touch other refs, start elsewhere or rewrite the branch', async () => {
    const context = await setup(), { call, service } = context;
    const { task, run, spec, release } = await waitingRun(context);
    const token = spec.options.token, branch = `aiws/${task.id}`;
    const { workspace, git, downloaded } = await workerCommit(context, spec, { 'a.txt': 'a\n' });
    const base = downloaded.commit, upload = (body: Buffer | string, query = `?base=${base}`) => call(`/api/runs/${run.id}/workspace/result${query}`, { method: 'POST', token, type: 'application/x-git-bundle', body });

    git('branch', 'main', 'HEAD');
    expect(await upload(bundleOf(workspace, 'refs/heads/main', `refs/heads/${branch}`, `^${base}`))).toMatchObject({ status: 422, body: { error: expect.stringContaining(`may hold only the task branch refs/heads/${branch}`) } });
    git('switch', '-q', '-c', 'other'); writeFileSync(join(workspace, 'b.txt'), 'b\n'); git('add', '.'); git('commit', '-q', '-m', 'other');
    expect((await upload(bundleOf(workspace, `${base}..refs/heads/other`))).status).toBe(422);
    git('switch', '-q', branch);
    expect(await upload('not a bundle')).toMatchObject({ status: 422, body: { error: 'The upload is not a Git bundle.' } });
    expect((await upload(bundleOf(workspace, `${base}..refs/heads/${branch}`), '')).status).toBe(400);
    // The result must start from the commit the branch is at on the server.
    expect(await upload(bundleOf(workspace, `${base}..refs/heads/${branch}`), `?base=${'1'.repeat(40)}`)).toMatchObject({ status: 409, body: { error: expect.stringContaining('Download the source again') } });
    // History the server does not have (another repository) does not fit.
    const stranger = join(context.root, 'stranger'); mkdirSync(stranger); const other = gitIn(stranger);
    other('init', '-q', '-b', branch); other('config', 'user.name', 'X'); other('config', 'user.email', 'x@example.test');
    writeFileSync(join(stranger, 'x'), '1'); other('add', '.'); other('commit', '-q', '-m', 'one'); const first = other('rev-parse', 'HEAD');
    writeFileSync(join(stranger, 'x'), '2'); other('commit', '-qam', 'two');
    expect(await upload(bundleOf(stranger, `${first}..refs/heads/${branch}`))).toMatchObject({ status: 422, body: { error: expect.stringContaining('does not fit this repository') } });
    // A rewritten branch (the base commit amended away) is not a fast-forward of it.
    git('reset', '-q', '--hard', base); git('commit', '-q', '--amend', '-m', 'rewritten');
    writeFileSync(join(workspace, 'c.txt'), 'c\n'); git('add', '.'); git('commit', '-q', '-m', 'on the rewrite');
    expect(await upload(bundleOf(workspace, `refs/heads/${branch}`))).toMatchObject({ status: 422, body: { error: expect.stringContaining(`does not build on ${base.slice(0, 7)}`) } });
    // Nothing reached the task branch; once the run ended its token gets nowhere.
    expect(gitIn(service.task(task.id).worktree!.path)('rev-parse', 'HEAD')).toBe(base);
    release();
    await waitFor(() => service.run(run.id).status, (status) => status === 'completed');
    expect((await upload(bundleOf(workspace, `refs/heads/${branch}`))).status).toBe(401);
  }, 60_000);

  it('refuses a result that changes protected paths, checked as of the base commit', async () => {
    const context = await setup({ protectedPaths: ['.github/workflows/**', '.aiworkspace/**'] }), { call } = context;
    const { task, run, spec, release } = await waitingRun(context);
    const branch = `aiws/${task.id}`;
    const { workspace, git, downloaded } = await workerCommit(context, spec, { '.github/workflows/ci.yml': 'on: push\n' });
    const response = await call(`/api/runs/${run.id}/workspace/result?base=${downloaded.commit}`, { method: 'POST', token: spec.options.token, type: 'application/x-git-bundle', body: bundleOf(workspace, `${downloaded.commit}..refs/heads/${branch}`) });
    expect(response).toMatchObject({ status: 403, body: { error: expect.stringContaining('.github/workflows/ci.yml') } });
    // Removing the rule in the same result does not help: the rule is read from the base commit.
    git('reset', '-q', '--hard', downloaded.commit);
    writeFileSync(join(workspace, '.aiworkspace', 'config.json'), '{}'); git('commit', '-qam', 'drop the rule');
    expect((await call(`/api/runs/${run.id}/workspace/result?base=${downloaded.commit}`, { method: 'POST', token: spec.options.token, type: 'application/x-git-bundle', body: bundleOf(workspace, `${downloaded.commit}..refs/heads/${branch}`) })).status).toBe(403);
    // Other paths go through.
    git('reset', '-q', '--hard', downloaded.commit); writeFileSync(join(workspace, 'src.txt'), 'ok\n'); git('add', '.'); git('commit', '-q', '-m', 'allowed');
    expect(await uploadRunResult(context.target(spec), workspace)).toMatchObject({ commits: 1 });
    release();
  }, 60_000);

  it('enforces the size limit and the time limit of transfers', async () => {
    const context = await setup(), { call, service } = context;
    const { task, run, spec, release } = await waitingRun(context);
    const { workspace, downloaded } = await workerCommit(context, spec, { 'big.bin': Array.from({ length: 4000 }, (_, index) => `${index}:${Math.random()}`).join('\n') });
    const bundle = bundleOf(workspace, `${downloaded.commit}..refs/heads/aiws/${task.id}`), path = `/api/runs/${run.id}/workspace/result?base=${downloaded.commit}`;
    Object.assign(service.runTransfer.limits, { maxBytes: 1024 });
    // Refused up front by its declared length, and while streaming without one.
    expect(await call(path, { method: 'POST', token: spec.options.token, type: 'application/x-git-bundle', body: bundle })).toMatchObject({ status: 413, body: { error: expect.stringContaining('larger than the limit') } });
    const streamed = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const url = new URL(path, context.running.url);
      const sent = httpRequest(url, { method: 'POST', headers: { authorization: `Bearer ${spec.options.token}`, 'content-type': 'application/x-git-bundle', 'transfer-encoding': 'chunked' } }, (response) => {
        let body = ''; response.on('data', (chunk) => { body += chunk; }); response.on('end', () => resolve({ status: response.statusCode!, body }));
      });
      sent.on('error', reject);
      for (let offset = 0; offset < bundle.length; offset += 256) sent.write(bundle.subarray(offset, offset + 256));
      sent.end();
    });
    expect(streamed.status).toBe(413);
    // The source is refused when it is larger than the limit, too.
    Object.assign(service.runTransfer.limits, { maxBytes: 100 });
    expect((await call(`/api/runs/${run.id}/workspace/source`, { token: spec.options.token })).status).toBe(413);
    // An upload that does not finish in time is cut off with 408.
    Object.assign(service.runTransfer.limits, { maxBytes: 64 * 1024 * 1024, timeoutMs: 300 });
    const slow = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const sent = httpRequest(new URL(path, context.running.url), { method: 'POST', headers: { authorization: `Bearer ${spec.options.token}`, 'content-type': 'application/x-git-bundle', 'content-length': String(bundle.length) } }, (response) => {
        let body = ''; response.on('data', (chunk) => { body += chunk; }); response.on('end', () => resolve({ status: response.statusCode!, body }));
      });
      sent.on('error', reject);
      sent.write(bundle.subarray(0, 100)); // and never the rest
    });
    expect(slow.status).toBe(408);
    expect(JSON.parse(slow.body).error).toContain('did not finish within');
    expect(gitIn(service.task(task.id).worktree!.path)('rev-parse', 'HEAD')).toBe(downloaded.commit);
    expect(readdirSync(join(context.root, 'data', 'runs', run.id, 'transfer'))).toEqual([]);
    release();
  }, 60_000);

  it('serves only the run\'s own workspace, only while it is active, and only from a committed workspace', async () => {
    const context = await setup(), { call, service } = context;
    const first = await waitingRun(context, 'First'), second = await waitingRun(context, 'Second');
    expect((await call(`/api/runs/${second.run.id}/workspace/source`, { token: first.spec.options.token })).status).toBe(403);
    expect((await call(`/api/runs/${second.run.id}/workspace/input`, { token: first.spec.options.token })).status).toBe(403);
    expect((await call(`/api/runs/${second.run.id}/workspace/result?base=${'0'.repeat(40)}`, { method: 'POST', token: first.spec.options.token, type: 'application/x-git-bundle', body: 'x' })).status).toBe(403);
    // A server workspace with uncommitted changes cannot be sent: a bundle carries commits only.
    writeFileSync(join(service.task(first.task.id).worktree!.path, 'dirty.txt'), 'x');
    expect(await call(`/api/runs/${first.run.id}/workspace/source`, { token: first.spec.options.token })).toMatchObject({ status: 409, body: { error: expect.stringContaining('uncommitted changes') } });
    first.release(); second.release();
    await waitFor(() => [service.run(first.run.id).status, service.run(second.run.id).status], (statuses) => statuses.every((status) => status === 'completed'));
    // The operator cannot transfer an ended run either.
    expect(await call(`/api/runs/${second.run.id}/workspace/source`)).toMatchObject({ status: 409, body: { error: expect.stringContaining('has ended') } });
  }, 60_000);
});

describe('run input on the worker', () => {
  /** A control server stand-in that serves `archive` as the run input. */
  async function serving(archive: Buffer): Promise<string> {
    const server = createServer((_request, response) => { response.writeHead(200, { 'content-type': 'application/zip' }); response.end(archive); });
    fakes.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  }
  const download = async (archive: Buffer) => {
    const root = mkdtempSync(join(tmpdir(), 'aiws-transfer-input-')); roots.push(root);
    const url = await serving(archive);
    const result = await downloadRunWorkspace({ url, token: undefined, runId: 'run_x', timeoutMs: 5000 }, { workspace: join(root, 'workspace'), input: join(root, 'input') }).then(() => undefined, (error: Error) => error.message);
    return { root, result };
  };

  it('refuses entries that leave their folder, absolute paths and symbolic links', async () => {
    for (const name of ['../escape.txt', 'input/../../escape.txt', '/etc/escape.txt', 'C:/escape.txt', 'input/../skills/../../x', 'other/file.txt', 'input']) {
      const { root, result } = await download(writeZipArchive(new Map([[name, Buffer.from('x')]])));
      expect(result, name).toMatch(/outside its folders|must stay/);
      expect(existsSync(join(root, 'escape.txt'))).toBe(false);
    }
    const link = writeZipArchive(new Map([['input/link', Buffer.from('/etc/passwd')]]));
    // Mark the entry as a symbolic link in its external attributes.
    const central = link.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    link.writeUInt32LE((0o120777 << 16) >>> 0, central + 38);
    expect((await download(link)).result).toContain('symbolic link');
  });
});

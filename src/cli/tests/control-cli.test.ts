import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { controlRequest } from '../commands/control.js';
import { readZipArchive } from '../../control-server/plugins.js';
import { startControlServer } from '../../control-server/index.js';
import { executionBackends, NativeBackend } from '../../control-server/execution-backends/index.js';
import { createProgram } from '../program.js';
import { NATIVE_CONTRACT } from '../../shared/contract/native-contract.js';

const servers: ReturnType<typeof createServer>[] = [];
const directories: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done())))); await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });
describe('Control CLI', () => {
  it('reports remaining quotas and refreshes only the selected provider', async () => {
    const home = await mkdtemp(join(tmpdir(), 'aiws-quotas-')); directories.push(home);
    const resetsAt = new Date(Date.now() + 3600000).toISOString();
    await writeFile(join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'test-secret' } }));
    const remote = vi.fn(async () => Response.json({
      five_hour: { utilization: 100, resets_at: resetsAt }, seven_day: { utilization: 0 },
      seven_day_opus: { utilization: 32.5, resets_at: resetsAt },
    }));
    const running = await startControlServer({ port: 0, dataDir: home, tokenUsage: { home, claudeDir: home, env: {}, fetch: remote } });
    try {
      running.service.updateSettings({ addedProviders: ['codex', 'claude'] });
      let printed = ''; vi.spyOn(process.stdout, 'write').mockImplementation((value) => { printed = String(value); return true; });
      const quotas = async (...args: string[]) => {
        await createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', '--url', running.url, 'quotas', ...args]);
        return JSON.parse(printed);
      };
      const local = await quotas();
      expect(remote).not.toHaveBeenCalled();
      expect(local.providers).toHaveLength(2);
      expect(local.providers).toContainEqual(expect.objectContaining({ key: 'codex', short: expect.objectContaining({ remainingPercent: null }) }));
      expect(await quotas('--provider', 'claude', '--refresh')).toMatchObject({
        timestamp: expect.any(String), providers: [{
          key: 'claude', source: 'api', short: { usedPercent: 100, remainingPercent: 0, resetsAt },
          weekly: { remainingPercent: 100 }, buckets: [{ window: { remainingPercent: 67.5, resetsAt } }],
        }],
      });
      expect(remote).toHaveBeenCalledTimes(1);
      expect(printed).not.toContain('test-secret');
    } finally { await running.close(); }
  }, 30000);
  it('finds the running service on any port without --url, and names the address when it cannot connect', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aiws-discovery-')); directories.push(directory);
    vi.stubEnv('AIWS_CONTROL_URL', ''); vi.stubEnv('AIWS_CONTROL_TOKEN', ''); vi.stubEnv('AIWS_CONTROL_DATA', ''); vi.stubEnv('AIWS_CONTROL_DATA_DIR', directory);
    try {
      const running = await startControlServer({ port: 0, dataDir: directory });
      const closed = new URL(running.url);
      try {
        running.service.createProject({ name: 'Discovered', repositoryPath: directory });
        let printed = ''; const write = vi.spyOn(process.stdout, 'write').mockImplementation((value) => { printed += String(value); return true; });
        await createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', 'projects', 'list']);
        write.mockRestore();
        expect(printed).toContain('Discovered');
      } finally { await running.close(); }
      await expect(controlRequest(closed.origin, undefined, '/api/state')).rejects.toThrow(`Cannot reach the AIWS control server at ${closed.origin} (ECONNREFUSED)`);
    } finally { vi.unstubAllEnvs(); }
  }, 30000);
  it('manages milestones and the tasks in them through a running control service', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aiws-milestones-cli-')); directories.push(directory);
    vi.stubEnv('AIWS_CONTROL_TOKEN', '');
    const running = await startControlServer({ port: 0, dataDir: directory });
    try {
      const project = running.service.createProject({ name: 'Milestones', repositoryPath: directory });
      let printed = ''; vi.spyOn(process.stdout, 'write').mockImplementation((value) => { printed = String(value); return true; });
      const run = async (...args: string[]) => { await createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', '--url', running.url, ...args]); return JSON.parse(printed); };
      await run('milestones', 'create', project.id, 'Later', '--due', '2026-12-31');
      const created = await run('milestones', 'create', project.id, 'Sooner', '--due', '2026-11-30', '--description', 'First release', '--current');
      const sooner = created.milestones.find((entry: any) => entry.title === 'Sooner'), later = created.milestones.find((entry: any) => entry.title === 'Later');
      expect(created.currentMilestoneId).toBe(sooner.id);
      const task = await run('tasks', 'create', project.id, 'Joins the current milestone');
      expect(task.milestoneId).toBe(sooner.id);
      const loose = await run('tasks', 'create', project.id, 'No milestone', '--milestone', 'none');
      expect(loose.milestoneId).toBeUndefined();
      expect((await run('milestones', 'list', project.id)).map((entry: any) => [entry.title, entry.current, entry.taskCount])).toEqual([['Sooner', true, 1], ['Later', false, 0]]);
      expect((await run('milestones', 'show', project.id, sooner.id)).tasks).toEqual([{ id: task.id, title: 'Joins the current milestone', status: 'backlog' }]);
      expect((await run('tasks', 'list', '--project', project.id, '--milestone', 'none')).map((entry: any) => entry.id)).toEqual([loose.id]);
      expect(await run('milestones', 'assign', project.id, later.id, `${task.id},${loose.id}`)).toEqual({ moved: 2 });
      expect((await run('tasks', 'update', task.id, '--milestone', 'none')).milestoneId).toBeUndefined();
      expect((await run('milestones', 'current', project.id, later.id)).currentMilestoneId).toBe(later.id);
      expect((await run('milestones', 'current', project.id)).id).toBe(later.id);
      const closed = await run('milestones', 'update', project.id, later.id, '--state', 'closed', '--due', 'none', '--title', 'Later release');
      expect(closed.milestones.find((entry: any) => entry.id === later.id)).toMatchObject({ title: 'Later release', state: 'closed', dueOn: null });
      expect(closed.currentMilestoneId).toBe(sooner.id);
      expect((await run('milestones', 'list', project.id, '--state', 'closed')).map((entry: any) => entry.id)).toEqual([later.id]);
      expect((await run('milestones', 'delete', project.id, later.id)).milestones.map((entry: any) => entry.id)).toEqual([sooner.id]);
      expect((await run('tasks', 'show', loose.id)).milestoneId).toBeUndefined();
      expect(await run('milestones', 'current', project.id, 'none')).toMatchObject({ currentMilestoneId: null });
      expect((await run('tasks', 'create', project.id, 'Without a current milestone')).milestoneId).toBeUndefined();
    } finally { await running.close(); vi.unstubAllEnvs(); }
  }, 30000);
  it('groups projects into workspaces through a running control service', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aiws-workspaces-cli-')); directories.push(directory);
    vi.stubEnv('AIWS_CONTROL_TOKEN', '');
    const running = await startControlServer({ port: 0, dataDir: join(directory, 'data') });
    try {
      let printed = ''; vi.spyOn(process.stdout, 'write').mockImplementation((value) => { printed = String(value); return true; });
      const run = async (...args: string[]) => { await createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', '--url', running.url, ...args]); return JSON.parse(printed); };
      const personal = await run('workspaces', 'create', 'Personal');
      const blog = await run('projects', 'create', 'Blog', '--path', directory, '--workspace', 'personal');
      expect(blog.workspaceId).toBe(personal.id);
      const work = running.service.createProject({ name: 'Api', repositoryPath: directory });
      expect((await run('workspaces', 'list')).map((entry: any) => [entry.name, entry.projectIds])).toEqual([['Default', [work.id]], ['Personal', [blog.id]]]);
      expect((await run('projects', 'list', '--workspace', 'Personal')).map((entry: any) => entry.id)).toEqual([blog.id]);
      expect((await run('workspaces', 'move', 'Personal', work.id)).map((entry: any) => entry.workspaceId)).toEqual([personal.id]);
      expect((await run('workspaces', 'rename', personal.id, 'Home')).name).toBe('Home');
      expect(await run('workspaces', 'delete', 'Home')).toEqual({ movedProjectIds: [blog.id, work.id] });
      expect((await run('projects', 'list', '--workspace', 'Default')).map((entry: any) => entry.id)).toEqual([blog.id, work.id]);
    } finally { await running.close(); vi.unstubAllEnvs(); }
  }, 30000);
  it('manages plugins through the control API and packs a plugin folder offline', async () => {
    const requests: { method: string; url: string; body: any }[] = [];
    const server = createServer(async (request, response) => {
      let text = ''; for await (const chunk of request) text += chunk;
      requests.push({ method: request.method!, url: request.url!, body: text ? JSON.parse(text) : undefined });
      response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ ok: true, settings: { pointUnit: 'h' }, logs: [] }));
    }); servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test server');
    const directory = await mkdtemp(join(tmpdir(), 'aiws-plugin-cli-')); directories.push(directory);
    const output: any[] = []; vi.spyOn(process.stdout, 'write').mockImplementation((value) => { output.push(JSON.parse(String(value))); return true; });
    const run = async (...args: string[]) => createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', '--url', `http://127.0.0.1:${address.port}`, ...args]);
    const example = fileURLToPath(new URL('../../../examples/plugins/aiws-example-plugin', import.meta.url));
    await run('plugins', 'install', example, '--link');
    await run('plugins', 'disable', 'aiws.example'); await run('plugins', 'enable', 'aiws.example');
    await run('plugins', 'settings', 'aiws.example', '{"pointUnit":"h"}');
    await run('plugins', 'logs', 'aiws.example'); await run('plugins', 'remove', 'aiws.example'); await run('plugins', 'skill', '--force');
    const archive = join(directory, 'example.zip');
    await run('plugins', 'pack', example, '--out', archive);
    expect(output.at(-1)).toMatchObject({ id: 'aiws.example', version: '1.0.0', archive });
    await run('plugins', 'install', archive);
    expect(requests.map(({ method, url }) => `${method} ${url}`)).toEqual(['POST /api/plugins', 'PATCH /api/plugins/aiws.example', 'PATCH /api/plugins/aiws.example', 'PATCH /api/plugins/aiws.example',
      'GET /api/plugins/aiws.example/logs', 'DELETE /api/plugins/aiws.example', 'POST /api/plugin-skill', 'POST /api/plugins']);
    expect(requests[0]!.body).toEqual({ path: example, mode: 'link' });
    expect(requests[1]!.body).toEqual({ enabled: false }); expect(requests[3]!.body).toEqual({ settings: { pointUnit: 'h' } });
    expect(requests[6]!.body).toEqual({ force: true });
    expect((await readZipArchive(Buffer.from(requests[7]!.body.archive, 'base64'))).has('plugin.json')).toBe(true);
    expect(requests[7]!.body.fileName).toBe('example.zip');
  });
  it('reads individual management resources, a run\'s worker and the workers, and scopes task/run lists across projects', async () => {
    const paths: string[] = [];
    const state = {
      tasks: [{ id: 'task_a', projectId: 'project_a', status: 'ready' }, { id: 'task_b', projectId: 'project_b', status: 'ready' }, { id: 'task_c', projectId: 'project_a', status: 'done' }],
      runs: [{ id: 'run_a', taskId: 'task_a', status: 'running' }, { id: 'run_b', taskId: 'task_b', status: 'running' }, { id: 'run_c', taskId: 'task_c', status: 'completed' }],
    };
    const server = createServer((request, response) => {
      paths.push(request.url!); response.setHeader('content-type', 'application/json');
      // The list commands read pages (GET /api/tasks, /api/runs) and follow nextCursor; this server answers one page.
      const url = new URL(request.url!, 'http://localhost'), query = url.searchParams, list = (name: string) => query.get(name)?.split(',');
      const page = (items: unknown[]) => ({ items, nextCursor: null, total: items.length });
      if (url.pathname === '/api/tasks') { response.end(JSON.stringify(page(state.tasks.filter((task) => (!list('projectId') || list('projectId')!.includes(task.projectId)) && (!list('status') || list('status')!.includes(task.status)))))); return; }
      if (url.pathname === '/api/runs') {
        const projectTasks = list('projectId') && new Set(state.tasks.filter((task) => list('projectId')!.includes(task.projectId)).map((task) => task.id));
        response.end(JSON.stringify(page(state.runs.filter((run) => (!projectTasks || projectTasks.has(run.taskId)) && (!list('taskId') || list('taskId')!.includes(run.taskId)) && (!list('status') || list('status')!.includes(run.status))))));
        return;
      }
      response.end(JSON.stringify({ id: request.url!.split('/').at(-1) }));
    }); servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test server');
    const output: any[] = []; vi.spyOn(process.stdout, 'write').mockImplementation((value) => { output.push(JSON.parse(String(value))); return true; });
    const run = async (...args: string[]) => createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', '--url', `http://127.0.0.1:${address.port}`, ...args]);
    await run('projects', 'show', 'project_a'); await run('tasks', 'show', 'task_a'); await run('runs', 'show', 'run_a');
    await run('tasks', 'list', '--project', 'project_a', '--status', 'ready');
    await run('runs', 'list', '--project', 'project_a', '--status', 'running');
    await run('runs', 'list', '--task', 'task_c');
    await run('runs', 'list');
    await run('runs', 'worker', 'run_a'); await run('workers');
    expect(paths.slice(0, 3)).toEqual(['/api/projects/project_a', '/api/tasks/task_a', '/api/runs/run_a']);
    expect(paths.slice(3, 5)).toEqual(['/api/tasks?projectId=project_a&status=ready&archived=all&limit=200', '/api/runs?projectId=project_a&status=running&limit=200']);
    expect(paths.slice(-2)).toEqual(['/api/runs/run_a/worker', '/api/system/workers']);
    expect(output.slice(0, 3)).toEqual([{ id: 'project_a' }, { id: 'task_a' }, { id: 'run_a' }]);
    expect(output[3]).toEqual([state.tasks[0]]); expect(output[4]).toEqual([state.runs[0]]);
    expect(output[5]).toEqual([state.runs[2]]); expect(output[6]).toEqual(state.runs);
  });
  it('registers a GitHub-independent project/task/run/question command surface', () => {
    const program = createProgram();
    const control = program.commands.find((command) => command.name() === 'control');
    expect(control?.commands.map((command) => command.name())).toEqual(expect.arrayContaining(['serve', 'state', 'skills', 'projects', 'tasks', 'runs', 'questions', 'maintenance']));
  });
  it('leaves the native binary\'s commands to it and names them in the help of aiws control', () => {
    const control = createProgram().commands.find((command) => command.name() === 'control')!;
    const native = NATIVE_CONTRACT.nativeCommands.map((path) => path.split(' '));
    expect(native.length).toBeGreaterThan(0);
    // The last word of each path is not registered under its parent (`control runs complete` under `runs`).
    for (const [group, ...path] of native) {
      const parent = path.slice(0, -1).reduce((command, name) => command?.commands.find((child) => child.name() === name), control as typeof control | undefined);
      expect(group === 'control' && parent?.commands.some((command) => command.name() === path.at(-1)), path.join(' ')).toBe(false);
    }
    let help = ''; control.configureOutput({ writeOut: (text) => { help += text; } }).outputHelp();
    expect(help).toContain(`Commands of the native aiws binary (aiws control <command> --help shows their options):\n  ${native.map(([, ...path]) => path.join(' ')).join(', ')}`);
  });
  it('defines the options before a command that the hand-over to the native binary reads through', () => {
    const program = createProgram(), control = program.commands.find((command) => command.name() === 'control')!;
    const options = (command: typeof program) => Object.fromEntries(command.options.flatMap((option) => [option.short, option.long].filter((flag): flag is string => Boolean(flag)).map((flag) => [flag, option.required || option.optional ? 'value' : 'flag'])));
    // Help and version flags stop the search: the TypeScript CLI answers them.
    expect({ ...options(program), '-V': undefined, '--version': undefined }).toEqual({ ...NATIVE_CONTRACT.cli.rootOptions, '-V': undefined, '--version': undefined });
    expect(options(control)).toEqual(NATIVE_CONTRACT.cli.controlOptions);
  });
  it('sends JSON and a bearer token and surfaces API failures', async () => {
    const server = createServer((request, response) => {
      response.setHeader('content-type', 'application/json');
      if (request.url === '/bad') { response.writeHead(409); response.end(JSON.stringify({ error: 'Task already running' })); return; }
      let body = '';
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => response.end(JSON.stringify({ authorization: request.headers.authorization, method: request.method, body: JSON.parse(body) })));
    });
    servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test server');
    const base = `http://127.0.0.1:${address.port}`;
    await expect(controlRequest(base, 'test-only', '/api/tasks', 'POST', { title: 'Task' })).resolves.toEqual({ authorization: 'Bearer test-only', method: 'POST', body: { title: 'Task' } });
    await expect(controlRequest(base, undefined, '/bad')).rejects.toThrow('Task already running');
  });
  it('reads local skills and preserves explicit provider choices', async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const server = createServer((request, response) => {
      let body = ''; request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => { calls.push({ path: request.url ?? '', body: JSON.parse(body) }); response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ id: 'created' })); });
    });
    servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test server');
    const directory = await mkdtemp(join(tmpdir(), 'aiws-cli-profiles-')); directories.push(directory);
    const file = join(directory, 'SKILL.md'); await writeFile(file, '# Review skill\nRead the supporting resources.');
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const run = async (...args: string[]) => createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', '--url', `http://127.0.0.1:${address.port}`, ...args]);
    await run('skills', 'create', 'Review', '--file', file);
    await run('skills', 'import', '/srv/skills/review');
    await run('tasks', 'create', 'project_a', 'Inherited task', '--skills', 'skill_b');
    await run('tasks', 'update', 'task_a', '--provider', 'claude', '--model', 'chosen-model');
    await run('settings', 'set', '--default-provider', 'claude', '--task-merge-mode', 'pull-request', '--review-slot', 'release');
    await run('projects', 'update', 'project_a', '--use-worktree', 'true', '--main-branch', 'develop');
    await run('projects', 'update', 'project_b', '--use-worktree', 'false');
    await run('projects', 'update', 'project_c', '--auto-start-work-items', 'true', '--auto-start-label', 'ai-ready', '--linked-users-only', 'true');
    await run('projects', 'update', 'project_c', '--auto-start-work-items', 'false', '--auto-start-label', 'none', '--linked-users-only', 'false');
    await run('projects', 'update', 'project_c', '--review-slot', 'keep');
    await run('projects', 'update', 'project_c', '--review-slot', 'inherit');
    expect(calls[0]).toMatchObject({ path: '/api/skills', body: { name: 'Review', content: '# Review skill\nRead the supporting resources.' } });
    expect(calls[1]).toMatchObject({ path: '/api/skills/import', body: { directory: '/srv/skills/review' } });
    expect(calls[2]).toMatchObject({ path: '/api/tasks', body: { skillIds: ['skill_b'] } });
    expect(calls[3]).toMatchObject({ path: '/api/tasks/task_a', body: { provider: 'claude', model: 'chosen-model' } });
    expect(calls[4]).toEqual({ path: '/api/settings', body: { defaultProvider: 'claude', taskMergeMode: 'pull-request', reviewSlot: 'release' } });
    expect(calls[5]).toEqual({ path: '/api/projects/project_a', body: { useWorktree: true, mainBranch: 'develop' } });
    expect(calls[6]).toEqual({ path: '/api/projects/project_b', body: { useWorktree: false } });
    expect(calls[7]).toEqual({ path: '/api/projects/project_c', body: { autoStartWorkItems: true, autoStartLabel: 'ai-ready', linkedUsersOnly: true } });
    expect(calls[8]).toEqual({ path: '/api/projects/project_c', body: { autoStartWorkItems: false, autoStartLabel: null, linkedUsersOnly: false } });
    expect(calls[9]).toEqual({ path: '/api/projects/project_c', body: { reviewSlot: 'keep' } });
    expect(calls[10]).toEqual({ path: '/api/projects/project_c', body: { reviewSlot: null } });
  });
  it('turns repository claims on and off, checks and takes over the claim of a project, and connects with a takeover', async () => {
    const calls: Array<{ path: string; method: string; body: any }> = [];
    const server = createServer((request, response) => {
      let body = ''; request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => { calls.push({ path: request.url ?? '', method: request.method ?? '', body: JSON.parse(body) }); response.setHeader('content-type', 'application/json'); response.end('{}'); });
    });
    servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test server');
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const run = async (...args: string[]) => createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', '--url', `http://127.0.0.1:${address.port}`, ...args]);
    await run('projects', 'claim', 'project_a');
    await run('projects', 'claim', 'project_a', '--take-over');
    await run('projects', 'connect', 'project_a', '--take-over');
    await run('settings', 'set', '--controller-claims', 'on');
    await run('settings', 'set', '--controller-claims', 'off');
    await expect(run('settings', 'set', '--controller-claims', 'yes')).rejects.toThrow();
    await expect(run('projects', 'connect', 'project_a', '--repository', 'acme/app', '--owner', 'acme', '--number', '1', '--take-over')).rejects.toThrow('--take-over needs Git discovery');
    expect(calls).toEqual([
      { path: '/api/projects/project_a/claim', method: 'POST', body: {} },
      { path: '/api/projects/project_a/claim', method: 'POST', body: { takeOver: true } },
      { path: '/api/projects/project_a/connect', method: 'POST', body: { createProject: false, takeOver: true } },
      { path: '/api/settings', method: 'PATCH', body: { controllerClaims: true } },
      { path: '/api/settings', method: 'PATCH', body: { controllerClaims: false } },
    ]);
  });

  it('adds and removes providers over the current added list', async () => {
    const calls: Array<{ path: string; method: string; body: unknown }> = [];
    const server = createServer((request, response) => {
      let body = ''; request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => { calls.push({ path: request.url ?? '', method: request.method ?? '', body: body ? JSON.parse(body) : null }); response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(request.method === 'GET' ? { addedProviders: ['codex', 'claude'], customProviders: [{ id: 'aider' }] } : {})); });
    });
    servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test server');
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const run = async (...args: string[]) => createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', '--url', `http://127.0.0.1:${address.port}`, ...args]);
    await run('settings', 'set', '--add-provider', 'copilot, agy');
    await run('settings', 'set', '--remove-provider', 'claude', '--add-provider', 'claude,opencode');
    await run('settings', 'set', '--add-provider', 'aider');
    await expect(run('settings', 'set', '--add-provider', 'nobody')).rejects.toThrow('Unknown provider nobody');
    expect(calls.filter((call) => call.method === 'PATCH')).toEqual([
      { path: '/api/settings', method: 'PATCH', body: { addedProviders: ['codex', 'claude', 'copilot', 'agy'] } },
      { path: '/api/settings', method: 'PATCH', body: { addedProviders: ['codex', 'opencode'] } },
      { path: '/api/settings', method: 'PATCH', body: { addedProviders: ['codex', 'claude', 'aider'] } },
    ]);
  });

  it('sets the replay retention and asks the service to vacuum its database', async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    const server = createServer((request, response) => {
      let body = ''; request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => { calls.push({ method: request.method ?? '', path: request.url ?? '', body: JSON.parse(body) }); response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ mode: 'incremental' })); });
    });
    servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test server');
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const run = async (...args: string[]) => createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', '--url', `http://127.0.0.1:${address.port}`, ...args]);
    await run('settings', 'set', '--replay-retention-days', '7');
    await run('maintenance', 'vacuum');
    expect(calls).toEqual([
      { method: 'PATCH', path: '/api/settings', body: { replayRetentionDays: 7 } },
      { method: 'POST', path: '/api/system/vacuum', body: {} },
    ]);
  });
  it('sets the worker defaults, the image allow-list and a project\'s worker overrides', async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const server = createServer((request, response) => {
      let body = ''; request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => { calls.push({ path: request.url ?? '', body: JSON.parse(body) }); response.setHeader('content-type', 'application/json'); response.end('{}'); });
    });
    servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test server');
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const run = async (...args: string[]) => createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', '--url', `http://127.0.0.1:${address.port}`, ...args]);
    await run('settings', 'set', '--worker-cpu-limit', '4', '--worker-memory-request', '1Gi', '--worker-timeout-minutes', '120', '--worker-images', 'ghcr.io/acme/*, ghcr.io/other/py:1');
    await run('settings', 'set', '--worker-images', 'none');
    await run('projects', 'update', 'project_a', '--worker-image', 'ghcr.io/acme/python:3.13', '--worker-pids-limit', '2048', '--worker-memory-limit', 'inherit', '--name', 'Python');
    await run('projects', 'update', 'project_a', '--worker-defaults');
    expect(calls).toEqual([
      { path: '/api/settings', body: { worker: { cpuLimit: '4', memoryRequest: '1Gi', timeoutMinutes: 120 }, workerImages: ['ghcr.io/acme/*', 'ghcr.io/other/py:1'] } },
      { path: '/api/settings', body: { workerImages: [] } },
      { path: '/api/projects/project_a', body: { name: 'Python', worker: { image: 'ghcr.io/acme/python:3.13', memoryLimit: null, pidsLimit: 2048 } } },
      { path: '/api/projects/project_a', body: { worker: null } },
    ]);
  });
  it('reads and exports the audit log with filters, names itself as the CLI and sets the audit retention', async () => {
    const calls: Array<{ method: string; path: string; client: unknown }> = [];
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        calls.push({ method: request.method ?? '', path: request.url ?? '', client: request.headers['x-aiws-client'] });
        if (request.url?.includes('format=csv')) { response.setHeader('content-type', 'text/csv'); response.end('at,category\r\n'); return; }
        response.setHeader('content-type', 'application/json'); response.end('{"items":[]}');
      });
    });
    servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test server');
    const output: string[] = []; vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { output.push(String(chunk)); return true; });
    const run = async (...args: string[]) => createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', '--url', `http://127.0.0.1:${address.port}`, ...args]);
    await run('audit', 'list', '--category', 'task,merge', '--project', 'general', '--since', '2026-12-01', '--search', 'login page', '--limit', '20');
    await run('audit', 'export', '--format', 'csv', '--source', 'cli');
    await run('settings', 'set', '--audit-retention-days', '90');
    expect(calls).toEqual([
      { method: 'GET', path: '/api/audit?category=task%2Cmerge&projectId=project_general&since=2026-12-01&q=login+page&limit=20', client: 'cli' },
      { method: 'GET', path: '/api/audit/export?source=cli&format=csv', client: 'cli' },
      { method: 'PATCH', path: '/api/settings', client: 'cli' },
    ]);
    expect(output.join('')).toContain('at,category\r\n');
    await expect(run('audit', 'export', '--format', 'xml')).rejects.toThrow();
  });
  it('offers the registered execution backends as execution modes', async () => {
    const calls: unknown[] = [];
    const server = createServer((request, response) => {
      let body = ''; request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => { calls.push(JSON.parse(body)); response.setHeader('content-type', 'application/json'); response.end('{}'); });
    });
    servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test server');
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    let errors = ''; vi.spyOn(process.stderr, 'write').mockImplementation((value) => { errors += String(value); return true; });
    const run = async (...args: string[]) => createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', '--url', `http://127.0.0.1:${address.port}`, ...args]);
    executionBackends.register(Object.assign(new NativeBackend(), { id: 'cli-test' }));
    try {
      await run('settings', 'set', '--execution-mode', 'docker');
      await run('settings', 'set', '--execution-mode', 'cli-test');
      await expect(run('settings', 'set', '--execution-mode', 'bogus')).rejects.toThrow();
      expect(errors).toContain('Allowed choices are native, docker, kubernetes, cli-test.');
    } finally { executionBackends.unregister('cli-test'); }
    expect(calls).toEqual([{ executionMode: 'docker' }, { executionMode: 'cli-test' }]);
  });
  it('keeps intake draft, search, explicit task save and delete as separate CLI operations', async () => {
    const calls: Array<{ method: string; path: string; body: any }> = [];
    const server = createServer((request, response) => {
      let text = ''; request.on('data', (chunk) => { text += chunk; }); request.on('end', () => {
        calls.push({ method: request.method ?? 'GET', path: request.url ?? '', body: text ? JSON.parse(text) : undefined });
        response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ ok: true }));
      });
    });
    servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test server');
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const run = async (...args: string[]) => createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', '--url', `http://127.0.0.1:${address.port}`, ...args]);
    await run('projects', 'draft', 'project_a', 'Prepare a task, do not save it.');
    await run('tasks', 'search', '#123', '--project', 'project_a', '--exclude', 'task_a');
    await run('tasks', 'create', 'project_a', 'Edited title', '--blocked-by', 'task_dependency,#123', '--priority', '3');
    await run('tasks', 'delete', 'task_a');
    expect(calls[0]).toEqual({ method: 'POST', path: '/api/projects/project_a/draft', body: { message: 'Prepare a task, do not save it.' } });
    expect(calls[1]?.method).toBe('GET');
    const search = new URL(calls[1]!.path, 'http://localhost'); expect(search.pathname).toBe('/api/tasks/search'); expect(search.searchParams.get('q')).toBe('#123'); expect(search.searchParams.get('excludeTaskId')).toBe('task_a');
    expect(calls[2]).toMatchObject({ method: 'POST', path: '/api/tasks', body: { title: 'Edited title', dependencyRefs: ['task_dependency', '#123'], priority: 3 } });
    expect(calls[3]).toEqual({ method: 'DELETE', path: '/api/tasks/task_a', body: undefined });
  });
  it('lists and reads provider history without execution and uses an explicit resume endpoint', async () => {
    const calls: Array<{ method: string; path: string; body: any }> = [];
    const server = createServer((request, response) => {
      let text = ''; request.on('data', (chunk) => { text += chunk; }); request.on('end', () => { calls.push({ method: request.method ?? 'GET', path: request.url ?? '', body: text ? JSON.parse(text) : undefined }); response.setHeader('content-type', 'application/json'); response.end('{}'); });
    }); servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test server'); vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const run = async (...args: string[]) => createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', '--url', `http://127.0.0.1:${address.port}`, ...args]);
    await run('projects', 'sessions', 'project_a', '--provider', 'codex', '--refresh');
    await run('projects', 'session', 'project_a', 'opaque_session', '--cursor', '10');
    await run('projects', 'resume', 'project_a', 'opaque_session', '--terminal', 'stream', '--message', 'Continue with this instruction.');
    expect(calls[0]?.method).toBe('GET'); expect(calls[0]?.path).toContain('/api/projects/project_a/sessions?'); expect(new URL(calls[0]!.path, 'http://localhost').searchParams.get('provider')).toBe('codex');
    expect(calls[1]?.method).toBe('GET'); expect(calls[1]?.path).toContain('/sessions/opaque_session?');
    expect(calls[2]).toEqual({ method: 'POST', path: '/api/projects/project_a/sessions/opaque_session/resume', body: { terminalMode: 'stream', message: 'Continue with this instruction.' } });
  });
  it('sets, changes and removes a task\'s custom command with tasks create and tasks update, as the CLI reference documents', async () => {
    const calls: Array<{ method: string; path: string; body: any }> = [];
    const server = createServer((request, response) => {
      let text = ''; request.on('data', (chunk) => { text += chunk; }); request.on('end', () => { calls.push({ method: request.method ?? 'GET', path: request.url ?? '', body: text ? JSON.parse(text) : undefined }); response.setHeader('content-type', 'application/json'); response.end('{}'); });
    }); servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test server'); vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const run = async (...args: string[]) => createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', '--url', `http://127.0.0.1:${address.port}`, ...args]);
    await run('tasks', 'create', 'project_a', 'Scripted', '--provider', 'command', '--executable', 'sh', '--args', '["-c","echo a"]');
    await run('tasks', 'update', 'task_a', '--provider', 'command', '--executable', 'sh', '--args', '["-c","echo b"]');
    await run('tasks', 'update', 'task_a', '--executable', 'node');
    await run('tasks', 'update', 'task_a', '--executable', 'none', '--inherit-provider');
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/api/tasks', body: { provider: 'command', command: { executable: 'sh', args: ['-c', 'echo a'] } } });
    // PATCH /api/tasks/:id takes the same `command` field as POST /api/tasks; the options themselves are not sent.
    expect(calls[1]).toMatchObject({ method: 'PATCH', path: '/api/tasks/task_a', body: { provider: 'command', command: { executable: 'sh', args: ['-c', 'echo b'] } } });
    expect(calls[2]!.body).toMatchObject({ command: { executable: 'node', args: [] } });
    expect(calls[3]!.body).toMatchObject({ command: null, provider: null });
    for (const call of calls) { expect(call.body).not.toHaveProperty('executable'); expect(call.body).not.toHaveProperty('args'); }
    await expect(run('tasks', 'update', 'task_a', '--args', '["x"]')).rejects.toThrow('--args needs --executable');
    await expect(run('tasks', 'update', 'task_a', '--executable', 'sh', '--args', '{"x":1}')).rejects.toThrow('--args must be a JSON string array');
    await expect(run('tasks', 'update', 'task_a', '--executable', 'sh', '--args', '[x')).rejects.toThrow('--args must be a JSON string array');
    expect(calls).toHaveLength(4);

    // Every option the reference lists as common to both commands is an option of both.
    const reference = readFileSync(fileURLToPath(new URL('../../../wiki/CLI-Reference.md', import.meta.url)), 'utf8');
    const table = reference.slice(reference.indexOf('Common `tasks create` / `tasks update` options:')).split(/\r?\n\r?\n/)[1]!;
    const documented = [...new Set(table.match(/--[a-z][a-z-]*/g))];
    const tasks = createProgram().commands.find((command) => command.name() === 'control')!.commands.find((command) => command.name() === 'tasks')!;
    const optionsOf = (name: string) => tasks.commands.find((command) => command.name() === name)!.options.map((option) => option.long);
    expect(documented).toContain('--executable');
    expect(documented.filter((option) => !optionsOf('create').includes(option))).toEqual([]);
    expect(documented.filter((option) => !optionsOf('update').includes(option))).toEqual([]);
  });
  it('creates scheduled tasks and recurring schedules for projects and the general workspace', async () => {
    const calls: Array<{ method: string; path: string; body: any }> = [];
    const server = createServer((request, response) => {
      let text = ''; request.on('data', (chunk) => { text += chunk; }); request.on('end', () => { calls.push({ method: request.method ?? 'GET', path: request.url ?? '', body: text ? JSON.parse(text) : undefined }); response.setHeader('content-type', 'application/json'); response.end('{}'); });
    }); servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test server'); vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const run = async (...args: string[]) => createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', '--url', `http://127.0.0.1:${address.port}`, ...args]);
    await run('tasks', 'create', 'project_a', 'Later', '--status', 'ready', '--scheduled-at', '2026-10-20T09:00');
    await run('tasks', 'update', 'task_a', '--scheduled-at', 'none');
    await run('schedules', 'create', 'general', 'Weekday digest', '--daily', '09:00,17:30', '--weekdays', 'mon-fri', '--timezone', 'Europe/Istanbul', '--catch-up', 'skip', '--max-runs', '10');
    await run('schedules', 'create', 'project_a', 'Every half hour', '--every', '30m', '--overlap', 'allow');
    await run('schedules', 'update', 'schedule_a', '--monthly', '1,last', '--at', '08:00', '--provider', 'inherit', '--end-at', 'none');
    await run('schedules', 'disable', 'schedule_a');
    await run('schedules', 'run', 'schedule_a');
    await run('schedules', 'list', '--project', 'general');
    await run('schedules', 'preview', '--cron', '0 9 * * 1', '--count', '3');
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/api/tasks', body: { projectId: 'project_a', status: 'ready', scheduledAt: '2026-10-20T09:00' } });
    expect(calls[1]).toMatchObject({ method: 'PATCH', path: '/api/tasks/task_a', body: { scheduledAt: null } });
    expect(calls[2]).toEqual({ method: 'POST', path: '/api/schedules', body: { projectId: 'project_general', recurrence: { kind: 'daily', times: ['09:00', '17:30'], weekdays: [1, 2, 3, 4, 5] }, timezone: 'Europe/Istanbul', maxRuns: 10, catchUp: 'skip', task: { title: 'Weekday digest' } } });
    expect(calls[3]?.body).toMatchObject({ projectId: 'project_a', recurrence: { kind: 'interval', every: 30, unit: 'minutes' }, overlap: 'allow' });
    expect(calls[4]).toEqual({ method: 'PATCH', path: '/api/schedules/schedule_a', body: { recurrence: { kind: 'monthly', days: [1, -1], times: ['08:00'] }, endAt: null, task: { provider: null } } });
    expect(calls[5]).toEqual({ method: 'PATCH', path: '/api/schedules/schedule_a', body: { enabled: false } });
    expect(calls[6]).toMatchObject({ method: 'POST', path: '/api/schedules/schedule_a/run' });
    expect(calls[7]).toMatchObject({ method: 'GET', path: '/api/schedules?projectId=project_general' });
    expect(calls[8]).toEqual({ method: 'POST', path: '/api/schedules/preview?count=3', body: { recurrence: { kind: 'cron', expression: '0 9 * * 1' } } });
    await expect(run('schedules', 'create', 'project_a', 'No timetable')).rejects.toThrow(/Choose when it runs/);
    await expect(run('schedules', 'create', 'project_a', 'Two', '--every', '1h', '--cron', '0 * * * *')).rejects.toThrow(/Choose one of/);
    await expect(run('schedules', 'create', 'project_a', 'Bad', '--every', 'often')).rejects.toThrow(/--every/);
  });
  it('manages users, teams, roles, group mappings and project ownership of a multi-user service', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aiws-teams-cli-')); directories.push(directory);
    const token = 'control-token-of-the-teams-cli-test';
    vi.stubEnv('AIWS_CONTROL_TOKEN', token);
    const running = await startControlServer({ port: 0, dataDir: join(directory, 'data'), token, signIn: { publicUrl: 'https://aiws.example.com', oidc: { issuer: 'https://idp.example.com', clientId: 'aiws' }, allowed: ['*'] } });
    try {
      const ada = await running.auth.store!.signedIn({ identity: { method: 'oidc', issuer: 'https://idp.example.com', subject: 'ada', login: 'ada' }, name: 'Ada', email: 'ada@example.com', emailVerified: true, groups: ['leads'] }, false);
      const project = running.service.createProject({ name: 'Owned', repositoryPath: directory });
      let printed = ''; vi.spyOn(process.stdout, 'write').mockImplementation((value) => { printed = String(value); return true; });
      const run = async (...args: string[]) => { await createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', '--url', running.url, ...args]); return JSON.parse(printed); };
      expect((await run('teams', 'list')).map((team: any) => team.name)).toEqual(['Default']);
      const team = await run('teams', 'create', 'Platform', '--description', 'Runs the platform', '--everyone', 'viewer', '--max-concurrent', '4');
      expect(team).toMatchObject({ name: 'Platform', description: 'Runs the platform', everyone: 'viewer', maxConcurrent: 4 });
      expect((await run('teams', 'update', 'Platform', '--max-concurrent', '2')).maxConcurrent).toBe(2);
      await expect(run('teams', 'update', 'Platform', '--max-concurrent', '0')).rejects.toThrow(/between 1 and 50/);
      expect((await run('teams', 'update', 'Platform', '--max-concurrent', 'none')).maxConcurrent).toBeUndefined();
      expect((await run('teams', 'add-member', 'Platform', 'ada@example.com', '--role', 'member')).members).toEqual([{ userId: ada.id, role: 'member', sources: [{ kind: 'everyone', role: 'viewer' }, { kind: 'manual', role: 'member' }] }]);
      expect((await run('teams', 'map-group', 'Platform', 'oidc', 'leads', '--role', 'admin')).groups).toEqual([{ method: 'oidc', group: 'leads', role: 'admin' }]);
      expect((await run('users', 'list'))[0].teams.find((membership: any) => membership.teamId === team.id).role).toBe('admin');
      expect((await run('teams', 'unmap-group', 'Platform', 'oidc', 'leads')).groups).toEqual([]);
      await expect(run('teams', 'unmap-group', 'Platform', 'oidc', 'leads')).rejects.toThrow(/not mapped/);
      expect((await run('teams', 'remove-member', 'Platform', 'ada')).members[0].sources).toEqual([{ kind: 'everyone', role: 'viewer' }]);
      expect((await run('teams', 'update', 'Platform', '--name', 'Platform team', '--everyone', 'none')).members).toEqual([]);
      expect((await run('teams', 'assign-project', 'Platform team', project.id)).projectIds).toEqual([project.id]);
      await expect(run('teams', 'delete', 'Platform team')).rejects.toThrow(/owns 1 project/);
      expect((await run('users', 'admin', 'ada', 'true')).admin).toBe(true);
      // Code host accounts are linked by the login the host looks up, and kept by its stable id.
      running.service.codeHosts.register('test.forge', { id: 'forge', name: 'Forge', users: { lookup: async (login) => login === 'octo' ? { id: '42', login: 'octo' } : null } });
      expect((await run('users', 'link', 'ada', 'forge', 'octo')).identities[1]).toEqual({ method: 'forge', login: 'octo', groups: [], linkedBy: 'control-token' });
      expect(running.auth.store!.userOf({ method: 'forge', subject: '42' })?.id).toBe(ada.id);
      await expect(run('users', 'link', 'ada', 'forge', 'nobody')).rejects.toThrow(/no account nobody/);
      expect((await run('users', 'unlink', 'ada', 'forge')).identities.map((identity: any) => identity.method)).toEqual(['oidc']);
      await expect(run('users', 'admin', 'ada', 'false')).rejects.toThrow(/last administrator/);
      await expect(run('users', 'admin', 'ada', 'maybe')).rejects.toThrow(/true or false/);
      await run('teams', 'assign-project', 'default', project.id); await run('teams', 'delete', 'Platform team');
      expect((await run('teams', 'show', 'default')).projectIds).toEqual([project.id]);
    } finally { await running.close(); vi.unstubAllEnvs(); }
  });

  it('stores a team\'s provider credentials from the environment, never from the command line, and shows only hints', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aiws-credentials-cli-')); directories.push(directory);
    const token = 'control-token-of-the-credentials-cli-test', value = 'sk-ant-cli-team-key-0123456789abcdef';
    vi.stubEnv('AIWS_CONTROL_TOKEN', token); vi.stubEnv('TEAM_ANTHROPIC_KEY', value);
    const running = await startControlServer({ port: 0, dataDir: join(directory, 'data'), token, signIn: { publicUrl: 'https://aiws.example.com', oidc: { issuer: 'https://idp.example.com', clientId: 'aiws' }, allowed: ['*'] } });
    try {
      let printed = ''; vi.spyOn(process.stdout, 'write').mockImplementation((text) => { printed = String(text); return true; });
      const run = async (...args: string[]) => { await createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', '--url', running.url, ...args]); return JSON.parse(printed); };
      const set = await run('teams', 'set-credential', 'default', 'ANTHROPIC_API_KEY', '--from-env', 'TEAM_ANTHROPIC_KEY');
      expect(set.providers.find((item: any) => item.id === 'claude')).toMatchObject({ source: 'team', variables: [{ name: 'ANTHROPIC_API_KEY', set: true, hint: '…cdef' }] });
      expect(printed).not.toContain(value);
      expect((await run('teams', 'credentials', 'Default')).installationCredentials).toBe(true);
      expect((await run('teams', 'installation-credentials', 'default', 'deny')).installationCredentials).toBe(false);
      await expect(run('teams', 'installation-credentials', 'default', 'maybe')).rejects.toThrow(/allow or deny/);
      await expect(run('teams', 'set-credential', 'default', 'OPENAI_API_KEY', '--from-env', 'UNSET_VARIABLE_OF_THE_TEST')).rejects.toThrow(/is not set/);
      expect((await run('teams', 'usage', 'default', '--days', '7'))).toMatchObject({ teamId: 'default', days: 7, total: { runs: 0 } });
      expect((await run('teams', 'remove-credential', 'default', 'ANTHROPIC_API_KEY')).providers.find((item: any) => item.id === 'claude').source).toBe('none');
    } finally { await running.close(); vi.unstubAllEnvs(); }
  });

  it('connects with a personal API token, shows who it is, and manages tokens', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aiws-tokens-cli-')); directories.push(directory);
    const token = 'control-token-of-the-tokens-cli-test';
    const running = await startControlServer({ port: 0, dataDir: join(directory, 'data'), token, signIn: { publicUrl: 'https://aiws.example.com', oidc: { issuer: 'https://idp.example.com', clientId: 'aiws' }, allowed: ['*'] } });
    try {
      const ada = await running.auth.store!.signedIn({ identity: { method: 'oidc', issuer: 'https://idp.example.com', subject: 'ada', login: 'ada' }, name: 'Ada', email: 'ada@example.com', emailVerified: true, groups: [] }, false);
      const project = running.service.createProject({ name: 'Tokens', repositoryPath: directory });
      // Ada creates her personal token in the browser, as the account menu does.
      const { id: cookie, session } = await running.auth.store!.createSession(ada.id, 'oidc', 60_000, 60_000);
      const created = await (await fetch(`${running.url}/api/tokens`, { method: 'POST', headers: { cookie: `${running.auth.sessionCookie}=${cookie}`, 'x-aiws-csrf': session.csrf, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'laptop', scopes: ['write'] }) })).json() as { token: string; view: { id: string } };
      let printed = ''; vi.spyOn(process.stdout, 'write').mockImplementation((value) => { printed = String(value); return true; });
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const run = async (...args: string[]) => { await createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', '--url', running.url, ...args]); return JSON.parse(printed); };
      vi.stubEnv('AIWS_CONTROL_TOKEN', created.token);
      expect(await run('whoami')).toMatchObject({ mode: 'sign-in', user: { name: 'Ada', method: 'api-token' }, token: { id: created.view.id, kind: 'personal', scopes: ['read', 'write'] } });
      // Ada is a member of the default team, so the token reaches its projects with her role.
      expect((await run('state')).projects.map((item: any) => item.id)).toEqual([project.id]);
      expect((await run('tokens', 'list')).map((item: any) => item.id)).toEqual([created.view.id]);
      await expect(run('tokens', 'create', 'another')).rejects.toThrow(/cannot create tokens/);
      // The control token creates service tokens for automation.
      vi.stubEnv('AIWS_CONTROL_TOKEN', token);
      await expect(run('tokens', 'create', 'ci', '--service')).rejects.toThrow(/--team/);
      const ci = await run('tokens', 'create', 'ci', '--service', '--team', 'default', '--role', 'viewer', '--scopes', 'read', '--expires-in', '30');
      expect(ci.token).toMatch(/^aiws_svc_/); expect(ci.view).toMatchObject({ kind: 'service', teamId: 'default', role: 'viewer', scopes: ['read'] });
      expect(Date.parse(ci.view.expiresAt) - Date.now()).toBeGreaterThan(29 * 24 * 60 * 60 * 1000);
      vi.stubEnv('AIWS_CONTROL_TOKEN', ci.token);
      expect((await run('whoami')).token).toMatchObject({ kind: 'service', role: 'viewer' });
      // Revoked with its own id, the personal token stops working at once.
      vi.stubEnv('AIWS_CONTROL_TOKEN', created.token);
      expect(await run('tokens', 'revoke', created.view.id)).toEqual({ ok: true });
      await expect(run('state')).rejects.toThrow(/API token is not valid/);
    } finally { await running.close(); vi.unstubAllEnvs(); }
  });
});

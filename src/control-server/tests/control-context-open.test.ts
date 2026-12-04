import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveProjectPath, runsWhenOpened } from '../project-files.js';
import { ControlService } from '../service.js';

const launched = vi.hoisted(() => [] as string[]); const commands = vi.hoisted(() => [] as string[][]);
// The default-program launcher is replaced, so these tests open nothing on the computer running them.
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  spawn: (_executable: string, args: string[]) => {
    launched.push(args.at(-1)!.replace(/^"|"$/g, '')); commands.push(args);
    const child = Object.assign(new EventEmitter(), { unref() {} });
    setImmediate(() => { child.emit('spawn'); child.emit('exit', 0); });
    return child;
  },
}));

const roots: string[] = []; const services: ControlService[] = [];
function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aiws-context-open-'))); roots.push(root);
  const repo = join(root, 'repo'), outside = join(root, 'outside.md'), secret = join(root, 'secret.md');
  mkdirSync(join(repo, 'src'), { recursive: true }); writeFileSync(join(repo, 'src', 'a.ts'), ''); writeFileSync(join(repo, 'run.bat'), ''); writeFileSync(outside, ''); writeFileSync(secret, '');
  const service = new ControlService({ dataDir: join(root, 'data') }); services.push(service);
  const project = service.createProject({ name: 'Test', repositoryPath: repo });
  const task = service.createTask({ projectId: project.id, title: 'Task' });
  const removed = join(root, 'removed-worktree');
  service.store.state.runs.push({ id: 'run_open', taskId: task.id, provider: 'claude', status: 'completed', workspacePath: removed, pendingCommands: [] } as never);
  vi.spyOn(service, 'runContext').mockResolvedValue({ agents: [], agentId: '', warnings: [], snapshot: { blocks: [{ id: 'memory:outside.md', kind: 'memory', label: 'outside.md', path: outside, tokens: 1, count: 1 }] } } as never);
  return { service, repo, removed, outside, secret };
}
afterEach(async () => {
  launched.length = 0; commands.length = 0; vi.restoreAllMocks(); await Promise.all(services.splice(0).map(service => service.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('opening a file from the context window', () => {
  it('finds a file of a removed worktree in the repository', async () => {
    const { service, repo, removed } = setup();
    await service.openRunContextFile('run_open', { path: join(removed, 'src', 'a.ts') });
    expect(launched).toEqual([join(repo, 'src', 'a.ts')]);
  });
  it('opens a file outside the project that the context window records', async () => {
    const { service, outside } = setup();
    await service.openRunContextFile('run_open', { path: outside });
    expect(launched).toEqual([outside]);
  });
  it('refuses a file outside the project that the context window does not record', async () => {
    const { service, secret } = setup();
    await expect(service.openRunContextFile('run_open', { path: secret })).rejects.toThrow();
    expect(launched).toEqual([]);
  });
  it('reveals a file that would run instead of starting it', async () => {
    const { service, repo } = setup(), script = join(repo, 'run.bat');
    await service.openRunContextFile('run_open', { path: 'run.bat' });
    expect(commands).toHaveLength(1);
    // The file manager is asked to show the file: explorer /select, open -R, or the folder for xdg-open.
    expect(commands[0]!.some((argument) => argument === `/select,"${script}"` || argument === '-R') || commands[0]!.at(-1) === dirname(script)).toBe(true);
  });
  it('never contacts or opens a network path, even when the context window records it', async () => {
    const { service } = setup(), share = '\\\\attacker.example\\share\\notes.md';
    vi.spyOn(service, 'runContext').mockResolvedValue({ agents: [], agentId: '', warnings: [], snapshot: { blocks: [{ id: 'memory:notes.md', kind: 'memory', label: 'notes.md', path: share, tokens: 1, count: 1 }] } } as never);
    await expect(service.openRunContextFile('run_open', { path: share })).rejects.toThrow();
    expect(launched).toEqual([]);
  });
});

describe('files that would run', () => {
  it('counts programs, installers, shortcuts and host scripts, not documents or source files', async () => {
    for (const name of ['setup.EXE', 'run.bat', 'go.cmd', 'page.hta', 'link.lnk', 'site.url', 'job.vbs', 'app.jar', 'start.command', 'tool.desktop']) expect(await runsWhenOpened(name, 0o644, 'linux'), name).toBe(true);
    for (const name of ['notes.md', 'main.ts', 'data.json', 'script.py', 'index.js']) expect(await runsWhenOpened(name, 0o644, 'linux'), name).toBe(false);
  });
  it('counts an executable file without a type on macOS and Linux only', async () => {
    expect(await runsWhenOpened('/repo/build', 0o755, 'darwin')).toBe(true);
    expect(await runsWhenOpened('/repo/build', 0o644, 'darwin')).toBe(false);
    expect(await runsWhenOpened('C:\\repo\\build', 0o755, 'win32')).toBe(false);
  });
});

describe('project paths', () => {
  it('refuses a path outside the project without touching it', async () => {
    const { repo } = setup();
    // 403, not 404: whether the outside path exists is never looked up.
    await expect(resolveProjectPath(repo, join(dirname(repo), 'missing.txt'))).rejects.toMatchObject({ statusCode: 403 });
    await expect(resolveProjectPath(repo, 'src/a.ts')).resolves.toMatchObject({ path: 'src/a.ts' });
  });
});

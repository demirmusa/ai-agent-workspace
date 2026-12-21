import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, rmSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { startControlServer, type RunningControlServer } from '../server.js';
import { fakeAgentCli } from './helpers/fake-agent-cli.js';
import * as summaries from '../history-summary.js';
import type { ProcessEvidence } from '../live-sessions.js';
import type { ProjectTerminal, Run } from '../types.js';

const roots: string[] = [], servers: RunningControlServer[] = [];
const jsonl = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'aiws-live-')); roots.push(root);
  const workspace = join(root, 'workspace'), other = join(root, 'unregistered'), codexHome = join(root, 'codex'), claudeHome = join(root, 'claude');
  for (const path of [workspace, other, join(codexHome, 'sessions'), join(codexHome, 'thread-writer-locks'), join(claudeHome, 'sessions'), join(claudeHome, 'projects', 'encoded')]) mkdirSync(path, { recursive: true });
  const evidence: ProcessEvidence = { processes: [{ pid: 12345, name: 'codex.exe', command: 'codex --no-daemon' }], owners: {} };
  let scans = 0; const requested: string[][] = [];
  const server = await startControlServer({ port: 0, token: 'live-test', dataDir: join(root, 'data'), history: { codexHome, claudeHome }, liveSessions: { evidence: async (paths) => { scans++; requested.push([...paths].sort()); return evidence; } } }); servers.push(server);
  server.service.updateSettings({ autoSyncSeconds: 0 });
  const project = server.service.createProject({ name: 'Registered', repositoryPath: workspace });
  const request = (path: string, method = 'GET', data?: unknown, authorized = true) => fetch(`${server.url}/api/${path}`, { method, headers: { ...(authorized ? { authorization: 'Bearer live-test' } : {}), 'content-type': 'application/json' }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
  function codex(cwd = workspace, active = true, extra: unknown[] = [], id = randomUUID()) {
    const path = join(codexHome, 'sessions', `rollout-${id}.jsonl`), lock = join(codexHome, 'thread-writer-locks', `${id}.lock`);
    writeFileSync(path, jsonl([{ type: 'session_meta', timestamp: '2026-10-16T10:00:00Z', payload: { id, cwd } }, { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'My public request' }] } }, { type: 'event_msg', timestamp: '2026-10-16T11:00:00Z', payload: { type: 'task_started' } }, ...extra]));
    writeFileSync(lock, ''); if (active) evidence.owners[lock] = [12345];
    appendFileSync(join(codexHome, 'session_index.jsonl'), jsonl([{ id, thread_name: 'Native console name', updated_at: '2026-10-16T10:00:00Z' }]));
    return { path, lock, id };
  }
  return { root, workspace, other, codexHome, claudeHome, evidence, server, project, request, codex, scans: () => scans, requested };
}
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => server.close())); vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
const waitFor = async (predicate: () => boolean, timeout = 15_000): Promise<void> => {
  for (const deadline = Date.now() + timeout; !predicate(); await new Promise((resolve) => setTimeout(resolve, 25))) if (Date.now() > deadline) throw new Error('Timed out waiting for the run.');
};
/** A codex CLI on PATH that reports the given thread, then works until the release file appears. */
function codexShim(root: string, sessionId: string, release: string): void {
  const bin = join(root, 'bin'), child = join(bin, 'codex-shim.cjs'); mkdirSync(bin);
  writeFileSync(child, `const fs=require('node:fs');process.stdin.resume();process.stdin.on('end',()=>{console.log(JSON.stringify({type:'thread.started',thread_id:${JSON.stringify(sessionId)}}));const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){clearInterval(timer);console.log(JSON.stringify({type:'turn.completed'}));process.exit(0)}},20)});`);
  const launcher = join(bin, process.platform === 'win32' ? 'codex.ps1' : 'codex');
  writeFileSync(launcher, process.platform === 'win32' ? `& '${process.execPath.replace(/'/g, "''")}' '${child.replace(/'/g, "''")}' @args\nexit $LASTEXITCODE\n` : `#!/usr/bin/env node\nimport(${JSON.stringify(child)});\n`);
  if (process.platform !== 'win32') chmodSync(launcher, 0o755);
  const key = Object.keys(process.env).find((name) => name.toLowerCase() === 'path') ?? 'PATH';
  vi.stubEnv(key, `${bin}${delimiter}${process.env[key] ?? ''}`);
}
const ownTerminal = (projectId: string, sessionId: string, pid: number): ProjectTerminal => ({ id: `shell_${randomUUID()}`, projectId, taskId: '', provider: 'claude', terminalKind: 'agent', title: 'Claude Code', sessionId, pid, status: 'running', startedAt: new Date().toISOString(), finishedAt: null, exitCode: null, executionMode: 'native', terminalMode: 'pty', pendingCommands: [], continuation: 0 });

describe('external live provider sessions', () => {
  it('requires a live provider file owner, groups exact cwd, reuses canonical names and never creates state while watching', async () => {
    const { server, project, request, codex, other } = await setup(); const current = codex(); const external = codex(other); codex(undefined, false);
    await server.service.store.flush(); const before = server.service.store.persistedSnapshot(); const source = readFileSync(current.path, 'utf8');
    const page = await request('live-sessions').then((r) => r.json()); expect(page.items).toHaveLength(2);
    const registered = page.items.find((item: any) => item.sessionId === current.id), unknown = page.items.find((item: any) => item.sessionId === external.id);
    expect(registered).toMatchObject({ title: 'Native console name', projectId: project.id, projectName: 'Registered', active: true, activity: 'working', canResume: false, readOnly: true, processId: 12345 });
    expect(unknown.projectId).toBeNull(); expect(unknown.projectName).toBe('unregistered');
    const detail = await request(`live-sessions/${registered.id}`).then((r) => r.json()); expect(detail.session.title).toBe(registered.title); expect(JSON.stringify(detail.messages)).toContain('My public request');
    const graph = await request(`live-sessions/${registered.id}/agents`).then((r) => r.json()); expect(graph.agentTree.rootId).toBe(`codex:${current.id}`);
    expect((await request(`live-sessions/${unknown.id}`)).status).toBe(200); expect((await request('live-sessions', 'GET', undefined, false)).status).toBe(401);
    await server.service.store.flush(); expect(server.service.store.persistedSnapshot()).toBe(before); expect(readFileSync(current.path, 'utf8')).toBe(source);
    expect(server.service.snapshot().tasks).toHaveLength(0); expect(server.service.snapshot().runs).toHaveLength(0); expect(server.service.snapshot().projects).toHaveLength(1);
  });

  it('rechecks ownership when resuming from terminal history even within the live list cache lifetime', async () => {
    const { server, project, root, request, codex, evidence } = await setup();
    const source = codex();
    fakeAgentCli(root, ['codex']);
    await server.service.projectTerminals.agents(true);
    const path = `projects/${project.id}/terminals`;
    const historyId = (await request('live-sessions').then(r => r.json())).items[0].id;
    const resume = () => request(path, 'POST', { kind: 'agent', provider: 'codex', historyId });
    expect((await resume()).status).toBe(409);
    evidence.owners[source.lock] = [];
    const resumed = await resume();
    expect(resumed.status).toBe(201);
    const terminal = await resumed.json();
    expect(terminal).toMatchObject({ sessionId: source.id });

    // The pane is gone during PTY shutdown, but its CLI still holds the lock.
    const terminals = server.service.projectTerminals, handle = terminals.get(project.id, terminal.id).handle!;
    const stop = handle.stop.bind(handle), release = Promise.withResolvers<void>();
    evidence.owners[source.lock] = [12345];
    vi.spyOn(handle, 'stop').mockImplementationOnce(async () => {
      await release.promise;
      await stop();
      evidence.owners[source.lock] = [];
    });
    const closing = terminals.remove(project.id, terminal.id);
    const waiting = vi.spyOn(terminals, 'waitForSessionRelease');
    const reopening = resume();
    try { await waitFor(() => waiting.mock.calls.length > 0); } finally { release.resolve(); }
    await closing;
    expect((await reopening).status).toBe(201);
  });

  it('drops exited owners and rejects duplicate resume without treating recent files as running', async () => {
    const { server, request, project, codex, evidence } = await setup(); const source = codex();
    const first = await request('live-sessions').then((r) => r.json()); const id = first.items[0].id;
    expect((await request(`projects/${project.id}/sessions/${id}/resume`, 'POST', { message: 'Do not fork', terminalMode: 'stream' })).status).toBe(409);
    evidence.processes = []; server.service.liveSessions.invalidate();
    expect((await request('live-sessions').then((r) => r.json())).items).toEqual([]);
    expect((await request(`live-sessions/${id}`)).status).toBe(409); expect(server.service.snapshot().tasks).toHaveLength(0);
    expect(readFileSync(source.path, 'utf8')).toContain('My public request');
  });

  it('deduplicates managed original UUID/cwd and exposes provider names independently from task business titles', async () => {
    const { server, project, codex, request, workspace } = await setup(); const source = codex(undefined,true,[{type:'turn_context',payload:{model:'gpt-6.1-sol',effort:'medium'}}]);
    const task = server.service.createTask({ projectId: project.id, title: 'Business task title', description: '', status: 'backlog', provider: 'codex' });
    const run: Run = { id: 'run-managed', taskId: task.id, provider: 'codex', sessionId: source.id, status: 'running', startedAt: new Date().toISOString(), finishedAt: null, exitCode: null, executionMode: 'native', terminalMode: 'pty', pendingCommands: [], continuation: 0 };
    server.service.store.state.runs.push(run); { const stored = server.service.task(task.id); stored.currentRunId = run.id; server.service.store.scheduleSave({ tasks: [stored], runs: [run] }); }
    const page = await request('live-sessions').then((r) => r.json()); expect(page.items).toEqual([]); expect(page.managedTitles[run.id]).toBe('Native console name'); expect(server.service.task(task.id).title).toBe('Business task title');
    expect(server.service.run(run.id).executionInfo).toMatchObject({model:'gpt-6.1-sol',reasoningEffort:'medium',modelSource:'reported',cwd:workspace});
    await server.service.store.flush(); expect(server.service.store.readPersisted().runs[0]!.executionInfo.model).toBe('gpt-6.1-sol');
    expect(await server.service.liveSessions.activity({ ...project, repositoryPath: workspace }, 'codex', source.id)).toBe('working');
  });

  it('reads latest native renames immediately and ignores hidden/command setup when finding the first real user message', async () => {
    const { server, project, codexHome, claudeHome, workspace, codex } = await setup(); const source = codex();
    let list = await server.service.history.list(project); expect(list.items[0]!.title).toBe('Native console name'); expect(list.items[0]!.firstUserMessage).toBe('My public request');
    appendFileSync(join(codexHome, 'session_index.jsonl'), jsonl([{ id: source.id, thread_name: 'Renamed in native console' }]));
    list = await server.service.history.list(project); expect(list.items[0]!.title).toBe('Renamed in native console');
    const id = randomUUID(), path = join(claudeHome, 'projects', 'encoded', `${id}.jsonl`);
    writeFileSync(path, jsonl([{ type: 'user', sessionId: id, cwd: workspace, message: { content: '<command-name>/clear</command-name>' } }, { type: 'user', isMeta: true, sessionId: id, message: { content: 'PRIVATE_META' } }, { type: 'user', sessionId: id, message: { content: 'Actual Claude user prompt' } }, { type: 'custom-title', sessionId: id, customTitle: 'First native name' }, { type: 'custom-title', sessionId: id, customTitle: 'Current native name' }]));
    await new Promise((resolve) => setTimeout(resolve, 2050));
    const claude = (await server.service.history.list(project, { refresh: true })).items.find((entry) => entry.provider === 'claude')!; expect(claude.title).toBe('Current native name'); expect(claude.firstUserMessage).toBe('Actual Claude user prompt');
    appendFileSync(path, jsonl([{ type: 'custom-title', sessionId: id, customTitle: 'Latest Claude rename' }])); expect((await server.service.history.resolve(project, claude.id)).session.title).toBe('Latest Claude rename');
  });

  it('validates Claude PID identity and registry cwd instead of using stale or mismatched session hints', async () => {
    const { server, evidence, claudeHome, workspace, request } = await setup(); const id = randomUUID(), path = join(claudeHome, 'projects', 'encoded', `${id}.jsonl`); const startedAt = '2026-10-16T10:00:00Z';
    writeFileSync(path, jsonl([{ type: 'user', sessionId: id, cwd: workspace, message: { content: 'Claude request' } }]));
    const registry = join(claudeHome, 'sessions', '23456.json'); evidence.processes.push({ pid: 23456, name: 'claude.exe', command: 'claude', startedAt });
    writeFileSync(registry, JSON.stringify({ pid: 23456, sessionId: id, cwd: workspace, startedAt: Date.parse(startedAt), status: 'idle' }));
    expect((await request('live-sessions').then((r) => r.json())).items[0]).toMatchObject({ provider: 'claude', activity: 'idle' });
    // Only a session blocked on a dialog needs the user; one idle at its prompt does not.
    writeFileSync(registry, JSON.stringify({ pid: 23456, sessionId: id, cwd: workspace, startedAt: Date.parse(startedAt), status: 'waiting', waitingFor: 'dialog open' })); server.service.liveSessions.invalidate();
    expect((await request('live-sessions').then((r) => r.json())).items[0]).toMatchObject({ provider: 'claude', activity: 'waiting' });
    writeFileSync(registry, JSON.stringify({ pid: 23456, sessionId: id, cwd: workspace, startedAt: 0, status: 'working' })); server.service.liveSessions.invalidate(); expect((await request('live-sessions').then((r) => r.json())).items).toEqual([]);
  });

  it('single-flights bounded metadata discovery', async () => {
    const { server, request, codex, scans } = await setup(); codex(); codex(undefined, true, [], randomUUID());
    await Promise.all(Array.from({ length: 8 }, () => request('live-sessions'))); expect(scans()).toBe(1);
    expect(server.service.snapshot().events).toEqual([]);
  });

  it('keeps full live messages and reports each owned source from one shared summary batch', async () => {
    const { server, codex, workspace, scans } = await setup();
    const text = 'Long request ' + 'abc😀'.repeat(12000);
    for (const source of [codex(), codex()]) {
      writeFileSync(source.path, jsonl([{ type: 'session_meta', payload: { id: source.id, cwd: workspace } },
        { type: 'event_msg', payload: { type: 'user_message', message: text } },
        { type: 'event_msg', payload: { type: 'task_complete' } }]));
    }
    const batches = vi.spyOn(summaries, 'summarizeHistory');
    const page = await server.service.liveSessions.state();
    expect(page.items).toHaveLength(2);
    for (const item of page.items) {
      expect(item).toMatchObject({ firstUserMessage: text, title: 'Native console name', activity: 'idle' });
      expect(item).not.toHaveProperty('status');
    }
    expect(batches).toHaveBeenCalledTimes(1);
    expect(batches.mock.calls[0]![0]).toHaveLength(2);
    batches.mockRestore();
    page.items[0]!.title = 'Changed by caller';
    page.warnings.push('New warning');
    expect((await server.service.liveSessions.state()).items[0]!.title).toBe('Native console name');
    expect((await server.service.liveSessions.state()).warnings).toEqual([]);
    expect(scans()).toBe(1);
  });

  it('keeps the full live context after project activity checks and refreshes names without recreating managed sessions', async () => {
    const { server, project, other, request, codex } = await setup(); const a = codex(), b = codex(other);
    const otherProject = server.service.createProject({ name: 'Other registered', repositoryPath: other });
    const task = server.service.createTask({ projectId: otherProject.id, title: 'Managed business task', status: 'backlog', provider: 'codex' });
    const run: Run = { id: 'run-other-context', taskId: task.id, provider: 'codex', sessionId: b.id, status: 'running', startedAt: new Date().toISOString(), finishedAt: null, exitCode: null, executionMode: 'native', terminalMode: 'pty', pendingCommands: [], continuation: 0 };
    server.service.store.state.runs.push(run); { const stored = server.service.task(task.id); stored.currentRunId = run.id; server.service.store.scheduleSave({ tasks: [stored], runs: [run] }); }
    const initial = await request('live-sessions').then((r) => r.json()); expect(initial.items.map((entry: any) => entry.sessionId)).toEqual([a.id]); expect(initial.managedTitles[run.id]).toBe('Native console name');
    expect(await server.service.liveSessions.activity(project, 'codex', a.id)).toBe('working');
    const after = await request('live-sessions').then((r) => r.json()); expect(after).toEqual(initial);
    expect((await request(`live-sessions/${initial.items[0].id}`)).status).toBe(200);
    server.service.store.records.runs()[0]!.status = 'completed'; server.service.store.scheduleSave({ runs: [server.service.store.records.runs()[0]!] }); server.service.liveSessions.invalidate();
    const finished = await request('live-sessions').then((r) => r.json()); expect(finished.items).toHaveLength(2); expect(finished.items.find((entry: any) => entry.sessionId === b.id).projectId).toBe(otherProject.id);
  });

  it('takes the session of a run AIWS started as known and asks the system only about the locks nothing of AIWS explains', async () => {
    const { server, project, request, codex, requested } = await setup(); const own = codex();
    const task = server.service.createTask({ projectId: project.id, title: 'Managed business task', status: 'backlog', provider: 'codex' });
    const run: Run = { id: 'run-own-process', taskId: task.id, provider: 'codex', sessionId: own.id, pid: 4242, status: 'running', startedAt: new Date().toISOString(), finishedAt: null, exitCode: null, executionMode: 'native', terminalMode: 'pty', pendingCommands: [], continuation: 0 };
    server.service.store.state.runs.push(run); { const stored = server.service.task(task.id); stored.currentRunId = run.id; server.service.store.scheduleSave({ tasks: [stored], runs: [run] }); }
    // The run's own lock is the only one: nothing is left to scan, so the native discovery is not called at all.
    const alone = await request('live-sessions').then((r) => r.json());
    expect(requested).toEqual([]); expect(alone).toEqual({ items: [], managedTitles: { [run.id]: 'Native console name' }, warnings: [] });
    expect(await server.service.liveSessions.activity(project, 'codex', own.id)).toBe('working');
    const outside = codex(); server.service.liveSessions.invalidate();
    const page = await request('live-sessions').then((r) => r.json());
    expect(requested).toEqual([[outside.lock]]); expect(page.items.map((item: any) => item.sessionId)).toEqual([outside.id]);
    // Without the PID the same machine state goes through native evidence for both locks, with the same result.
    delete run.pid; server.service.store.scheduleSave({ runs: [run] }); const native = await request('live-sessions').then((r) => r.json());
    expect(requested.at(-1)).toEqual([own.lock, outside.lock].sort()); expect(native).toEqual(page);
    expect(await server.service.liveSessions.activity(project, 'codex', own.id)).toBe('working');
    // A Docker run's provider runs in its container, so its host PID explains nothing.
    run.pid = 4242; run.executionMode = 'docker'; server.service.store.scheduleSave({ runs: [run] }); await request('live-sessions'); expect(requested.at(-1)).toEqual([own.lock, outside.lock].sort());
  });

  it('lists the Claude Code session of an AIWS agent terminal from its registry, as native evidence does, and rescans when the terminal starts or exits', async () => {
    const { server, project, request, claudeHome, workspace, evidence, requested } = await setup(); const id = randomUUID(), startedAt = '2026-10-16T10:00:00Z';
    writeFileSync(join(claudeHome, 'projects', 'encoded', `${id}.jsonl`), jsonl([{ type: 'user', sessionId: id, cwd: workspace, message: { content: 'Terminal request' } }]));
    writeFileSync(join(claudeHome, 'sessions', '34567.json'), JSON.stringify({ pid: 34567, sessionId: id, cwd: workspace, startedAt: Date.parse(startedAt), status: 'idle' }));
    evidence.processes.push({ pid: 34567, name: 'claude.exe', command: 'claude', startedAt });
    const native = await request('live-sessions').then((r) => r.json());
    expect(requested).toEqual([[]]); expect(native.items).toMatchObject([{ provider: 'claude', sessionId: id, processId: 34567, activity: 'idle', projectId: project.id }]);
    // The terminal starting changes what the service knows: the next request scans again, without native discovery.
    const terminal = ownTerminal(project.id, id, 5151); server.service.store.state.terminals.push(terminal); server.service.store.scheduleSave({});
    expect(await request('live-sessions').then((r) => r.json())).toEqual(native); expect(requested).toHaveLength(1);
    expect(await server.service.liveSessions.activity(project, 'claude', id)).toBe('idle');
    // A second registry naming the session (a stale file of an earlier process) leaves the decision to the system again.
    writeFileSync(join(claudeHome, 'sessions', '45678.json'), JSON.stringify({ pid: 45678, sessionId: id, cwd: workspace, startedAt: 0, status: 'working' })); server.service.liveSessions.invalidate();
    expect(await request('live-sessions').then((r) => r.json())).toEqual(native); expect(requested).toEqual([[], []]);
    rmSync(join(claudeHome, 'sessions', '45678.json')); server.service.liveSessions.invalidate();
    expect(await request('live-sessions').then((r) => r.json())).toEqual(native); expect(requested).toHaveLength(2);
    // The terminal exits: the next request asks the system, whose answer no longer lists the process.
    terminal.status = 'completed'; delete terminal.pid; server.service.store.scheduleSave({ terminals: [terminal] }); evidence.processes.pop();
    expect((await request('live-sessions').then((r) => r.json())).items).toEqual([]); expect(requested).toHaveLength(3);
  });

  it('scans again at once when a run starts, reports its session or exits, and answers from the cache in between', async () => {
    const { root, server, project, request, codex, requested } = await setup(); const source = codex(), release = join(root, 'release');
    const first = await request('live-sessions').then((r) => r.json());
    expect(first.items.map((item: any) => item.sessionId)).toEqual([source.id]); expect(requested).toHaveLength(1);
    await request('live-sessions'); expect(requested).toHaveLength(1);
    // Continuing the same Codex thread in an AIWS run: the run's own process now explains the lock.
    codexShim(root, source.id, release);
    const task = server.service.createTask({ projectId: project.id, title: 'Managed continuation', description: 'Continue', provider: 'codex', terminalMode: 'stream' });
    const { id } = server.service.startTask(task.id); await waitFor(() => server.service.run(id).sessionId === source.id && Boolean(server.service.run(id).pid));
    const running = await request('live-sessions').then((r) => r.json());
    expect(running).toEqual({ items: [], managedTitles: { [id]: 'Native console name' }, warnings: [] }); expect(requested).toHaveLength(1);
    writeFileSync(release, ''); await waitFor(() => server.service.run(id).status === 'completed');
    const finished = await request('live-sessions').then((r) => r.json());
    expect(finished.items.map((item: any) => item.sessionId)).toEqual([source.id]); expect(requested).toEqual([[source.lock], [source.lock]]);
    expect(existsSync(release)).toBe(true);
  });

  it('finds first public messages after a large setup prefix without exposing hidden context or tool results', async () => {
    const { server, project, workspace, codexHome, claudeHome, request } = await setup();
    const codexId = randomUUID(), claudeId = randomUUID();
    writeFileSync(join(codexHome, 'sessions', `rollout-${codexId}.jsonl`), jsonl([
      { type: 'session_meta', timestamp: '2026-10-16T10:00:00Z', payload: { id: codexId, cwd: workspace } },
      { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'PRIVATE_SETUP'.repeat(12000) }] } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>PRIVATE_CONTEXT</environment_context>' }] } },
      { type: 'event_msg', payload: { type: 'user_message', message: 'The real Codex request after setup.' } },
      { type: 'event_msg', payload: { type: 'task_complete' } },
    ]));
    writeFileSync(join(claudeHome, 'projects', 'encoded', `${claudeId}.jsonl`), jsonl([
      { type: 'user', sessionId: claudeId, cwd: workspace, isMeta: true, message: { content: 'PRIVATE_META'.repeat(12000) } },
      { type: 'user', sessionId: claudeId, message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'PRIVATE_RESULT' }] } },
      { type: 'user', sessionId: claudeId, message: { content: 'The real Claude request after setup.' } },
      { type: 'assistant', sessionId: claudeId, message: { stop_reason: 'end_turn', content: [] } },
    ]));
    const page = await server.service.history.list(project); expect(page.items).toHaveLength(2);
    expect(page.items.find((entry) => entry.sessionId === codexId)).toMatchObject({ title: 'The real Codex request after setup.', firstUserMessage: 'The real Codex request after setup.' });
    expect(page.items.find((entry) => entry.sessionId === claudeId)).toMatchObject({ title: 'The real Claude request after setup.', firstUserMessage: 'The real Claude request after setup.' });
    expect(JSON.stringify(page)).not.toContain('PRIVATE_');
    const result = await request(`projects/${project.id}/sessions/import`, 'POST', {}).then((r) => r.json()); expect(result).toMatchObject({ imported: 2, errors: [] });
    const tasks = server.service.snapshot().tasks; expect(tasks.map((task) => task.description).sort()).toEqual(['The real Claude request after setup.', 'The real Codex request after setup.']); expect(tasks.every((task) => task.status === 'done')).toBe(true);
    await server.service.store.flush(); expect(server.service.store.persistedSnapshot()).not.toContain('PRIVATE_');
  });
});

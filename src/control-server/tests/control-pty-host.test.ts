import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PtyHosts } from '../pty-hosts.js';
import { startControlServer, type RunningControlServer } from '../server.js';
import { RESTART_CONTINUE_MESSAGE } from '../service/run-prompt.js';
import type { Run } from '../types.js';
import { fakeAgentCli } from './helpers/fake-agent-cli.js';
import { removeTempRoot } from './helpers/temp-root.js';
import { everyProvider } from './helpers/every-provider.js';

const roots: string[] = [], servers: RunningControlServer[] = [], children: ChildProcess[] = [];
function temp(): string { const root = mkdtempSync(join(tmpdir(), 'aiws-pty-host-')); roots.push(root); return root; }
async function waitFor<T>(read: () => T, predicate: (value: T) => boolean, timeout = 20_000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = read(); if (predicate(value)) return value; await new Promise((resolve) => setTimeout(resolve, 40)); }
  throw new Error('Timed out awaiting PTY state.');
}
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Terminal output without the escape sequences ConPTY puts around text. */
const plain = (output: string): string => output.replace(/\u001b(?:\][^\u0007]*\u0007|\[[0-?]*[ -/]*[@-~])/g, '');
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const readPid = (file: string): number => existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0;
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close())); vi.unstubAllEnvs();
  for (const child of children.splice(0)) child.kill('SIGKILL');
  await sleep(150);
  for (const root of roots.splice(0)) await removeTempRoot(root);
});

/** A PTY program: prints its name 40 times, answers `?` with its window size and exits with 3 on `q`. */
const PROGRAM = String.raw`const [name]=process.argv.slice(2);process.stdin.setRawMode(true);
const size=()=>(process.stdout.getWindowSize?process.stdout.getWindowSize():[process.stdout.columns,process.stdout.rows]).join('x');
process.stdout.write(name+'-READY\r\n');let n=0;const timer=setInterval(()=>{process.stdout.write(name+':'+(++n)+'\r\n');if(n>=40)clearInterval(timer)},15);
process.stdin.on('data',data=>{const text=data.toString();if(text.includes('q'))process.exit(3);if(text.includes('?'))process.stdout.write(name+'-SIZE:'+size()+'\r\n')});`;
/** A PTY program that starts two more processes, one of them detached from it, writes their IDs to `file` and waits. */
const SPAWNER = String.raw`const {spawn}=require('node:child_process'),fs=require('node:fs');const file=process.argv[2];
const start=(detached)=>{const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached,stdio:'ignore',windowsHide:true});child.unref();return child.pid};
const attached=start(false),detached=start(true);fs.writeFileSync(file+'.tmp',JSON.stringify({self:process.pid,attached,detached}));fs.renameSync(file+'.tmp',file);setInterval(()=>{},1000);`;

interface Opened { link: ReturnType<PtyHosts['open']>; output: string; exited?: { code: number; error?: string }; lost?: string; paused?: string }
function open(hosts: PtyHosts, script: string, args: string[], cwd: string, order?: string[], size = { cols: 80, rows: 24 }): Opened {
  const opened = {} as Opened; opened.output = '';
  opened.link = hosts.open({ executable: process.execPath, args: [script, ...args], env: { ...process.env }, cwd, ...size }, {
    output: (data) => { opened.output += data; order?.push(args[0]!); },
    exit: (code, error) => { opened.exited = { code, ...(error ? { error } : {}) }; },
    lost: (message) => { opened.lost = message; },
    paused: (mode) => { opened.paused = mode; },
  });
  return opened;
}

describe('shared PTY host', () => {
  it('flushes the last short burst before reporting the terminal exit', async () => {
    const root = temp(), script = join(root, 'short.cjs');
    writeFileSync(script, String.raw`process.stdout.write('opening\r\n');
setTimeout(() => { process.stdout.write('first\r\n'); setTimeout(() => process.stdout.write('last\r\n'), 2); }, 100);`);
    const opened = open(new PtyHosts(), script, [], root);
    await waitFor(() => opened.exited, Boolean);
    expect(opened.exited?.code).toBe(0);
    expect(plain(opened.output)).toMatch(/opening[\s\S]*first[\s\S]*last/);
  }, 30_000);

  it('gives the program a color terminal even when the service runs with colors turned off', async () => {
    const root = temp(), script = join(root, 'env.cjs');
    writeFileSync(script, "const e=process.env;setTimeout(()=>process.stdout.write('ENV:'+[e.NO_COLOR,e.CODEX_CI,e.FORCE_COLOR,e.TERM,e.COLORTERM,process.stdout.getColorDepth()].join('|')+':END\\r\\n'),100)");
    vi.stubEnv('NO_COLOR', '1'); vi.stubEnv('CODEX_CI', '1'); vi.stubEnv('FORCE_COLOR', '0');
    const opened = open(new PtyHosts(), script, [], root);
    await waitFor(() => opened.exited, Boolean);
    expect(plain(opened.output).replace(/\s+/g, '')).toContain('ENV:|||xterm-256color|truecolor|24:END');
  }, 30_000);

  it('runs every PTY in one host and keeps their output, input, resizes and exits apart', async () => {
    const root = temp(), script = join(root, 'program.cjs'); writeFileSync(script, PROGRAM);
    const hosts = new PtyHosts(), order: string[] = [];
    const [a, b, c] = ['A', 'B', 'C'].map((name) => open(hosts, script, [name], root, order)) as [Opened, Opened, Opened];
    const hostPid = a.link.hostPid!;
    expect([b.link.hostPid, c.link.hostPid]).toEqual([hostPid, hostPid]);
    await waitFor(() => [a, b, c].every((item) => /:40\b/.test(plain(item.output))), Boolean);
    // Each PTY gets only its own lines, all of them, while the three printed at the same time.
    for (const [item, name] of [[a, 'A'], [b, 'B'], [c, 'C']] as const) {
      const lines = plain(item.output).split(/\r?\n/).filter((line) => /^[A-C]:\d+/.test(line));
      expect(lines.every((line) => line.startsWith(`${name}:`))).toBe(true);
      expect(new Set(lines).size).toBe(40);
    }
    expect(order.slice(order.indexOf('A'), order.lastIndexOf('A')).includes('B')).toBe(true);
    expect(new Set([a.link.pid, b.link.pid, c.link.pid]).size).toBe(3);
    // A resize reaches only its own PTY.
    b.link.send({ type: 'resize', cols: 91, rows: 27 });
    await sleep(300);
    b.link.send({ type: 'input', data: '?' }); c.link.send({ type: 'input', data: '?' });
    await waitFor(() => /B-SIZE:\d/.test(plain(b.output)) && /C-SIZE:\d/.test(plain(c.output)), Boolean);
    expect(plain(b.output)).toContain('B-SIZE:91x27'); expect(plain(c.output)).toContain('C-SIZE:80x24');
    expect(plain(a.output)).not.toContain('SIZE');
    // One PTY exits; the others and their host carry on.
    a.link.send({ type: 'input', data: 'q' });
    await waitFor(() => a.exited, Boolean);
    expect(a.exited).toEqual({ code: 3 }); expect(b.exited).toBeUndefined(); expect(alive(hostPid)).toBe(true);
    b.link.send({ type: 'input', data: '?' });
    await waitFor(() => plain(b.output).split('B-SIZE').length === 3, Boolean);
    // With no PTY left, the host leaves.
    b.link.send({ type: 'stop' }); c.link.send({ type: 'stop' });
    await waitFor(() => Boolean(b.exited && c.exited), Boolean);
    await waitFor(() => alive(hostPid), (value) => !value, 15_000);
    expect([a, b, c].some((item) => item.lost)).toBe(false);
  }, 60_000);

  it('passes on all of a flooding PTY\'s output in order while another PTY keeps answering', async () => {
    const root = temp(), script = join(root, 'program.cjs'), flood = join(root, 'flood.cjs'); writeFileSync(script, PROGRAM);
    // Far more than one output message may hold, written as fast as the PTY takes it.
    writeFileSync(flood, String.raw`let n=0;const lines=()=>{let text='';for(let i=0;i<2000&&n<120000;i++)text+='L'+(++n)+'\r\n';return text};
const write=()=>{while(n<120000){if(!process.stdout.write(lines()))return process.stdout.once('drain',write)}process.stdout.write('FLOOD-DONE\r\n')};write();setInterval(()=>{},1000);`);
    const hosts = new PtyHosts(), b = open(hosts, script, ['B'], root), a = open(hosts, flood, ['A'], root);
    await waitFor(() => plain(b.output), (value) => value.includes('B-READY'));
    let answers = 0;
    while (!a.output.includes('FLOOD-DONE')) { b.link.send({ type: 'input', data: '?' }); await waitFor(() => plain(b.output).split('B-SIZE').length - 1, (count) => count > answers, 10_000); answers++; await sleep(20); }
    const numbers = plain(a.output).split(/\r?\n/).map((line) => /^L(\d+)$/.exec(line.trim())?.[1]).filter(Boolean).map(Number);
    expect(numbers).toHaveLength(120000); expect(numbers.every((value, index) => value === index + 1)).toBe(true);
    a.link.send({ type: 'stop' }); b.link.send({ type: 'stop' });
    await waitFor(() => Boolean(a.exited && b.exited), Boolean);
  }, 60_000);

  it('leaves running what a terminal left behind when the host lets go of its last terminal', async () => {
    // Starts a program outside its own process tree (a browser a sign-in opens, say) and exits.
    const root = temp(), script = join(root, 'leave.cjs'), file = join(root, 'left.pid');
    writeFileSync(script, String.raw`const {spawn}=require('node:child_process');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore',windowsHide:true});child.unref();require('node:fs').writeFileSync(process.argv[2],String(child.pid));`);
    const opened = open(new PtyHosts(), script, [file], root), host = opened.link.hostPid!;
    await waitFor(() => opened.exited, Boolean);
    const left = readPid(file); children.push({ kill: () => { try { process.kill(left); } catch { /* Gone. */ } } } as ChildProcess);
    // The host releases its job object (Windows) before it exits, so the program outlives it.
    await waitFor(() => alive(host), (value) => !value, 15_000);
    await sleep(500);
    expect(alive(left)).toBe(true);
  }, 30_000);

  it('pauses a PTY the way the platform does: a checkpoint that ends it on Windows, SIGSTOP and SIGCONT elsewhere', async () => {
    const root = temp(), script = join(root, 'program.cjs'); writeFileSync(script, PROGRAM);
    const opened = open(new PtyHosts(), script, ['P'], root);
    await waitFor(() => plain(opened.output), (value) => /P:40\b/.test(value));
    opened.link.send({ type: 'pause' });
    await waitFor(() => opened.paused, Boolean);
    if (process.platform === 'win32') {
      expect(opened.paused).toBe('checkpoint');
      await waitFor(() => opened.exited, Boolean);
      return;
    }
    expect(opened.paused).toBe('suspended');
    // A stopped program reads nothing; once it continues it answers what was typed meanwhile.
    opened.link.send({ type: 'input', data: '?' }); await sleep(400);
    expect(plain(opened.output)).not.toContain('P-SIZE');
    opened.link.send({ type: 'resume' });
    await waitFor(() => plain(opened.output), (value) => value.includes('P-SIZE'));
    opened.link.send({ type: 'stop' }); await waitFor(() => opened.exited, Boolean);
  }, 30_000);

  it('fails the PTYs of a host that cannot start instead of starting it again', async () => {
    const root = temp(), script = join(root, 'program.cjs'); writeFileSync(script, PROGRAM);
    vi.stubEnv('AIWS_NODE_BINARY', join(root, process.platform === 'win32' ? 'missing-node.exe' : 'missing-node'));
    const missing = open(new PtyHosts(), script, ['A'], root);
    await waitFor(() => missing.exited, Boolean);
    expect(missing.exited!.code).toBe(127); expect(missing.lost).toBeUndefined();
    const broken = join(root, 'broken-host.cjs'); writeFileSync(broken, 'process.stderr.write("host module failed to load\\n");process.exit(2);');
    vi.stubEnv('AIWS_NODE_BINARY', process.execPath); vi.stubEnv('AIWS_CONTROL_PTY_HELPER', broken);
    const failed = open(new PtyHosts(), script, ['A'], root);
    await waitFor(() => failed.exited, Boolean);
    expect(failed.exited).toMatchObject({ code: 1, error: expect.stringContaining('host module failed to load') }); expect(failed.lost).toBeUndefined();
  }, 30_000);

  it('reports the PTYs of a host that died as lost once nothing of their processes is left, and gives up on a host that keeps dying', async () => {
    const root = temp(), script = join(root, 'spawner.cjs'); writeFileSync(script, SPAWNER);
    const hosts = new PtyHosts(), problems: string[] = []; hosts.on('problem', (message: string) => problems.push(message));
    for (let round = 1; round <= 4; round++) {
      const file = join(root, `pids-${round}.json`), opened = open(hosts, script, [file], root);
      const pids = JSON.parse(readFileSync(await waitFor(() => existsSync(file) ? file : '', Boolean), 'utf8')) as { self: number; attached: number; detached: number };
      process.kill(opened.link.hostPid!);
      await waitFor(() => opened.lost ?? opened.exited, Boolean, 30_000);
      // Its owner only hears of it once the PTY's processes are gone (on Windows also the detached one, through the job).
      expect(alive(pids.self)).toBe(false); expect(alive(pids.attached)).toBe(false);
      if (process.platform === 'win32') expect(alive(pids.detached)).toBe(false); else process.kill(pids.detached, 'SIGKILL');
      if (round <= 3) expect(opened.lost).toMatch(/^The terminal host stopped unexpectedly/);
      else {
        expect(opened.lost).toBeUndefined();
        // The terminal fails with a note that says how to open it again.
        expect(opened.exited).toMatchObject({ code: 1, error: expect.stringMatching(/^The terminal host stopped unexpectedly.*restart the terminal/) });
      }
    }
    expect(problems).toHaveLength(4);
    expect(problems.at(-1)).toContain('are not opened again');
  }, 120_000);

  it('ends every process of every terminal when the service is killed', async () => {
    const root = temp(), script = join(root, 'spawner.cjs'), service = join(root, 'service.cjs'), file = join(root, 'pids.json'); writeFileSync(script, SPAWNER);
    // A stand-in for the service, speaking the host's protocol and starting the host as PtyHosts does (detached on Windows,
    // so the stand-in's own Node job does not end it); killed like `taskkill /F` (TerminateProcess) or SIGKILL.
    writeFileSync(service, String.raw`const {spawn}=require('node:child_process'),fs=require('node:fs');const [helper,program,file]=process.argv.slice(2);
const host=spawn(process.execPath,[helper],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},stdio:['ignore','ignore','ignore','ipc'],windowsHide:true,detached:process.platform==='win32'});
host.on('message',message=>{if(message.type==='ready')fs.writeFileSync(file+'.host',String(host.pid))});
host.send({type:'start',id:'pty_1',executable:process.execPath,args:[program,file],env:process.env,cwd:process.cwd(),cols:80,rows:24});setInterval(()=>{},1000);`);
    const child = spawn(process.execPath, [service, process.env.AIWS_CONTROL_PTY_HELPER!, script, file], { cwd: root, stdio: 'ignore', windowsHide: true }); children.push(child);
    const pids = JSON.parse(readFileSync(await waitFor(() => existsSync(file) ? file : '', Boolean), 'utf8')) as { self: number; attached: number; detached: number };
    const host = await waitFor(() => readPid(`${file}.host`), Boolean);
    expect([host, pids.self, pids.attached, pids.detached].every(alive)).toBe(true);
    process.kill(child.pid!, 'SIGKILL');
    await waitFor(() => [host, pids.self, pids.attached].some(alive), (value) => !value, 15_000);
    // On Windows the host's job object also ends a process that left the terminal's process tree.
    if (process.platform === 'win32') await waitFor(() => alive(pids.detached), (value) => !value, 5_000); else process.kill(pids.detached, 'SIGKILL');
  }, 40_000);

  it('opens the terminals of a host that died again: agents resume their session, shells carry on, nothing of the old processes is left', async () => {
    const root = temp(), workspace = join(root, 'workspace'); mkdirSync(workspace);
    const { proof } = fakeAgentCli(root, ['claude']);
    const server = await startControlServer({ port: 0, dataDir: everyProvider(join(root, 'data')), history: { claudeHome: join(root, 'claude'), codexHome: join(root, 'codex') } }); servers.push(server);
    const terminals = server.service.projectTerminals, project = server.service.createProject({ name: 'Host crash', repositoryPath: workspace });
    const agent = await terminals.create(project, { kind: 'agent', provider: 'claude' }), shell = await terminals.create(project, { kind: 'shell' });
    const output = (id: string): string => terminals.terminal(project.id, id).output, item = (id: string) => terminals.list(project.id).find((entry) => entry.id === id)!;
    await waitFor(() => output(agent.id), (value) => value.includes('CLAUDE-TUI-READY'));
    const first = JSON.parse(readFileSync(await waitFor(() => proof('claude'), Boolean), 'utf8')) as { pid: number };
    const pidFile = join(root, 'child.pid'), childScript = join(root, 'child.cjs');
    writeFileSync(childScript, `require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1000);`);
    const quoted = JSON.stringify(process.execPath.replaceAll('\\', '/')), scriptPath = JSON.stringify(childScript.replaceAll('\\', '/'));
    terminals.input(project.id, shell.id, { data: (process.platform === 'win32' ? `& ${quoted} ${scriptPath}` : `${quoted} ${scriptPath}`) + '\r' });
    const child = await waitFor(() => readPid(pidFile), Boolean);
    const host = item(agent.id).pid!;
    expect(item(shell.id).pid).toBe(host);
    rmSync(proof('claude'));
    process.kill(host);
    // Both come back in a new host, below a note that says what happened.
    await waitFor(() => output(agent.id), (value) => value.split('CLAUDE-TUI-READY').length === 3, 30_000);
    expect(plain(output(agent.id))).toMatch(/AIWS: The terminal host stopped unexpectedly[^]*---resumed---/);
    expect(JSON.parse(readFileSync(await waitFor(() => proof('claude'), Boolean), 'utf8')).args).toEqual(['--resume', agent.sessionId]);
    expect(item(agent.id)).toMatchObject({ status: 'running', sessionId: agent.sessionId });
    await waitFor(() => item(shell.id), (value) => value.status === 'running' && Boolean(value.pid) && value.pid !== host);
    expect(item(agent.id).pid).toBe(item(shell.id).pid);
    expect(alive(host)).toBe(false); expect(alive(first.pid)).toBe(false); expect(alive(child)).toBe(false);
    terminals.input(project.id, shell.id, { data: 'echo AFTER-CRASH\r' });
    await waitFor(() => plain(output(shell.id)), (value) => /^AFTER-CRASH/m.test(value));
    terminals.input(project.id, agent.id, { data: 'again' });
    await waitFor(() => output(agent.id), (value) => value.includes('AGENT-HEARD:again'));
    expect(readFileSync(join(root, 'data', 'logs', 'errors.log'), 'utf8')).toMatch(/The terminal host stopped unexpectedly.*2 terminal\(s\) are opened again/);
  }, 90_000);

  it('interrupts a task run whose host died and resumes its provider session as after a service restart', async () => {
    const root = temp(), workspace = join(root, 'workspace'); mkdirSync(workspace);
    // The resumed session gets the multi-line restart notice as its argument, which a batch launcher refuses.
    const { proof } = fakeAgentCli(root, ['claude'], { powershell: true });
    const server = await startControlServer({ port: 0, dataDir: everyProvider(join(root, 'data')), history: { claudeHome: join(root, 'claude'), codexHome: join(root, 'codex') } }); servers.push(server);
    const { service } = server, project = service.createProject({ name: 'Host crash', repositoryPath: workspace });
    const task = service.createTask({ projectId: project.id, title: 'Survives the host', provider: 'claude', terminalMode: 'pty' });
    const run = service.startTask(task.id);
    await waitFor(() => service.terminal(run.id).output, (value) => value.includes('CLAUDE-TUI-READY'));
    // The agent confirmed its session, as a real one does through aiws control.
    const sessionId = service.run(run.id).sessionId!, at = new Date().toISOString();
    service.task(task.id).sessions = [{ runId: run.id, provider: 'claude', sessionId, agentId: null, agentName: 'Claude', source: 'agent', recordedAt: at }];
    const first = JSON.parse(readFileSync(await waitFor(() => proof('claude'), Boolean), 'utf8')) as { pid: number };
    rmSync(proof('claude'));
    process.kill(service.run(run.id).pid!);
    const resumed = await waitFor(() => service.task(task.id), (item) => item.status === 'running' && item.currentRunId !== run.id, 30_000);
    expect(service.run(run.id).status).toBe('interrupted'); expect(alive(first.pid)).toBe(false);
    expect(service.snapshot().events.find((event) => event.runId === run.id && event.type === 'interrupted')?.message).toMatch(/^The terminal host stopped unexpectedly.*the agent resumes its session and continues\.$/);
    expect(service.run(resumed.currentRunId!)).toMatchObject<Partial<Run>>({ status: 'running', sessionId, terminalMode: 'pty', historyResume: { provider: 'claude', sessionId, sourceId: '', initialMessage: RESTART_CONTINUE_MESSAGE, recorded: true } });
    expect(JSON.parse(readFileSync(await waitFor(() => proof('claude'), Boolean), 'utf8')).args.slice(0, 2)).toEqual(['--resume', sessionId]);
    await service.stop(resumed.currentRunId!);
  }, 90_000);
});

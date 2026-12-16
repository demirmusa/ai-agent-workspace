import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { superviseProcess, type Supervision } from './process-supervisor.js';
import { ControlError } from './types.js';
import { DETACHED_ON_WINDOWS, killWindowsProcessTree } from './windows-launch.js';

/** The PTY host (pty-host.ts), next to this module. */
export const PTY_HOST_SCRIPT = 'pty-host.js';
/** A host that keeps dying is not started again for its terminals: at most this many recoveries within the window. */
const RECOVERIES = 3, RECOVERY_WINDOW_MS = 60_000;
/** How long a POSIX process group left behind by a dead host has after SIGTERM before SIGKILL. */
const TERMINATE_GRACE_MS = 3_000;
/** How long the job object of a dead host has to end a PTY's processes before they are killed from here. */
const JOB_KILL_MS = 3_000;
const running = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface PtyStart { executable: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string; cols: number; rows: number; cursor?: { row: number; col: number } | undefined }
/** What the owner of a PTY hears from it. */
export interface PtyListener {
  output(data: string): void;
  /** The process exited with `code`, or could not start or failed (`error`). */
  exit(code: number, error?: string): void;
  /** The host stopped unexpectedly. The PTY's processes are gone by now, as after a service restart. */
  lost(message: string): void;
  paused(mode: 'suspended' | 'checkpoint'): void;
}
/** One PTY in the shared host. */
export interface PtyLink {
  /** The host's process ID: what runs this PTY. */
  readonly hostPid: number | undefined;
  /** The PTY's own process, once it started. */
  readonly pid: number | undefined;
  send(message: { type: 'input'; data: string } | { type: 'resize'; cols: number; rows: number } | { type: 'clear' | 'stop' | 'pause' | 'resume' }): void;
  /** The owner gave up on a PTY that did not end in time: its processes are killed from here, and the host forgets it. */
  abandon(): Promise<void>;
}

interface Session { id: string; host: Host; listener: PtyListener; pid?: number; startedAt: number; container: string; supervision?: Supervision | undefined; done: boolean }
interface Host { child: ChildProcess; key: string; sessions: Map<string, Session>; contained: boolean; warned: boolean; stderr: string; dead: boolean }

/**
 * The service's side of the PTY host: every PTY of the process (project terminals, task runs, sign-ins, run scripts) runs
 * in one system-Node host instead of one each, multiplexed over IPC by PTY id. The host starts with the first PTY and is
 * let go when the last one ends. If it dies, the PTYs it ran are reported lost after their leftover processes are killed,
 * and their owners open them again the way a restarted service does; the next PTY starts a new host.
 *
 * Emits `problem` (message) when the host could not contain its terminals or stopped unexpectedly.
 */
export class PtyHosts extends EventEmitter {
  constructor() { super(); this.setMaxListeners(0); }
  private current: Host | undefined;
  private next = 0;
  private recoveries: number[] = [];

  open(start: PtyStart, listener: PtyListener, container = ''): PtyLink {
    const host = this.host(), id = `pty_${++this.next}`;
    const session: Session = { id, host, listener, startedAt: Date.now(), container, done: false };
    host.sessions.set(id, session);
    try { this.send(host, { type: 'start', id, ...start }); } catch (error) { this.end(session); throw error; }
    return {
      get hostPid() { return host.child.pid; },
      get pid() { return session.pid; },
      send: (message) => { if (session.done) return; this.send(host, { ...message, id }); },
      abandon: async () => {
        if (session.done) return;
        this.end(session);
        if (session.pid) await this.killLeftovers(session.pid, session.startedAt);
      },
    };
  }

  private host(): Host {
    const script = process.env.AIWS_CONTROL_PTY_HELPER ?? join(dirname(fileURLToPath(import.meta.url)), PTY_HOST_SCRIPT), binary = process.env.AIWS_NODE_BINARY ?? 'node';
    const key = `${binary}\n${script}`;
    if (this.current && this.current.key === key && this.current.child.connected) return this.current;
    // The host runs from a folder no project uses, so it never keeps one busy; each PTY gets its own working directory.
    // It stays out of the service's own job (DETACHED_ON_WINDOWS): its job object, not the service's, decides when the
    // terminals' processes end, and it ends them itself when the service goes away.
    const child = spawn(binary, [script], { cwd: homedir(), env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, detached: DETACHED_ON_WINDOWS, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    const host: Host = { child, key, sessions: new Map(), contained: false, warned: false, stderr: '', dead: false };
    // A host of an older configuration keeps its PTYs until they end.
    if (this.current && this.current.key !== key && !this.current.sessions.size) this.retire(this.current);
    this.current = host;
    child.stderr?.setEncoding('utf8'); child.stderr?.on('data', (text: string) => { host.stderr = (host.stderr + text).slice(-4000); });
    child.on('message', (raw: unknown) => this.message(host, raw as Record<string, any>));
    child.on('error', (error) => this.died(host, error.message, true));
    // What the host wrote last can arrive after its exit: the report waits for it briefly.
    child.once('exit', (code, signal) => void Promise.race([new Promise((resolve) => child.stderr?.readableEnded ? resolve(undefined) : child.stderr?.once('close', resolve)), pause(500)])
      .then(() => this.died(host, signal ? `signal ${signal}` : `exit code ${code}`, false)));
    return host;
  }

  private send(host: Host, message: object): void {
    if (!host.child.connected) throw new ControlError('Terminal process is not connected.', 409);
    // A message the host can no longer read is lost with it; its exit reports the PTYs.
    host.child.send(message, () => {});
  }

  private message(host: Host, message: Record<string, any>): void {
    const session = host.sessions.get(message.id);
    if (!session || session.done) return;
    if (message.type === 'output') session.listener.output(message.data);
    else if (message.type === 'ready') {
      session.pid = message.pid; host.contained = Boolean(message.contained);
      if (message.warning && !host.warned) { host.warned = true; this.problem(`The terminal host runs without a job object, so a watchdog supervises its terminals instead: ${message.warning}`); }
      // Without the host's job object (Windows) the single watchdog ends the PTY's process tree if the service dies; a
      // Docker PTY's container lives outside the host anyway.
      if (session.container || process.platform === 'win32' && !host.contained) session.supervision = superviseProcess(message.pid, session.container);
    } else if (message.type === 'exit') { this.end(session); session.listener.exit(message.code); }
    else if (message.type === 'error') {
      // A command the PTY could not carry out ends it, as before: its processes stop with it.
      this.end(session); if (host.child.connected) host.child.send({ type: 'stop', id: session.id }, () => {});
      session.listener.exit(127, message.message);
    } else if (message.type === 'paused') session.listener.paused(message.mode);
  }

  /** A PTY ended: the host forgets it, and is let go when it was the last one. */
  private end(session: Session): void {
    session.done = true; session.supervision?.release();
    const { host } = session; host.sessions.delete(session.id);
    if (!host.sessions.size && !host.dead) this.retire(host);
  }

  /** The host has no PTY left: closing its connection lets it exit by itself. */
  private retire(host: Host): void {
    if (this.current === host) this.current = undefined;
    if (host.child.connected) host.child.disconnect();
  }

  private died(host: Host, how: string, failed: boolean): void {
    if (host.dead) return; host.dead = true;
    if (this.current === host) this.current = undefined;
    const sessions = [...host.sessions.values()].filter((session) => !session.done);
    if (!sessions.length) return;
    const detail = host.stderr.trim().split(/\r?\n/).slice(-3).join(' ').slice(0, 600);
    const message = `The terminal host stopped unexpectedly (${how})${detail ? `: ${detail}` : ''}.`;
    for (const session of sessions) { session.done = true; session.supervision?.release(); }
    host.sessions.clear();
    // A host that never ran a PTY failed to start: its PTYs fail as well, instead of being opened again on a new one.
    const started = sessions.filter((session) => session.pid !== undefined);
    const now = Date.now(); this.recoveries = this.recoveries.filter((at) => now - at < RECOVERY_WINDOW_MS);
    const recover = !failed && started.length > 0 && this.recoveries.length < RECOVERIES;
    if (recover) this.recoveries.push(now);
    if (started.length) this.problem(`${message} ${started.length} terminal(s) ${recover ? 'are opened again' : 'are not opened again: the host stopped too often'}.`);
    for (const session of sessions) {
      if (session.pid === undefined) { session.listener.exit(failed ? 127 : 1, failed ? how : message); continue; }
      // Only once nothing of the old process is left does its owner open it again, so a resumed session finds no
      // previous process still holding it.
      void this.leftovers(host, session.pid, session.startedAt).then(() => {
        if (recover) session.listener.lost(message);
        else session.listener.exit(1, `${message} It stopped too often to be opened again by itself: restart the terminal (or its task) to open it again.`);
      });
    }
  }

  /** Waits for the job object of a dead host to end a PTY's processes, or kills them from here when it had none (or did not). */
  private async leftovers(host: Host, pid: number, startedAt: number): Promise<void> {
    if (host.contained) for (const deadline = Date.now() + JOB_KILL_MS; Date.now() < deadline; await pause(50)) if (!running(pid)) return;
    await this.killLeftovers(pid, startedAt);
  }

  /**
   * Kills what is left of a PTY whose host is gone: its process tree on Windows (where the host's job object did not), its
   * process group elsewhere, which also wakes a group stopped by a pause.
   */
  private async killLeftovers(pid: number, startedAt: number): Promise<void> {
    if (process.platform === 'win32') { await killWindowsProcessTree(pid, startedAt); return; }
    const signal = (name: NodeJS.Signals | 0): boolean => { try { process.kill(-pid, name); return true; } catch { return false; } };
    if (!signal('SIGCONT') || !signal('SIGTERM')) return;
    for (const deadline = Date.now() + TERMINATE_GRACE_MS; Date.now() < deadline;) {
      await pause(100);
      if (!signal(0)) return;
    }
    signal('SIGKILL');
  }

  private problem(message: string): void { this.emit('problem', message); }
}

/** The PTY host of this process: every service in it shares it. */
export const ptyHosts = new PtyHosts();

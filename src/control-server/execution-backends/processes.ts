import { spawn, type ChildProcess } from 'node:child_process';
import { platform } from 'node:os';
import type { Project, Run } from '../types.js';
import { ControlError, terminalSize } from '../types.js';
import { killWindowsProcessTree, windowsLauncher } from '../windows-launch.js';
import { superviseProcess } from '../process-supervisor.js';
import { ptyHosts } from '../pty-hosts.js';
import type { PreparedLaunch, RuntimeCallbacks, RuntimeHandle } from './types.js';

/** Starts `executable` the way Windows needs it (cmd shims, PowerShell scripts) or directly elsewhere. */
export function spawnPortable(executable: string, args: string[], options: Parameters<typeof spawn>[2]): ChildProcess {
  const command = windowsLauncher(executable, args, options?.env ?? process.env);
  return spawn(command.executable, command.args, { ...options, env: command.env });
}

/**
 * The agent runs in a container that the local process only drives (its `docker run`): the container is stopped,
 * paused and resumed instead of the process, and the watchdog removes it if the service dies.
 */
export interface ContainerControl {
  readonly container: string;
  stop(): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
}

/** Starts a stream-mode process on this machine; `container` controls the container it drives instead of the process itself. */
export function launchStream(cwd: string, command: PreparedLaunch, callbacks: RuntimeCallbacks, container?: ContainerControl): RuntimeHandle {
  const startedAt = Date.now();
  const child = spawnPortable(command.executable, command.args, { cwd, env: command.env, windowsHide: true,
    detached: platform() !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
  const supervision = child.pid ? superviseProcess(child.pid, container?.container ?? '') : undefined;
  let closed = false;
  let killTimer: NodeJS.Timeout | undefined;
  child.stdout?.setEncoding('utf8'); child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (text: string) => callbacks.output('stdout', text));
  child.stderr?.on('data', (text: string) => callbacks.output('stderr', text));
  child.stdin?.on('error', () => { /* Early process exit reports through close. */ });
  child.stdin?.end(command.input);
  const finish = (code: number, error?: string): void => {
    if (closed) return; closed = true; if (killTimer) clearTimeout(killTimer);
    supervision?.release();
    callbacks.close(code, error);
  };
  child.once('error', (error) => finish(127, error.message));
  child.once('close', (code, signal) => finish(code ?? 1, signal ? `Process terminated by ${signal}` : undefined));
  const signal = (name: NodeJS.Signals): void => {
    if (closed || !child.pid) return;
    try { if (platform() === 'win32') child.kill(name); else process.kill(-child.pid, name); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  };
  const stop = async (): Promise<void> => {
    if (closed) return;
    if (container) { await container.stop(); return; }
    if (platform() === 'win32' && child.pid) {
      await killWindowsProcessTree(child.pid, startedAt);
      if (!closed) child.kill();
    } else {
      signal('SIGCONT'); signal('SIGTERM');
      killTimer = setTimeout(() => signal('SIGKILL'), 5_000); killTimer.unref();
    }
  };
  return {
    pid: child.pid,
    pause: async () => {
      if (container) { await container.pause(); return 'suspended'; }
      if (platform() !== 'win32') { signal('SIGSTOP'); return 'suspended'; }
      await stop(); return 'checkpoint';
    },
    resume: async () => {
      if (container) await container.resume(); else signal('SIGCONT');
    }, stop,
  };
}

/** Where a terminal starts when it is not a fresh one in the project folder. `cursor` is Windows only: the screen position ConPTY continues from. */
export interface PtyPlacement { cwd?: string; cursor?: { row: number; col: number } }

/** Starts a process in a PTY of the shared PTY host (pty-hosts.ts). With `container`, the PTY runs the CLI that drives the container. */
export function launchPty(project: Project, run: Run, executable: string, args: string[], env: NodeJS.ProcessEnv, callbacks: RuntimeCallbacks, placement: PtyPlacement = {}, container?: ContainerControl): RuntimeHandle {
  let resolveExit: (() => void) | undefined;
  const exited = new Promise<void>((resolve) => { resolveExit = resolve; });
  let closed = false; let pauseResolve: ((mode: 'suspended' | 'checkpoint') => void) | undefined;
  const finish = (code: number, message?: string): void => { if (closed) return; closed = true; resolveExit?.(); callbacks.close(code, message); };
  const link = ptyHosts.open({ executable, args, env, cwd: placement.cwd ?? project.repositoryPath, ...terminalSize(run), cursor: placement.cursor }, {
    output: (data) => callbacks.output('terminal', data),
    exit: (code, error) => { if (error) callbacks.output('stderr', error); finish(code, error); },
    lost: (message) => {
      // The container outlives the host that ran its CLI.
      void (container ? container.stop().catch(() => {}) : Promise.resolve()).then(() => {
        if (closed) return; closed = true; resolveExit?.();
        if (callbacks.lost) callbacks.lost(message); else callbacks.close(1, message);
      });
    },
    paused: (mode) => { pauseResolve?.(mode); pauseResolve = undefined; },
  }, container?.container ?? '');
  return { pid: link.hostPid, input: (data) => link.send({ type: 'input', data }), resize: (cols, rows) => link.send({ type: 'resize', cols, rows }), clear: () => link.send({ type: 'clear' }),
    stop: async () => {
      if (!closed) { if (container) await container.stop(); else link.send({ type: 'stop' }); }
      await new Promise<void>((resolve) => {
        // A PTY that does not end in time is killed from here, without its host.
        const timeout = setTimeout(() => { void link.abandon().finally(() => { finish(1); resolve(); }); }, 5000);
        void exited.then(() => { clearTimeout(timeout); resolve(); });
      });
    },
    pause: async () => {
      if (container) { await container.pause(); return 'suspended'; }
      return await new Promise<'suspended' | 'checkpoint'>((resolve, reject) => { const timeout = setTimeout(() => { pauseResolve = undefined; reject(new ControlError('Terminal pause timed out.', 409)); }, 10000); pauseResolve = (mode) => { clearTimeout(timeout); resolve(mode); }; link.send({ type: 'pause' }); });
    }, resume: async () => { if (container) await container.resume(); else link.send({ type: 'resume' }); } };
}

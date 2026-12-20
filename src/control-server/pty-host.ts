/**
 * The PTY host: one system-Node process runs every PTY of the control service, multiplexed over IPC by PTY id; a process
 * of its own keeps node-pty's native ABI apart from Electron's. pty-hosts.ts is the service's side of it, see "How it is
 * built" in wiki/Terminals-Files-and-Voice.md.
 *
 * From the service: start, input, resize, clear, stop, pause and resume, each with the PTY's id.
 * To the service: ready (the PTY's process ID), output, exit, error and paused.
 *
 * On Windows the host first puts itself into a kill-on-close job object, so every process of every terminal ends with it,
 * also when it is killed or crashes. When the service's connection closes while terminals run, the service is gone: the
 * host ends them all and exits. When it closes with none left, the service let the host go: it releases the job, so
 * programs a terminal started and left behind on purpose (a browser, an editor) keep running, and exits.
 */
import { spawn as spawnPty, type IPty } from 'node-pty';
import { TERMINAL_COLOR_ENV, terminalEnv } from './terminal-env.js';
import { containInJob, killWindowsProcessTree, releaseJob, windowsLauncher } from './windows-launch.js';

/**
 * Output of one PTY goes out at most once per interval: the first chunk after a quiet period at once, so an echo is not
 * delayed, and what follows within the interval in one message; once OUTPUT_BATCH has collected it goes without waiting
 * for the interval. Every PTY shares one channel, so a PTY has at most one output message in it at a time: a flood (a
 * large `cat`) cannot queue up ahead of another terminal's echo. Its output collects meanwhile, and past OUTPUT_LIMIT
 * the PTY is not read until its message is written, which holds its program.
 */
const OUTPUT_INTERVAL_MS = 10, OUTPUT_BATCH = 64 * 1024, OUTPUT_LIMIT = 256 * 1024;
/** How long a POSIX process group has after SIGTERM before SIGKILL, and how long the host waits for kills before it exits. */
const TERMINATE_GRACE_MS = 3_000, EXIT_GRACE_MS = 4_000;

interface Session { id: string; terminal: IPty; startedAt: number; ended: boolean; killing?: Promise<void>; cursor: { row: number; col: number } | undefined; output: string; nextOutputAt: number; timer?: NodeJS.Timeout | undefined; writing: boolean; held: boolean }
type Message = Record<string, any> & { type: string; id: string };

const sessions = new Map<string, Session>(), kills = new Set<Promise<void>>();
const send = (value: unknown): void => { if (process.connected) process.send?.(value); };
const isAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
// Terminals start only once the host is in its job, so none of their processes can escape it.
const job = process.platform === 'win32' ? containInJob(process.pid) : Promise.resolve(undefined);
let jobHandle = 0, jobError = '';
void job.then((result) => { if (result && 'handle' in result) jobHandle = result.handle; else if (result) jobError = result.error; });

function output(session: Session, data: string): void {
  session.output += data;
  if (session.output.length >= OUTPUT_LIMIT && !session.held) { session.held = true; session.terminal.pause(); }
  pump(session);
}
/** Sends a PTY's output unless its previous message is still being written, or its interval has not passed and little collected. */
function pump(session: Session): void {
  if (session.writing || !session.output || !process.connected) return;
  const now = performance.now();
  // The common case is a single echo or a whole batch. Neither needs a timer
  // until more output actually arrives inside the batching interval.
  if (session.output.length < OUTPUT_BATCH && now < session.nextOutputAt) {
    session.timer ??= setTimeout(() => { session.timer = undefined; pump(session); }, Math.ceil(session.nextOutputAt - now));
    return;
  }
  if (session.timer) { clearTimeout(session.timer); session.timer = undefined; }
  const data = session.output; session.output = ''; session.writing = true;
  session.nextOutputAt = now + OUTPUT_INTERVAL_MS;
  process.send!({ type: 'output', id: session.id, data }, () => {
    session.writing = false; pump(session);
    if (session.held && session.output.length < OUTPUT_LIMIT) { session.held = false; if (!session.ended) session.terminal.resume(); }
  });
}
/** What an ended PTY still has goes out before its exit, behind any message of it on the way. */
function flush(session: Session): void {
  clearTimeout(session.timer); session.timer = undefined;
  if (session.output) send({ type: 'output', id: session.id, data: session.output }); session.output = '';
}

/** Ends a PTY's process with everything it started. */
function kill(session: Session): Promise<void> {
  if (session.killing) return session.killing;
  const { terminal } = session, pid = terminal.pid;
  if (process.platform === 'win32') {
    session.killing = killWindowsProcessTree(pid, session.startedAt).finally(() => {
      // node-pty's own kill forks a console-list helper that crashes with "AttachConsole failed" whenever the shell exits
      // meanwhile, so the shell is ended directly; its pty is released when the host exits.
      if (session.ended || !isAlive(pid)) return;
      try { process.kill(pid); } catch { /* Already exited. */ }
    });
  } else {
    try { process.kill(-pid, 'SIGCONT'); process.kill(-pid, 'SIGTERM'); } catch { terminal.kill(); }
    session.killing = delay(TERMINATE_GRACE_MS).then(() => { try { process.kill(-pid, 'SIGKILL'); } catch { if (!session.ended) terminal.kill('SIGKILL'); } });
  }
  const killing = session.killing; kills.add(killing); void killing.finally(() => kills.delete(killing));
  return killing;
}

function start(message: Message): void {
  const { id } = message;
  const command = windowsLauncher(message.executable as string, message.args as string[], terminalEnv(message.env ?? {}));
  // A shell carrying on below earlier output: ConPTY keeps the screen instead of clearing it, and asks once where the cursor is.
  const cursor = message.cursor as Session['cursor'];
  // The bundled ConPTY (not the system's) honours ClearPseudoConsole, which the console's clear button relies on. The
  // service always sends the size (terminalSize in types.ts); this host imports nothing from the server.
  const terminal = spawnPty(command.executable, command.args, { name: TERMINAL_COLOR_ENV.TERM, cols: message.cols as number, rows: message.rows as number, cwd: message.cwd, env: command.env as Record<string, string>, useConpty: true, useConptyDll: true, ...(cursor ? { conptyInheritCursor: true } : {}) });
  const session: Session = { id, terminal, startedAt: Date.now(), ended: false, cursor, output: '', nextOutputAt: 0, writing: false, held: false };
  sessions.set(id, session);
  terminal.onData((data) => {
    if (session.cursor && data.includes('\x1b[6n')) { terminal.write(`\x1b[${session.cursor.row};${session.cursor.col}R`); session.cursor = undefined; data = data.replace('\x1b[6n', ''); }
    output(session, data);
  });
  terminal.onExit(({ exitCode }) => {
    if (session.ended) return; session.ended = true;
    flush(session); sessions.delete(id);
    send({ type: 'exit', id, code: exitCode });
  });
  send({ type: 'ready', id, pid: terminal.pid, contained: jobHandle > 0, ...(jobError ? { warning: jobError } : {}) });
}

async function handle(message: Message): Promise<void> {
  if (message.type === 'start') { if (!sessions.has(message.id)) { await job; start(message); } return; }
  const session = sessions.get(message.id);
  if (!session) return;
  const { terminal } = session;
  if (message.type === 'input') terminal.write(message.data);
  else if (message.type === 'resize') terminal.resize(message.cols, message.rows);
  // ConPTY keeps its own screen; clearing only the console would leave the shell drawing at the old cursor row.
  else if (message.type === 'clear') terminal.clear();
  else if (message.type === 'stop') void kill(session);
  else if (message.type === 'pause') {
    if (process.platform === 'win32') { send({ type: 'paused', id: session.id, mode: 'checkpoint' }); void kill(session); }
    else { process.kill(-terminal.pid, 'SIGSTOP'); send({ type: 'paused', id: session.id, mode: 'suspended' }); }
  } else if (message.type === 'resume') process.kill(-terminal.pid, 'SIGCONT');
}

// Messages are handled in order; only the first start waits, for the job.
let queue = Promise.resolve();
process.on('message', (raw: unknown) => {
  const message = raw as Message;
  queue = queue.then(() => handle(message)).catch((error: unknown) => send({ type: 'error', id: message.id, message: (error as Error).message }));
});
process.on('disconnect', () => {
  if (!sessions.size) { void leave(); return; }
  // The service is gone: every terminal ends with it. The job ends them all at once when the host exits.
  if (jobHandle) process.exit(1);
  for (const session of sessions.values()) void kill(session);
  void Promise.race([Promise.allSettled(kills), delay(EXIT_GRACE_MS)]).then(() => process.exit(1));
});
/** The service let the host go: kills still under way finish, and what the terminals left behind on purpose stays. */
async function leave(): Promise<void> {
  await Promise.race([Promise.allSettled(kills), delay(EXIT_GRACE_MS)]);
  await job;
  if (jobHandle) await releaseJob(process.pid, jobHandle);
  process.exit(0);
}

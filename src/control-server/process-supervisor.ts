import { spawn, type ChildProcess } from 'node:child_process';
import { DETACHED_ON_WINDOWS } from './windows-launch.js';

/** Names the watchdog: its inline source, and so its command line, carries this name (perf:snapshot looks for it). */
export const WATCHDOG_MARKER = 'AIWS_WATCHDOG';

// One independent process outside every supervised process group, so a crashed control service cannot leave even a
// SIGSTOP-ed provider orphaned. It keeps the registry the service sends it; when the service's connection disappears
// without a goodbye (the service crashed or was killed), it ends everything still registered.
const watchdogSource = String.raw`
const {spawn}=require('node:child_process');
const ${WATCHDOG_MARKER}=new Map();
process.on('message',message=>{
  if(message.done)process.exit(0);
  if(message.add)${WATCHDOG_MARKER}.set(message.add,message);else if(message.remove)${WATCHDOG_MARKER}.delete(message.remove);
});
const run=(command,args)=>new Promise(done=>{const child=spawn(command,args,{stdio:'ignore',windowsHide:true});child.on('close',done);child.on('error',done)});
const group=(pid,signal)=>{try{process.kill(-pid,signal)}catch{}};
process.on('disconnect',async()=>{
  const items=[...${WATCHDOG_MARKER}.values()],processes=items.filter(item=>!item.container);
  if(process.platform!=='win32')for(const item of processes){group(item.pid,'SIGCONT');group(item.pid,'SIGTERM')}
  await Promise.all(items.map(item=>item.container?run('docker',['rm','--force',item.container]):process.platform==='win32'?run('taskkill.exe',['/PID',String(item.pid),'/T','/F']):undefined));
  if(process.platform==='win32'||!processes.length)process.exit(0);
  setTimeout(()=>{for(const item of processes)group(item.pid,'SIGKILL');process.exit(0)},3000);
});
`;

/** A process (or Docker container) registered with the supervisor; release it once it ended or the service stopped it. */
export interface Supervision { release(): void }

/**
 * The single watchdog of the service: every process the service must not outlive (stream runs, Docker containers,
 * helpers) is registered with one watchdog process over IPC, instead of one watchdog each. If the service dies, the
 * watchdog kills each registered process with everything it started: `taskkill /T` on Windows, the process group on
 * Linux and macOS, `docker rm --force` for a container. The watchdog starts with the first registration and leaves
 * when the last one is released. PTYs need none: the PTY host ends them itself (see pty-hosts.ts).
 */
export class ProcessSupervisor {
  private watchdog: ChildProcess | undefined;
  private readonly entries = new Map<number, { pid: number; container: string }>();
  private next = 0;

  /** The watchdog process while one runs. */
  get process(): ChildProcess | undefined { return this.watchdog; }

  /** Kills process `pid` and everything it started, or removes Docker container `container`, if the service dies first. */
  supervise(pid: number, container = ''): Supervision {
    const id = ++this.next; this.entries.set(id, { pid, container });
    if (this.watchdog) this.send(this.watchdog, { add: id, pid, container }); else this.start();
    let released = false;
    return { release: () => {
      if (released) return; released = true;
      this.entries.delete(id);
      const watchdog = this.watchdog; if (!watchdog) return;
      if (this.entries.size) { this.send(watchdog, { remove: id }); return; }
      // Nothing left to watch: the watchdog leaves, and the next registration starts a new one.
      this.watchdog = undefined;
      if (watchdog.connected) watchdog.send({ done: true }, () => { try { watchdog.disconnect(); } catch { /* Already gone. */ } });
    } };
  }

  private start(): void {
    // Detached on Windows (DETACHED_ON_WINDOWS): otherwise it would die with the service before it could act.
    const watchdog = spawn(process.execPath, ['-e', watchdogSource], { windowsHide: true, detached: DETACHED_ON_WINDOWS, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    this.watchdog = watchdog; const started = Date.now();
    watchdog.on('error', () => { if (this.watchdog === watchdog) this.watchdog = undefined; });
    // A watchdog that died on its own is replaced, with everything still registered; one that cannot even start is
    // tried again with the next registration instead of in a loop.
    watchdog.once('exit', () => { if (this.watchdog !== watchdog) return; this.watchdog = undefined; if (this.entries.size && Date.now() - started > 1_000) this.start(); });
    watchdog.unref(); watchdog.channel?.unref();
    for (const [id, entry] of this.entries) this.send(watchdog, { add: id, ...entry });
  }

  private send(watchdog: ChildProcess, message: object): void {
    if (watchdog.connected) watchdog.send(message, () => { /* A watchdog that died is replaced on its exit. */ });
  }
}

/** The service's supervisor. */
export const processSupervisor = new ProcessSupervisor();
/** Registers `pid` (or Docker container `container`) with the service's single watchdog. */
export const superviseProcess = (pid: number, container = ''): Supervision => processSupervisor.supervise(pid, container);

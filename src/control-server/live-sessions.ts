import { constants } from 'node:fs';
import { lstat, open, opendir, realpath, readFile, readlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { parseJsonOrNull } from '../shared/core/json.js';
import { aiProviders } from './ai-providers/index.js';
import { executionBackends } from './execution-backends/index.js';
import { pathKey } from '../shared/core/paths.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DiscoveryBackoffError, DiscoveryHelper } from './discovery-helper.js';
import { SessionHistory, type HistoryPointer } from './history.js';
import type { ServiceMetrics } from './metrics.js';
import { runEnded } from './service/common.js';
import { UUID } from './source-files.js';
import { ControlError, type HistoryProvider, type LiveSession, type LiveSessionPage, type Project, type ProjectTerminal, type Run, type SessionActivity, type Task } from './types.js';

const providerOf = (process: NativeProcess): HistoryProvider | null => (aiProviders.list().find((provider) => provider.history && provider.nativeProcess
  && (provider.nativeProcess.name.test(process.name) || provider.nativeProcess.command.test(process.command)))?.id as HistoryProvider | undefined) ?? null;
export interface NativeProcess { pid: number; name: string; command: string; startedAt?: string }
export interface ProcessEvidence { processes: NativeProcess[]; owners: Record<string, number[]> }
export interface LiveSessionOptions { evidence?: (paths: string[]) => Promise<ProcessEvidence> }
/** What the service knows about its own work: the state's projects, tasks, task runs and project terminals. */
export interface LiveContext { projects: Project[]; runs: Run[]; tasks: Task[]; terminals: ProjectTerminal[] }
interface ScopedLive { project: Project; pointer: HistoryPointer; item: LiveSession }
/** `external` is false for a result that only covers the service's own runs (`state(false)`). */
interface LiveCache { expires: number; external: boolean; page: LiveSessionPage; scoped: Map<string, ScopedLive>; activities: Map<string, SessionActivity> }
interface Candidate { provider: HistoryProvider; sessionId: string; processId: number; activity?: SessionActivity; cwd?: string }

/**
 * How long a scan is reused. A run or terminal of this service that starts, exits or changes its session changes the
 * cache key, so the next request scans again at once; only sessions started outside the app wait for the TTL.
 */
export const LIVE_SESSION_TTL_MS = 10_000;
/** A scan whose native discovery failed is retried sooner. */
const FAILED_SCAN_TTL_MS = 3000;

async function names(directory: string, maximum = 256): Promise<string[]> {
  const result: string[] = [];
  try { if ((await lstat(directory)).isSymbolicLink() || pathKey(await realpath(directory)) !== pathKey(directory)) return []; const handle = await opendir(directory); for await (const entry of handle) { if (entry.isFile() && !entry.isSymbolicLink()) result.push(entry.name); if (result.length >= maximum) break; } } catch { /* Optional provider metadata. */ }
  return result;
}
async function boundedJson(path: string, maximum = 64 * 1024): Promise<any> {
  let file;
  try { if ((await lstat(path)).isSymbolicLink() || pathKey(await realpath(path)) !== pathKey(path)) return null; file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); if ((await file.stat()).size > maximum) return null; return parseJsonOrNull(await file.readFile('utf8')); } catch { return null; } finally { await file?.close(); }
}

/**
 * OS ownership on Linux and macOS: no lock acquisition/removal, provider control, or process mutation. Windows asks the
 * service's long-lived DiscoveryHelper for the same evidence.
 */
export async function inspectNativeProcesses(paths: string[]): Promise<ProcessEvidence> {
  const owners: Record<string, number[]> = {};
  const processes: NativeProcess[] = [];
  if (process.platform === 'linux') {
    const handle = await opendir('/proc');
    for await (const entry of handle) {
      if (!/^\d+$/.test(entry.name) || processes.length >= 128) continue;
      try {
        const command = (await readFile(`/proc/${entry.name}/cmdline`, 'utf8')).replace(/\0/g, ' '); const name = (await readFile(`/proc/${entry.name}/comm`, 'utf8')).trim(); const proc = { pid: Number(entry.name), name, command };
        if (!providerOf(proc)) continue; processes.push(proc);
        const fds = await opendir(`/proc/${entry.name}/fd`); let count = 0;
        for await (const fd of fds) { if (++count > 1024) break; try { const path = await readlink(`/proc/${entry.name}/fd/${fd.name}`); if (paths.includes(path)) (owners[path] ??= []).push(proc.pid); } catch {} }
      } catch { /* Another user's processes and processes that exited are not evidence. */ }
    }
    return { processes, owners };
  }
  const exec = promisify(execFile); const result = await exec('ps', ['-ax', '-o', 'pid=,comm=,args='], { timeout: 5000, maxBuffer: 2 * 1024 * 1024 });
  for (const line of result.stdout.split('\n')) { const match = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line); if (!match) continue; const proc = { pid: Number(match[1]), name: basename(match[2]!), command: match[3]! }; if (providerOf(proc)) processes.push(proc); }
  if (paths.length) {
    try {
      const result = await exec('lsof', ['-n', '-P', '-Fpn', '--', ...paths], { timeout: 5000, maxBuffer: 2 * 1024 * 1024 }); let pid = 0;
      for (const line of result.stdout.split('\n')) { if (line.startsWith('p')) pid = Number(line.slice(1)); else if (line.startsWith('n') && paths.includes(line.slice(1))) (owners[line.slice(1)] ??= []).push(pid); }
    } catch (error) { if (!(error as { stdout?: string }).stdout) throw error; }
  }
  return { processes, owners };
}

/**
 * Provider sessions whose process this service started and still runs: task runs and agent terminals with a PID and a
 * known session, by `provider:session` (lower case). AIWS already knows they are alive and who owns them, so they need
 * no native ownership evidence.
 */
function ownSessions({ runs, terminals }: LiveContext): Map<string, number> {
  const own = new Map<string, number>();
  for (const run of [...runs, ...terminals.filter((terminal) => terminal.terminalKind === 'agent')]) {
    const sessionId = run.sessionId ?? run.historyResume?.sessionId;
    if (run.pid && sessionId && !runEnded(run) && executionBackends.capabilities(run.executionMode).host && aiProviders.isHistoryProvider(run.provider)) own.set(`${run.provider}:${sessionId.toLowerCase()}`, run.pid);
  }
  return own;
}

/** Live external sessions remain ephemeral read-only views of original provider records. */
export class LiveSessions {
  private cache: LiveCache | undefined;
  private pending: Promise<LiveCache> | undefined;
  private cacheKey = '';
  private pendingKey = '';
  private pendingExternal = false;
  private bindings = new Map<string, HistoryPointer>();
  private helper: DiscoveryHelper | undefined;
  private closed = false;
  constructor(private history: SessionHistory, private options: LiveSessionOptions = {}, private context: () => LiveContext, private metrics?: ServiceMetrics) {}
  invalidate(): void { this.cache = undefined; }
  /** Stops the Windows discovery helper with the service. */
  close(): void { this.closed = true; this.helper?.close(); this.helper = undefined; }
  /** `external` false: only the service's own runs (their provider session names and execution details), without the machine-wide scan. */
  async state(external = true): Promise<LiveSessionPage> {
    const { items, managedTitles, warnings } = (await this.load(external)).page;
    return { items: items.map(item => ({ ...item })), managedTitles: { ...managedTitles }, warnings: [...warnings] };
  }
  /** Everything a scan reads from the service's state, so a change to any of it scans again. */
  private key({ projects, runs, tasks, terminals }: LiveContext): string {
    return JSON.stringify([projects.map((entry) => [entry.id, entry.repositoryPath]),
      runs.filter((entry) => !runEnded(entry)).map((entry) => [entry.id, entry.provider, entry.sessionId, entry.historyResume?.sessionId, entry.status, entry.pid, entry.executionMode, tasks.find((task) => task.id === entry.taskId)?.projectId]),
      terminals.filter((entry) => entry.terminalKind === 'agent' && !runEnded(entry)).map((entry) => [entry.id, entry.provider, entry.sessionId, entry.status, entry.pid])]);
  }
  private async load(external = true, fresh = false): Promise<LiveCache> {
    // A resume must observe ownership after the request, even if a background scan was already in flight.
    if (fresh && this.pending) await this.pending;
    const context = this.context(), key = this.key(context), covers = (scope: boolean): boolean => scope || !external;
    if (!fresh && this.cache && this.cacheKey === key && this.cache.expires > Date.now() && covers(this.cache.external)) return this.cache;
    if (this.pending) { if (this.pendingKey === key && covers(this.pendingExternal)) return this.pending; await this.pending; return this.load(external, fresh); }
    this.pendingKey = key; this.pendingExternal = external;
    const started = performance.now();
    this.pending = this.scan(context, external).then((value) => { if (external) this.metrics?.liveSessionScans.record(performance.now() - started); this.cacheKey = key; this.cache = value; return value; }).finally(() => { this.pending = undefined; }); return this.pending;
  }
  async scope(id: string): Promise<ScopedLive> {
    if (!/^hist_[a-f0-9]{40}$/.test(id)) throw new ControlError('Invalid live session ID.');
    const found = (await this.load()).scoped.get(id);
    if (!found) throw new ControlError('This external session is no longer active. Its saved transcript remains in project Sessions.', 409); return found;
  }
  async activity(project: Project, provider: HistoryProvider, sessionId: string, { fresh = false } = {}): Promise<SessionActivity | null> {
    const state = await this.load(true, fresh); let cwd: string; try { cwd = await realpath(project.repositoryPath); } catch { return null; } return state.activities.get(`${provider}:${sessionId}:${pathKey(cwd)}`) ?? null;
  }
  private evidence(paths: string[]): Promise<ProcessEvidence> {
    if (this.options.evidence) return this.options.evidence(paths);
    if (process.platform !== 'win32') return inspectNativeProcesses(paths);
    if (this.closed) return Promise.reject(new Error('Native process discovery stopped with the service.'));
    return (this.helper ??= new DiscoveryHelper(this.metrics)).inspect(paths);
  }
  private async scan(context: LiveContext, external: boolean): Promise<LiveCache> {
    const { projects, runs, tasks } = context;
    const warnings: string[] = [], items: LiveSession[] = [], scoped = new Map<string, ScopedLive>(), managedTitles: Record<string, string> = {}, activities = new Map<string, SessionActivity>();
    const managed = new Map<string, Run>();
    for (const run of runs.filter((entry) => !runEnded(entry) && aiProviders.isHistoryProvider(entry.provider))) {
      const task = tasks.find((entry) => entry.id === run.taskId); const project = projects.find((entry) => entry.id === task?.projectId); if (!project) continue;
      try {
        let pointer = this.bindings.get(run.id);
        const uuid = run.sessionId ?? run.historyResume?.sessionId;
        if (!pointer && uuid) pointer = await this.history.findSession(project, run.provider as HistoryProvider, uuid) ?? undefined;
        if (!pointer && run.terminalMode === 'pty' && run.inputDirectory) pointer = (await this.history.findBootstrap(project, run.provider as HistoryProvider, join(run.inputDirectory, 'prompt.md'), run.startedAt)).pointer ?? undefined;
        if (pointer) {
          this.bindings.set(run.id, pointer);
          const info = await this.history.executionInfo(pointer);
          // Git context captured at launch belongs to this run, even if the user switches branches later.
          if (run.executionInfo?.worktreePath) delete info.branch;
          run.executionInfo = { ...run.executionInfo, ...info };
          managed.set(`${run.provider}:${pointer.session.sessionId}:${pathKey(pointer.session.cwd)}`, run);
          managedTitles[run.id] = await this.history.canonicalTitle(pointer);
        }
        else if (uuid) managed.set(`${run.provider}:${uuid}:${pathKey(await realpath(project.repositoryPath))}`, run);
      } catch { /* Never guess a managed terminal's provider identity. */ }
    }
    if (this.bindings.size) {
      const active = new Set(runs.filter(run => !runEnded(run)).map(run => run.id));
      for (const id of this.bindings.keys()) if (!active.has(id)) this.bindings.delete(id);
    }
    if (!external) return { expires: Date.now() + LIVE_SESSION_TTL_MS, external, page: { items, managedTitles, warnings }, scoped, activities };

    // Ownership evidence: Codex holds a lock file per open thread, Claude Code registers its PID per session.
    const own = ownSessions(context), ownPid = (provider: HistoryProvider, sessionId: string): number | undefined => own.get(`${provider}:${sessionId.toLowerCase()}`);
    const lockDirectory = join(this.history.home('codex'), 'thread-writer-locks');
    const paths = (await names(lockDirectory)).filter((name) => UUID.test(name.replace(/\.lock$/, '')) && name.endsWith('.lock')).map((name) => join(lockDirectory, name));
    const claudeDirectory = join(this.history.home('claude'), 'sessions'), registries: any[] = [];
    for (const name of await names(claudeDirectory)) {
      if (!/^\d+\.json$/.test(name)) continue; const meta = await boundedJson(join(claudeDirectory, name));
      if (meta?.pid === Number(name.slice(0, -5)) && typeof meta.sessionId === 'string' && UUID.test(meta.sessionId) && typeof meta.cwd === 'string') registries.push(meta);
    }
    // A registry explains its session only when it is the session's only one: a stale file of an earlier process could name it too.
    const registered = new Map<string, number>(); for (const meta of registries) registered.set(meta.sessionId.toLowerCase(), (registered.get(meta.sessionId.toLowerCase()) ?? 0) + 1);
    const ownRegistry = (meta: any): boolean => ownPid('claude', meta.sessionId) !== undefined && registered.get(meta.sessionId.toLowerCase()) === 1;
    const unexplained = paths.filter((path) => ownPid('codex', basename(path, '.lock')) === undefined);
    let evidence: ProcessEvidence = { processes: [], owners: {} };
    if (unexplained.length || registries.some((meta) => !ownRegistry(meta))) {
      const started = performance.now(), asked = (): void => this.metrics?.liveSessionDiscovery.record(performance.now() - started);
      try { evidence = await this.evidence(unexplained); asked(); } catch (error) {
        // A refusal during the helper's backoff asked nobody, so it is no discovery.
        if (!(error instanceof DiscoveryBackoffError)) asked();
        return { expires: Date.now() + FAILED_SCAN_TTL_MS, external, page: { items, managedTitles, warnings: ['Native process ownership could not be inspected on this host. External sessions are not inferred from file timestamps.'] }, scoped, activities };
      }
    }
    const processes = new Map(evidence.processes.filter((entry) => Number.isSafeInteger(entry.pid) && entry.pid > 0 && providerOf(entry)).map((entry) => [entry.pid, entry]));
    const candidates: Candidate[] = [];
    for (const path of paths) {
      const sessionId = basename(path, '.lock'), pid = ownPid('codex', sessionId);
      if (pid !== undefined) { candidates.push({ provider: 'codex', sessionId, processId: pid }); continue; }
      for (const owner of evidence.owners[path] ?? []) { const proc = processes.get(owner); if (proc && providerOf(proc) === 'codex') candidates.push({ provider: 'codex', sessionId, processId: proc.pid }); }
    }
    for (const meta of registries) {
      const activity: SessionActivity = ['working', 'running', 'busy'].includes(meta.status) ? 'working' : meta.status === 'waiting' ? 'waiting' : meta.status === 'idle' ? 'idle' : 'unknown';
      if (ownRegistry(meta)) { candidates.push({ provider: 'claude', sessionId: meta.sessionId, processId: meta.pid, cwd: meta.cwd, activity }); continue; }
      const proc = processes.get(meta.pid); if (!proc || providerOf(proc) !== 'claude') continue;
      // Provider process identity prevents a stale PID registry from matching a reused PID.
      const started = proc.startedAt ? Date.parse(proc.startedAt) : NaN;
      const recorded = typeof meta.procStart === 'string' && /^\d+$/.test(meta.procStart) ? Number((BigInt(meta.procStart) - 116444736000000000n) / 10000n) : meta.startedAt;
      if (Number.isFinite(started) && (!Number.isFinite(recorded) || Math.abs(started - recorded) > 2000)) continue;
      candidates.push({ provider: 'claude', sessionId: meta.sessionId, processId: proc.pid, cwd: meta.cwd, activity });
    }
    const sources = await this.history.discover(candidates);
    const projectPaths = new Map<string, Project>(); for (const project of projects) { try { projectPaths.set(pathKey(await realpath(project.repositoryPath)), project); } catch {} }
    for (const pointer of sources) {
      const source = pointer.session; const candidate = candidates.find((entry) => entry.provider === source.provider && entry.sessionId === source.sessionId); if (!candidate) continue;
      if (candidate.cwd) { try { if (pathKey(await realpath(candidate.cwd)) !== pathKey(source.cwd)) continue; } catch { continue; } }
      const activity = candidate.activity ?? pointer.activity; activities.set(`${source.provider}:${source.sessionId}:${pathKey(source.cwd)}`, activity);
      if (managed.has(`${source.provider}:${source.sessionId}:${pathKey(source.cwd)}`) || scoped.has(source.id)) continue;
      const registered = projectPaths.get(pathKey(source.cwd));
      const project: Project = registered ?? { id: `external_${source.id.slice(5)}`, name: basename(source.cwd), description: '', repositoryPath: source.cwd, connection: null, createdAt: source.createdAt, updatedAt: source.updatedAt };
      const item: LiveSession = { ...source, canResume: false, projectId: registered?.id ?? null, projectName: project.name, processId: candidate.processId, active: true, activity, external: true, readOnly: true };
      items.push(item); scoped.set(item.id, { project, pointer, item });
    }
    items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { expires: Date.now() + LIVE_SESSION_TTL_MS, external, page: { items, managedTitles, warnings }, scoped, activities };
  }
}

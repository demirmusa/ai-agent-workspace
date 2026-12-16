import { spawn, type ChildProcess } from 'node:child_process';
import { packageResource } from '../shared/core/assets.js';
import { parseJsonOrNull } from '../shared/core/json.js';
import type { ProcessEvidence } from './live-sessions.js';
import type { ServiceMetrics } from './metrics.js';
import { superviseProcess, type Supervision } from './process-supervisor.js';

/** How long one request may take, a cold start of the helper included. On a timeout the helper is killed and the next request starts another. */
export const DISCOVERY_TIMEOUT_MS = 8000;
/**
 * A helper without requests for this long ends, so its memory (about 70 MB for PowerShell) is only held while something
 * looks at live sessions. An open Sessions page asks about every 10 seconds and keeps it running.
 */
export const HELPER_IDLE_MS = 120_000;
/**
 * A helper that fails before its first answer (PowerShell missing or blocked, the C# not compiling) waits this long
 * before the next start, doubling with each further such failure up to HELPER_BACKOFF_MAX_MS; a good answer resets it.
 */
export const HELPER_BACKOFF_MS = 5000;
export const HELPER_BACKOFF_MAX_MS = 300_000;
/** Output this long without a line break is not an answer. */
const MAXIMUM_LINE = 2 * 1024 * 1024;

export interface HelperCommand { executable: string; args: string[] }
/** Windows PowerShell running assets/discover-sessions-windows.ps1. */
export async function windowsDiscoveryCommand(): Promise<HelperCommand> {
  return { executable: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', await packageResource('assets', 'discover-sessions-windows.ps1')] };
}

export interface HelperOptions { command?: () => Promise<HelperCommand>; timeoutMs?: number; idleMs?: number; backoffMs?: number; maxBackoffMs?: number }
/** A request refused at once, without starting a helper, while the helper waits out its backoff. Its message is the last failure's. */
export class DiscoveryBackoffError extends Error {}

interface Waiting { resolve(evidence: ProcessEvidence): void; reject(error: Error): void; timer: NodeJS.Timeout }

/**
 * The service's long-lived native discovery helper on Windows and the one owner of its protocol. Starting PowerShell and
 * compiling the script's C# takes about a second, so the helper starts once, on the first request, and then answers each
 * request in tens of milliseconds:
 *
 * - a request is one line of UTF-8 JSON on its stdin, `{"paths":[...]}`;
 * - the answer is one line on its stdout, `{"processes":[...],"owners":{...}}` (ProcessEvidence) or `{"error":"..."}`.
 *
 * Requests run one at a time. An error answer fails only its request. A malformed answer, a timeout or an exit ends the
 * helper and fails the request waiting for it; the next request starts a new helper, as it does after the helper sat idle.
 * When helpers keep failing before their first answer, starts back off: until the backoff passes, requests fail at once
 * with DiscoveryBackoffError instead of starting PowerShell again.
 * The service's watchdog (process-supervisor.ts) kills the helper if the service dies, and the helper also ends by itself when its stdin closes.
 */
export class DiscoveryHelper {
  private child: ChildProcess | undefined;
  private supervision: Supervision | undefined;
  private waiting: Waiting | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private output = '';
  private errors = '';
  private idle: NodeJS.Timeout | undefined;
  private closed = false;
  /** Whether the current helper gave a well-formed answer. */
  private answered = false;
  /** Helpers in a row that failed before their first answer, the last such failure, and when the next start is allowed. */
  private failures = 0;
  private lastFailure: Error | undefined;
  private retryAt = 0;
  private readonly command: () => Promise<HelperCommand>;
  private readonly timeoutMs: number;
  private readonly idleMs: number;
  private readonly backoffMs: number;
  private readonly maxBackoffMs: number;
  constructor(private readonly metrics?: ServiceMetrics, options: HelperOptions = {}) {
    this.command = options.command ?? windowsDiscoveryCommand;
    this.timeoutMs = options.timeoutMs ?? DISCOVERY_TIMEOUT_MS;
    this.idleMs = options.idleMs ?? HELPER_IDLE_MS;
    this.backoffMs = options.backoffMs ?? HELPER_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? HELPER_BACKOFF_MAX_MS;
  }

  /** The running helper's process ID; undefined until the first request and after it ended. */
  get pid(): number | undefined { return this.child?.pid; }

  inspect(paths: string[]): Promise<ProcessEvidence> {
    const answer = this.queue.then(() => this.request(paths));
    this.queue = answer.catch(() => undefined).finally(() => this.rest());
    return answer;
  }

  /** Ends the helper for good; requests made later fail. */
  close(): void {
    this.closed = true;
    this.stop(new Error('Native process discovery stopped with the service.'), false);
  }

  /** After a request: the helper ends unless another request comes within the idle time. */
  private rest(): void {
    clearTimeout(this.idle); this.idle = undefined;
    if (this.child) { this.idle = setTimeout(() => this.stop(new Error('Native process discovery was idle.'), false), this.idleMs); this.idle.unref(); }
  }

  private async request(paths: string[]): Promise<ProcessEvidence> {
    clearTimeout(this.idle); this.idle = undefined;
    let child = this.child;
    if (!child) {
      if (Date.now() < this.retryAt) throw new DiscoveryBackoffError(this.lastFailure!.message);
      try { child = await this.start(); } catch (error) { this.failed(error as Error); throw error; }
    }
    return new Promise<ProcessEvidence>((resolve, reject) => {
      const timer = setTimeout(() => this.stop(new Error('Native process discovery timed out.')), this.timeoutMs); timer.unref();
      this.waiting = { resolve, reject, timer };
      child.stdin!.write(`${JSON.stringify({ paths })}\n`);
    });
  }

  private async start(): Promise<ChildProcess> {
    const { executable, args } = await this.command();
    if (this.closed) throw new Error('Native process discovery stopped with the service.');
    const child = spawn(executable, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child; this.output = ''; this.errors = ''; this.answered = false;
    if (this.metrics) this.metrics.liveSessionHelperStarts++;
    this.supervision = child.pid ? superviseProcess(child.pid) : undefined;
    child.stdout!.setEncoding('utf8'); child.stdout!.on('data', (chunk: string) => { if (this.child === child) this.read(chunk); });
    child.stderr!.setEncoding('utf8'); child.stderr!.on('data', (chunk: string) => { if (this.child === child) this.errors = (this.errors + chunk).slice(-2000); });
    child.stdin!.on('error', () => { /* A helper that exits reports through 'close'. */ });
    child.once('error', (error) => { if (this.child === child) this.stop(error); });
    child.once('close', () => { if (this.child === child) this.stop(new Error(this.errors.trim() || 'Native process discovery is unavailable.')); });
    return child;
  }

  private read(chunk: string): void {
    this.output += chunk;
    for (let end = this.output.indexOf('\n'); end >= 0 && this.child; end = this.output.indexOf('\n')) {
      // trim() also drops a byte order mark in front of the first answer.
      const line = this.output.slice(0, end).trim(); this.output = this.output.slice(end + 1);
      if (line) this.answer(line);
    }
    if (this.output.length > MAXIMUM_LINE) this.stop(new Error('Native process discovery returned a malformed answer.'));
  }

  private answer(line: string): void {
    const value = parseJsonOrNull(line) as { error?: unknown; processes?: unknown; owners?: unknown } | null;
    const error = this.waiting && typeof value?.error === 'string';
    const evidence = this.waiting && Array.isArray(value?.processes) && value.owners && typeof value.owners === 'object' && !Array.isArray(value.owners);
    // Text that is no answer, or an answer nobody asked for: the two sides are out of step.
    if (!error && !evidence) { this.stop(new Error('Native process discovery returned a malformed answer.')); return; }
    // The helper works, an error answer included: the next failure restarts it at once.
    this.answered = true; this.failures = 0; this.retryAt = 0;
    if (error) this.settle()!.reject(new Error(value!.error as string));
    else this.settle()!.resolve(value as ProcessEvidence);
  }

  /** A helper failed before its first answer: the next start waits, longer with each such failure in a row. */
  private failed(error: Error): void {
    if (this.closed) return;
    this.failures++; this.lastFailure = error;
    this.retryAt = Date.now() + Math.min(this.backoffMs * 2 ** (this.failures - 1), this.maxBackoffMs);
  }

  private settle(): Waiting | undefined {
    const waiting = this.waiting; this.waiting = undefined;
    if (waiting) clearTimeout(waiting.timer);
    return waiting;
  }

  /** Ends the current helper and fails the request waiting for it. `failure` false: an idle or service stop, no backoff. */
  private stop(error: Error, failure = true): void {
    const child = this.child; this.child = undefined; this.output = '';
    if (child && failure && !this.answered) this.failed(error);
    clearTimeout(this.idle); this.idle = undefined;
    this.supervision?.release(); this.supervision = undefined;
    if (child && child.exitCode === null && child.signalCode === null) { child.stdin?.end(); child.kill(); }
    this.settle()?.reject(error);
  }
}

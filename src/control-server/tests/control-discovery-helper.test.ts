import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { startControlServer } from '../server.js';
import type { MetricsReport } from '../metrics.js';
import { DiscoveryBackoffError, DiscoveryHelper, windowsDiscoveryCommand, type HelperCommand, type HelperOptions } from '../discovery-helper.js';
import { ServiceMetrics } from '../metrics.js';

const roots: string[] = [], helpers: DiscoveryHelper[] = [], metrics: ServiceMetrics[] = [], handles: number[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const helper of helpers.splice(0)) helper.close();
  for (const item of metrics.splice(0)) item.close();
  for (const handle of handles.splice(0)) closeSync(handle);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const temp = (): string => { const root = mkdtempSync(join(tmpdir(), 'aiws-discovery-')); roots.push(root); return root; };
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** Waits up to 10 s for the process to end; counts real timer turns, so it also works while the test holds the clock. */
async function exited(pid: number): Promise<boolean> {
  for (let tries = 0; tries < 400; tries++, await new Promise((resolve) => setTimeout(resolve, 25))) if (!alive(pid)) return true;
  return false;
}

/**
 * A stand-in for the PowerShell script that speaks the same protocol. Each answer names the process that gave it; a path
 * picks a misbehaviour: an answer in two pieces, an error answer, a malformed answer, no answer, or an exit. Started with
 * `exit-on-start`, it exits before reading anything, like PowerShell that cannot compile the script.
 */
const FAKE = String.raw`
if (process.argv[2] === 'exit-on-start') { process.stderr.write('cannot start'); process.exit(1); }
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
  for (let end = input.indexOf('\n'); end >= 0; end = input.indexOf('\n')) {
    const { paths } = JSON.parse(input.slice(0, end)); input = input.slice(end + 1);
    const answer = JSON.stringify({ processes: [{ pid: process.pid, name: 'codex.exe', command: 'codex', startedAt: '2026-12-16T00:00:00.000Z' }], owners: Object.fromEntries(paths.map((path) => [path, [process.pid]])) }) + '\n';
    if (paths.includes('split')) { process.stdout.write('\uFEFF' + answer.slice(0, 20)); setTimeout(() => process.stdout.write(answer.slice(20)), 50); }
    else if (paths.includes('error')) process.stdout.write('{"error":"Access is denied."}\n');
    else if (paths.includes('malformed')) process.stdout.write('WARNING: not an answer\n');
    else if (paths.includes('hang')) {}
    else if (paths.includes('exit')) { process.stderr.write('helper crashed'); process.exit(3); }
    else process.stdout.write(answer);
  }
});
`;
/** `broken` returning true makes the next helper exit on start. */
function fake(options: Omit<HelperOptions, 'command'> = {}, broken = (): boolean => false): { helper: DiscoveryHelper; metrics: ServiceMetrics } {
  const script = join(temp(), 'fake-helper.cjs'); writeFileSync(script, FAKE);
  const recorder = new ServiceMetrics(); metrics.push(recorder);
  const command = async (): Promise<HelperCommand> => ({ executable: process.execPath, args: broken() ? [script, 'exit-on-start'] : [script] });
  const helper = new DiscoveryHelper(recorder, { ...options, command }); helpers.push(helper);
  return { helper, metrics: recorder };
}
const answeredBy = (evidence: { processes: Array<{ pid: number }> }): number => evidence.processes[0]!.pid;

describe('native discovery helper protocol', () => {
  it('answers one JSON line per request from one long-lived process, in order and across split chunks', async () => {
    const { helper, metrics } = fake();
    expect(helper.pid).toBeUndefined();
    const first = await helper.inspect(['C:\\locks\\a.lock']), pid = answeredBy(first);
    expect(first.owners).toEqual({ 'C:\\locks\\a.lock': [pid] });
    expect(helper.pid).toBe(pid);
    // Requests made at once are queued; each gets its own answer.
    const paths = ['one', 'two', 'C:\\çalışma\\şöyle.lock'], answers = await Promise.all(paths.map((path) => helper.inspect([path])));
    expect(answers.map((answer) => Object.keys(answer.owners))).toEqual(paths.map((path) => [path]));
    // An answer that arrives in two pieces, the first starting with a byte order mark.
    expect((await helper.inspect(['split'])).owners).toEqual({ split: [pid] });
    expect(answers.every((answer) => answeredBy(answer) === pid)).toBe(true);
    expect(metrics.liveSessionHelperStarts).toBe(1);
  });

  it('fails only the request an error answer belongs to', async () => {
    const { helper, metrics } = fake();
    const pid = answeredBy(await helper.inspect([]));
    await expect(helper.inspect(['error'])).rejects.toThrow('Access is denied.');
    expect(answeredBy(await helper.inspect([]))).toBe(pid);
    expect(metrics.liveSessionHelperStarts).toBe(1);
  });

  it('ends the helper on a malformed answer and starts a new one for the next request', async () => {
    const { helper, metrics } = fake();
    const pid = answeredBy(await helper.inspect([]));
    await expect(helper.inspect(['malformed'])).rejects.toThrow('malformed answer');
    expect(await exited(pid)).toBe(true);
    const next = answeredBy(await helper.inspect(['C:\\locks\\b.lock']));
    expect(next).not.toBe(pid);
    expect(metrics.liveSessionHelperStarts).toBe(2);
  });

  it('kills a helper that does not answer in time and starts a new one for the next request', async () => {
    const { helper, metrics } = fake({ timeoutMs: 400 });
    const pid = answeredBy(await helper.inspect([])), started = Date.now();
    await expect(helper.inspect(['hang'])).rejects.toThrow('Native process discovery timed out.');
    expect(Date.now() - started).toBeGreaterThanOrEqual(350);
    expect(await exited(pid)).toBe(true);
    expect(answeredBy(await helper.inspect([]))).not.toBe(pid);
    expect(metrics.liveSessionHelperStarts).toBe(2);
  });

  it('fails the waiting request with the error output of a helper that exits, then starts again', async () => {
    const { helper, metrics } = fake();
    const pid = answeredBy(await helper.inspect([]));
    await expect(helper.inspect(['exit'])).rejects.toThrow('helper crashed');
    expect(helper.pid).toBeUndefined();
    expect(answeredBy(await helper.inspect([]))).not.toBe(pid);
    expect(metrics.liveSessionHelperStarts).toBe(2);
  });

  it('ends a helper that sat idle and starts a new one for the next request', async () => {
    const { helper, metrics } = fake({ idleMs: 300 });
    const pid = answeredBy(await helper.inspect([]));
    // Requests closer together than the idle time keep the same helper.
    for (let index = 0; index < 3; index++) { await new Promise((resolve) => setTimeout(resolve, 100)); expect(answeredBy(await helper.inspect([]))).toBe(pid); }
    expect(await exited(pid)).toBe(true);
    expect(helper.pid).toBeUndefined();
    expect(answeredBy(await helper.inspect([]))).not.toBe(pid);
    expect(metrics.liveSessionHelperStarts).toBe(2);
  });

  it('backs off starting helpers that fail before their first answer, and starts at once again after a good answer', async () => {
    // The test holds the clock the backoff reads, so a slow helper start on a loaded machine cannot shift the schedule.
    vi.useFakeTimers({ toFake: ['Date'] });
    const wait = (ms: number): void => { vi.setSystemTime(Date.now() + ms); };
    let broken = true;
    const { helper, metrics } = fake({ backoffMs: 100, maxBackoffMs: 400 }, () => broken);
    const begin = Date.now();
    await expect(helper.inspect([])).rejects.toThrow('cannot start');
    expect(metrics.liveSessionHelperStarts).toBe(1);
    // During the backoff a request fails at once with the last failure, without starting a helper.
    const refused = helper.inspect([]);
    await expect(refused).rejects.toBeInstanceOf(DiscoveryBackoffError);
    await expect(refused).rejects.toThrow('cannot start');
    expect(metrics.liveSessionHelperStarts).toBe(1);
    // Asked every 20 ms for 1.6 s (80 requests), the starts follow the backoff (100, 200, 400, then 400 ms at the cap), not the requests.
    const startedAt: number[] = [];
    for (let request = 0; request < 80; request++) {
      const starts = metrics.liveSessionHelperStarts;
      await helper.inspect([]).catch(() => undefined);
      if (metrics.liveSessionHelperStarts > starts) startedAt.push(Date.now() - begin);
      wait(20);
    }
    expect(startedAt).toEqual([100, 300, 700, 1100, 1500]);
    // It recovers: once the backoff passes, a working helper starts and answers.
    broken = false; wait(450);
    const starts = metrics.liveSessionHelperStarts, pid = answeredBy(await helper.inspect([]));
    expect(metrics.liveSessionHelperStarts).toBe(starts + 1);
    // That good answer reset the backoff: a helper that exits after answering is replaced at once, and when the new one
    // fails before answering, the wait is the first step again, not the cap.
    broken = true;
    await expect(helper.inspect(['exit'])).rejects.toThrow('helper crashed');
    expect(await exited(pid)).toBe(true);
    await expect(helper.inspect([])).rejects.toThrow('cannot start');
    expect(metrics.liveSessionHelperStarts).toBe(starts + 2);
    broken = false; wait(90);
    await expect(helper.inspect([])).rejects.toBeInstanceOf(DiscoveryBackoffError);
    wait(10);
    expect(answeredBy(await helper.inspect([]))).not.toBe(pid);
    expect(metrics.liveSessionHelperStarts).toBe(starts + 3);
  });

  it('stops with the service: the helper ends and later requests fail without starting another', async () => {
    const { helper, metrics } = fake();
    const pid = answeredBy(await helper.inspect([]));
    helper.close();
    expect(await exited(pid)).toBe(true);
    await expect(helper.inspect([])).rejects.toThrow('stopped with the service');
    expect(metrics.liveSessionHelperStarts).toBe(1);
  });

  it.skipIf(process.platform !== 'win32')('runs the real Windows script: one PowerShell answers every request with the holders of each file', async () => {
    const root = temp(), folder = join(root, 'çalışma'); mkdirSync(folder);
    const held = join(folder, 'şöyle.lock'), free = join(folder, 'free.lock');
    writeFileSync(held, ''); writeFileSync(free, ''); handles.push(openSync(held, 'r'));
    const recorder = new ServiceMetrics(); metrics.push(recorder);
    const helper = new DiscoveryHelper(recorder, { command: windowsDiscoveryCommand }); helpers.push(helper);
    const first = await helper.inspect([held, free, join(folder, 'missing.lock')]), pid = helper.pid!;
    expect(first.owners).toEqual({ [held]: [process.pid], [free]: [], [join(folder, 'missing.lock')]: [] });
    expect(Array.isArray(first.processes)).toBe(true);
    for (const item of first.processes) expect(item).toMatchObject({ pid: expect.any(Number), name: expect.stringMatching(/^(codex|claude|node)\.exe$/i) });
    const started = performance.now(), second = await helper.inspect([free]);
    expect(second.owners).toEqual({ [free]: [] });
    // Warm: no PowerShell start and no compile.
    expect(performance.now() - started).toBeLessThan(2000);
    expect(helper.pid).toBe(pid);
    expect(recorder.liveSessionHelperStarts).toBe(1);
    helper.close();
    expect(await exited(pid)).toBe(true);
  }, 30_000);

  it.skipIf(process.platform !== 'win32')('belongs to the service: scans share one helper, and closing the service ends it', async () => {
    const root = temp(), locks = join(root, 'codex', 'thread-writer-locks'); mkdirSync(locks, { recursive: true });
    // A lock file nothing of AIWS explains, so the scan asks the helper who holds it.
    writeFileSync(join(locks, `${randomUUID()}.lock`), '');
    const server = await startControlServer({ host: '127.0.0.1', port: 0, dataDir: join(root, 'data'), history: { codexHome: join(root, 'codex'), claudeHome: join(root, 'claude') } });
    try {
      const page = await (await fetch(`${server.url}/api/live-sessions`)).json() as { items: unknown[]; warnings: string[] };
      expect(page).toEqual({ items: [], managedTitles: {}, warnings: [] });
      const pid = (server.service.liveSessions as unknown as { helper?: DiscoveryHelper }).helper?.pid;
      expect(pid).toEqual(expect.any(Number));
      server.service.liveSessions.invalidate(); await fetch(`${server.url}/api/live-sessions`);
      const report = await (await fetch(`${server.url}/api/system/metrics`)).json() as MetricsReport;
      expect(report.liveSessionHelperStarts).toBe(1);
      expect(report.liveSessionDiscovery.count).toBe(2);
      await server.close();
      expect(await exited(pid!)).toBe(true);
    } finally { await server.close().catch(() => undefined); }
  }, 30_000);
});

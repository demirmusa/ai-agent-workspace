import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startControlServer, type RunningControlServer } from '../server.js';
import { ControlService } from '../service.js';
import { ControlStore } from '../store.js';
import { METRICS_WINDOW_MS, RollingCounter, RollingTimings, ServiceMetrics, type MetricsReport, type TimingSummary } from '../metrics.js';
import { StateBroadcaster } from '../service/broadcaster.js';
import type { Run } from '../types.js';

const roots: string[] = [], servers: RunningControlServer[] = [], services: ControlService[] = [], metrics: ServiceMetrics[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const item of metrics.splice(0)) item.close();
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(services.splice(0).map((service) => service.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
function temp(): string { const root = mkdtempSync(join(tmpdir(), 'aiws-metrics-')); roots.push(root); return root; }
async function boot(token?: string): Promise<RunningControlServer> {
  const server = await startControlServer({ host: '127.0.0.1', port: 0, dataDir: join(temp(), 'data'), ...(token ? { token } : {}) }); servers.push(server);
  return server;
}
async function waitFor<T>(read: () => Promise<T> | T, predicate: (value: T) => boolean, timeout = 10_000): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await read();
    if (predicate(value) || Date.now() > deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}
const timing = expect.objectContaining({ count: expect.any(Number), perSecond: expect.any(Number), perMinute: expect.any(Number), avgMs: expect.any(Number), p50Ms: expect.any(Number), p99Ms: expect.any(Number), maxMs: expect.any(Number) }) as unknown as TimingSummary;

describe('service metrics endpoint', () => {
  it('reports event-loop delay, broadcasts, saves, terminal traffic, live-session scans and PTYs', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/system/metrics`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const report = await response.json() as MetricsReport;
    expect(report).toEqual({
      enabled: true, windowMs: METRICS_WINDOW_MS, uptimeMs: expect.any(Number), pid: process.pid,
      memory: { rssBytes: expect.any(Number), heapUsedBytes: expect.any(Number), heapTotalBytes: expect.any(Number), externalBytes: expect.any(Number), arrayBuffersBytes: expect.any(Number) },
      ptys: { terminals: 0, runs: 0, total: 0 },
      eventLoopDelay: { windowMs: expect.any(Number), resolutionMs: expect.any(Number), samples: expect.any(Number), p50Ms: expect.any(Number), p99Ms: expect.any(Number), maxMs: expect.any(Number), meanMs: expect.any(Number) },
      broadcasts: timing, statePatches: timing, saves: timing, terminalSaves: timing, liveSessionScans: timing, liveSessionDiscovery: timing,
      liveSessionHelperStarts: 0, terminalBytes: { count: 0, total: 0, perSecond: 0 },
    });
    // Only reads: the endpoint has no other methods or sub-paths.
    expect((await fetch(`${server.url}/api/system/metrics`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(404);
    expect((await fetch(`${server.url}/api/system/metrics/extra`)).status).toBe(404);
    expect((await fetch(`${server.url}/api/system`)).status).toBe(404);
  });

  it('requires the control token like every other API route', async () => {
    const server = await boot('metrics-secret');
    expect((await fetch(`${server.url}/api/system/metrics`)).status).toBe(401);
    expect((await fetch(`${server.url}/api/system/metrics`, { headers: { Authorization: 'Bearer wrong' } })).status).toBe(401);
    expect((await fetch(`${server.url}/api/system/metrics?token=metrics-secret`)).status).toBe(401);
    const response = await fetch(`${server.url}/api/system/metrics`, { headers: { Authorization: 'Bearer metrics-secret' } });
    expect(response.status).toBe(200);
    expect((await response.json() as MetricsReport).enabled).toBe(true);
  });

  it('counts broadcasts, their patches and saves after a state change', async () => {
    const server = await boot();
    const read = async (): Promise<MetricsReport> => await (await fetch(`${server.url}/api/system/metrics`)).json() as MetricsReport;
    const before = await read();
    // Patches are built only while a client listens to the event stream.
    const controller = new AbortController(), stream = await fetch(`${server.url}/api/events`, { signal: controller.signal });
    const reader = stream.body!.getReader(); await reader.read();
    try {
      expect((await fetch(`${server.url}/api/settings`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{"maxConcurrent":2}' })).status).toBe(200);
      const after = await waitFor(read, (report) => report.broadcasts.count > before.broadcasts.count && report.statePatches.count > before.statePatches.count && report.saves.count > before.saves.count);
      expect(after.broadcasts.count).toBeGreaterThan(before.broadcasts.count);
      expect(after.broadcasts.perSecond).toBeGreaterThan(0);
      expect(after.broadcasts.maxMs).toBeGreaterThanOrEqual(after.broadcasts.p99Ms);
      expect(after.statePatches.count).toBeGreaterThan(before.statePatches.count);
      expect(after.saves.count).toBeGreaterThan(before.saves.count);
      expect(after.saves.avgMs).toBeGreaterThan(0);
    } finally { controller.abort(); await reader.cancel().catch(() => {}); }
  });

  it('counts relayed terminal bytes and terminal saves', async () => {
    const recorder = new ServiceMetrics(); metrics.push(recorder);
    const store = new ControlStore(join(temp(), 'data'), recorder), broadcaster = new StateBroadcaster(store, () => {}, () => store.state, recorder);
    try {
      const run: Run = { id: 'run_metrics', taskId: 'task_metrics', status: 'running', provider: 'codex', executionMode: 'native', startedAt: new Date().toISOString(), finishedAt: null, exitCode: null, pendingCommands: [], continuation: 0, terminalMode: 'pty' };
      store.state.runs.push(run); store.save();
      const saves = recorder.saves.summary().count;
      // A run's PTY chunk is stored and relayed the way RunOutput does it.
      broadcaster.terminal(run.id, store.appendTerminal(run, 'héllo\r\n'), 'héllo\r\n');
      expect(recorder.terminalBytes.summary()).toMatchObject({ count: 1, total: Buffer.byteLength('héllo\r\n') });
      // Pending chunks alone are written by the terminal save, about a second later.
      const terminalSaves = await waitFor(() => recorder.terminalSaves.summary(), (value) => value.count > 0, 5000);
      expect(terminalSaves.count).toBe(1);
      expect(recorder.saves.summary().count).toBe(saves);
    } finally { broadcaster.close(); store.close(); }
  });

  it('counts live-session scans and their native discovery, not the requests their cache answers', async () => {
    const root = temp(), locks = join(root, 'codex', 'thread-writer-locks'); let discoveries = 0;
    // A Codex lock file nothing of AIWS explains: the scan has to ask the operating system who holds it.
    mkdirSync(locks, { recursive: true }); writeFileSync(join(locks, `${randomUUID()}.lock`), '');
    const server = await startControlServer({ host: '127.0.0.1', port: 0, dataDir: join(root, 'data'), history: { codexHome: join(root, 'codex'), claudeHome: join(root, 'claude') }, liveSessions: { evidence: async () => { discoveries++; await new Promise((resolve) => setTimeout(resolve, 20)); return { processes: [], owners: {} }; } } }); servers.push(server);
    for (let index = 0; index < 3; index++) expect((await fetch(`${server.url}/api/live-sessions`)).status).toBe(200);
    // A task console's own-runs refresh is no scan for outside sessions.
    expect((await fetch(`${server.url}/api/live-sessions?scope=managed`)).status).toBe(200);
    const report = await (await fetch(`${server.url}/api/system/metrics`)).json() as MetricsReport, scans = report.liveSessionScans;
    expect(scans.count).toBe(1);
    expect(scans.perMinute).toBeGreaterThan(0);
    expect(scans.avgMs).toBeGreaterThanOrEqual(15);
    expect(discoveries).toBe(1);
    expect(report.liveSessionDiscovery).toMatchObject({ count: 1 });
    expect(report.liveSessionDiscovery.avgMs).toBeGreaterThanOrEqual(15);
    // The injected evidence replaces the Windows helper, so no helper process starts.
    expect(report.liveSessionHelperStarts).toBe(0);
  });
});

describe('service metrics', () => {
  it('keeps one minute of timings with exact counts and percentiles', () => {
    let clock = 1_000_000;
    const timings = new RollingTimings(() => 60);
    for (let index = 1; index <= 100; index++) timings.record(index, clock);
    expect(timings.summary(clock)).toEqual({ count: 100, perSecond: 1.667, perMinute: 100, avgMs: 50.5, p50Ms: 50, p99Ms: 99, maxMs: 100 });
    clock += 30_000; timings.record(1000, clock);
    expect(timings.summary(clock)).toMatchObject({ count: 101, maxMs: 1000 });
    // Samples older than the window drop out of counts, percentiles and maxima.
    clock += 45_000;
    expect(timings.summary(clock)).toMatchObject({ count: 1, avgMs: 1000, p50Ms: 1000, maxMs: 1000 });
    clock += 60_000;
    expect(timings.summary(clock)).toEqual({ count: 0, perSecond: 0, perMinute: 0, avgMs: 0, p50Ms: 0, p99Ms: 0, maxMs: 0 });
  });

  it('sums a counter per second over the window', () => {
    const counter = new RollingCounter(() => 60);
    for (let second = 0; second < 120; second++) counter.add(600, second * 1000);
    expect(counter.summary(119_500)).toEqual({ count: 60, total: 36_000, perSecond: 600 });
  });

  it('divides rates by the time measured so far during the first minute', () => {
    const service = new ServiceMetrics(); metrics.push(service);
    service.broadcasts.record(2); service.broadcasts.record(4);
    const report = service.report({ terminals: 1, runs: 2 });
    expect(report.ptys).toEqual({ terminals: 1, runs: 2, total: 3 });
    // Two broadcasts within the first second: two per second, not two per minute.
    expect(report.broadcasts).toMatchObject({ count: 2, perSecond: 2, avgMs: 3, maxMs: 4 });
    expect(report.eventLoopDelay).toMatchObject({ resolutionMs: 10 });
  });

  it('records nothing and starts no event-loop monitor while turned off', async () => {
    vi.stubEnv('AIWS_CONTROL_METRICS', 'off');
    const service = await ControlService.open({ dataDir: join(temp(), 'data') }); services.push(service);
    expect(service.metrics.enabled).toBe(false);
    expect(service.metrics.recorder).toBeUndefined();
    service.updateSettings({ maxConcurrent: 2 }); await service.store.flush();
    const report = service.metricsReport();
    expect(report.enabled).toBe(false);
    expect(report.eventLoopDelay).toBeNull();
    expect(report.saves.count).toBe(0);
    // A store opened without metrics, as the CLI and tests do, saves as before.
    const store = new ControlStore(join(temp(), 'plain')); store.save(); store.close();
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startControlServer, type RunningControlServer } from '../../control-server/server.js';
import { WATCHDOG_MARKER } from '../../control-server/process-supervisor.js';
import { PTY_HOST_SCRIPT } from '../../control-server/pty-hosts.js';
import { LAUNCHER_ARGS_VARIABLE } from '../../control-server/windows-launch.js';
import { SERVICE_LOCK_FILE } from '../../shared/core/control-endpoint.js';
import { classifyProcesses, type ProcessAnchors, type ProcessInfo, type ProcessReport } from '../perf/processes.js';
import { compareSnapshots, renderComparison, renderSnapshot, snapshotMetrics, takeSnapshot, type PerfSnapshot } from '../perf/snapshot.js';
import { formatChange, formatValue, renderTable } from '../perf/format.js';
import { ServiceMetrics, type MetricsReport } from '../../control-server/metrics.js';

const MB = 1024 * 1024;
const roots: string[] = [], servers: RunningControlServer[] = [], plain: Server[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(plain.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const temp = (): string => { const root = mkdtempSync(join(tmpdir(), 'aiws-perf-')); roots.push(root); return root; };

const electron = 'D:\\aiws\\src\\node_modules\\electron\\dist\\electron.exe', profile = 'C:\\Users\\me\\.aiws\\control\\desktop';
const item = (pid: number, ppid: number, name: string, command: string, privateBytes: number | null = 4 * MB): ProcessInfo => ({ pid, ppid, name, command, workingSetBytes: 10 * MB, privateBytes });
const child = (pid: number, ppid: number, type: string): ProcessInfo => item(pid, ppid, 'electron.exe', `"${electron}" --type=${type} --user-data-dir="${profile}"`);
/** A desktop app with two terminals (an agent CLI through the PowerShell launcher and a user shell running this snapshot), next to other programs. */
const machine: ProcessInfo[] = [
  item(1, 0, 'explorer.exe', 'C:\\Windows\\explorer.exe'),
  item(10, 1, 'electron.exe', `"${electron}" "D:\\aiws\\src\\dist\\desktop-app\\main.js"`),
  child(11, 10, 'renderer'), child(12, 10, 'gpu-process'), child(13, 10, 'utility --utility-sub-type=network.mojom.NetworkService'), child(14, 10, 'utility --utility-sub-type=node.mojom.NodeService'),
  item(20, 14, 'node.exe', `node D:\\aiws\\src\\dist\\control-server\\${PTY_HOST_SCRIPT}`), item(21, 14, 'electron.exe', `${electron} -e "const ${WATCHDOG_MARKER}=new Map();"`),
  item(22, 20, 'OpenConsole.exe', 'OpenConsole.exe --headless'), item(23, 20, 'pwsh.exe', `pwsh.exe -NoLogo -Command "[string[]]$aiwsArgs = ConvertFrom-Json $env:${LAUNCHER_ARGS_VARIABLE}"`), item(24, 23, 'claude.exe', 'claude.exe --session-id x', 300 * MB),
  item(25, 14, 'node.exe', `node D:\\aiws\\src\\dist\\control-server\\${PTY_HOST_SCRIPT}`), item(26, 25, 'OpenConsole.exe', 'OpenConsole.exe --headless'), item(27, 25, 'powershell.exe', 'powershell.exe -NoLogo'),
  item(28, 27, 'node.exe', 'node npm-cli.js run perf:snapshot'), item(29, 28, 'cmd.exe', 'cmd.exe /d /s /c "node dist/scripts/perf-snapshot.js"'), item(30, 29, 'node.exe', 'node dist/scripts/perf-snapshot.js'), item(31, 30, 'powershell.exe', 'powershell.exe -Command Get-CimInstance Win32_Process'),
  item(32, 14, 'powershell.exe', 'powershell.exe -NoProfile -File discover-sessions-windows.ps1'), item(33, 14, 'git.exe', 'git status --porcelain'),
  item(40, 1, 'Code.exe', 'Code.exe'), item(41, 40, 'Code.exe', 'Code.exe --type=renderer --user-data-dir="C:\\Users\\me\\AppData\\Roaming\\Code"'),
  item(50, 1, 'node.exe', 'node aiws control serve --data-dir D:\\other'), item(51, 50, 'node.exe', `node ${PTY_HOST_SCRIPT}`),
];
const anchors = (value: Partial<ProcessAnchors>): ProcessAnchors => ({ servicePid: 14, profileDirectory: profile, selfPid: 30, ...value });
const counts = (report: ProcessReport, key: 'roles' | 'workload'): Record<string, number> => Object.fromEntries(report[key].map((group) => [group.name, group.count]));

describe('perf snapshot processes', () => {
  it('groups the desktop app, its service and its terminals by role and leaves out other programs and the snapshot', () => {
    const report = classifyProcesses(machine, anchors({}));
    expect(report).toMatchObject({ servicePid: 14, rootPid: 10 });
    expect(counts(report, 'roles')).toEqual({ 'electron-main': 1, 'electron-renderer': 1, 'electron-gpu': 1, 'electron-utility': 1, 'control-service': 1, 'pty-host': 2, conpty: 2, watchdog: 1, 'powershell-helper': 2 });
    expect(report.roles.map((group) => group.name)).toEqual(['electron-main', 'electron-renderer', 'electron-gpu', 'electron-utility', 'control-service', 'pty-host', 'conpty', 'watchdog', 'powershell-helper']);
    expect(report.total).toEqual({ name: 'total', count: 12, privateBytes: 48 * MB, workingSetBytes: 120 * MB });
    // Agent CLIs, user shells and Git are workload; the snapshot, npm and the shell's PowerShell lister are not measured.
    expect(counts(report, 'workload')).toEqual({ 'claude.exe': 1, 'powershell.exe': 1, 'git.exe': 1 });
    expect(report.workload[0]).toMatchObject({ name: 'claude.exe', privateBytes: 300 * MB });
    expect(report.processes.map((entry) => entry.pid).sort((a, b) => a - b)).toEqual([10, 11, 12, 13, 14, 20, 21, 22, 23, 24, 25, 26, 27, 32, 33]);
    expect(report.processes.find((entry) => entry.pid === 27)).toMatchObject({ role: 'workload', name: 'powershell.exe' });
  });

  it('finds the desktop app by its browser profile while its service is down, and nothing for another data directory', () => {
    const down = classifyProcesses(machine, anchors({ servicePid: null }));
    expect(down).toMatchObject({ servicePid: null, rootPid: 10 });
    expect(counts(down, 'roles')).toMatchObject({ 'electron-main': 1, 'electron-utility': 2 });
    expect(counts(down, 'roles')['control-service']).toBeUndefined();
    const none = classifyProcesses(machine, anchors({ servicePid: null, profileDirectory: null }));
    expect(none).toMatchObject({ rootPid: null, roles: [], workload: [], processes: [], note: 'No AIWS process of this data directory is running.' });
  });

  it('roots a service started with `aiws control serve` at the service itself', () => {
    const report = classifyProcesses(machine, anchors({ servicePid: 50 }));
    expect(report).toMatchObject({ servicePid: 50, rootPid: 50 });
    expect(counts(report, 'roles')).toEqual({ 'control-service': 1, 'pty-host': 1 });
  });

  it('reports private memory as unknown when the system does not give it', () => {
    const report = classifyProcesses(machine.map((entry) => ({ ...entry, privateBytes: null })), anchors({}));
    expect(report.total.privateBytes).toBeNull();
    expect(report.total.workingSetBytes).toBe(120 * MB);
  });
});

const noProcesses = async (): Promise<ProcessReport> => ({ servicePid: null, rootPid: null, roles: [], total: { name: 'total', count: 0, privateBytes: 0, workingSetBytes: 0 }, workload: [], processes: [] });

describe('perf snapshot service and database', () => {
  it('reads the running service\'s metrics and its database', async () => {
    const dataDir = join(temp(), 'data');
    const server = await startControlServer({ host: '127.0.0.1', port: 0, dataDir }); servers.push(server);
    const snapshot = await takeSnapshot(dataDir, noProcesses);
    expect(snapshot).toMatchObject({ version: 1, dataDirectory: dataDir, host: { platform: process.platform, node: process.version } });
    expect(snapshot.service.url).toBe(server.url);
    expect(snapshot.service.note).toBeUndefined();
    expect(snapshot.service.metrics).toMatchObject({ enabled: true, pid: process.pid, ptys: { total: 0 } });
    expect(snapshot.database?.tables.map((table) => table.name)).toContain('terminal_chunks');
    expect(snapshot.databaseNote).toBeUndefined();
    const text = renderSnapshot(snapshot);
    expect(text).toContain(`Service ${server.url}`);
    expect(text).toContain('broadcasts');
    expect(text).toContain('terminal_chunks');
  });

  it('notes a service that is down, one that predates the endpoint and one that needs a token', async () => {
    const empty = temp();
    const down = await takeSnapshot(empty, noProcesses);
    expect(down.service).toEqual({ url: null, metrics: null, note: 'The control service is not running; service metrics are skipped.' });
    expect(down.database).toBeNull();
    expect(down.databaseNote).toBe(`There is no database at ${join(empty, 'control.db')}.`);
    expect(renderSnapshot(down)).toContain('The control service is not running');

    const old = createServer((request, response) => { response.writeHead(404, { 'Content-Type': 'application/json' }); response.end('{"error":"API endpoint not found."}'); }); plain.push(old);
    await new Promise<void>((resolve) => old.listen(0, '127.0.0.1', resolve));
    const directory = temp(), url = `http://127.0.0.1:${(old.address() as { port: number }).port}`;
    writeFileSync(join(directory, SERVICE_LOCK_FILE), JSON.stringify({ pid: process.pid, id: 'old', url }));
    expect((await takeSnapshot(directory, noProcesses)).service).toEqual({ url, metrics: null, note: 'The running service is older than /api/system/metrics; restart the app on this build to collect service metrics.' });

    const dataDir = join(temp(), 'data'); mkdirSync(dataDir);
    const guarded = await startControlServer({ host: '127.0.0.1', port: 0, dataDir, token: 'perf-secret' }); servers.push(guarded);
    vi.stubEnv('AIWS_CONTROL_TOKEN', '');
    expect((await takeSnapshot(dataDir, noProcesses)).service.note).toBe('Service metrics are unavailable: Control token is required.');
    vi.stubEnv('AIWS_CONTROL_TOKEN', 'perf-secret');
    expect((await takeSnapshot(dataDir, noProcesses)).service.metrics?.enabled).toBe(true);
  });

  it('keeps the snapshot when processes cannot be listed', async () => {
    const snapshot = await takeSnapshot(temp(), () => Promise.reject(new Error('no ps here')));
    expect(snapshot.processes).toMatchObject({ rootPid: null, processes: [], note: 'Processes could not be listed: no ps here' });
  });
});

describe('perf snapshot comparison', () => {
  const snapshot = (memory: number, freePages: number, extra: Array<{ name: string; count: number }> = []): PerfSnapshot => ({
    version: 1, takenAt: `2026-12-1${freePages}T00:00:00.000Z`, durationMs: 1, dataDirectory: 'data',
    host: { platform: 'win32', release: '10', arch: 'x64', cpus: 8, cpuModel: 'cpu', totalMemoryBytes: 16 * 1024 * MB, node: 'v22.13.0' },
    processes: { servicePid: 2, rootPid: 1, roles: [{ name: 'pty-host', count: 8, privateBytes: memory, workingSetBytes: memory }, ...extra.map((group) => ({ ...group, privateBytes: MB, workingSetBytes: MB }))], total: { name: 'total', count: 8, privateBytes: memory, workingSetBytes: memory }, workload: [], processes: [] },
    database: { path: 'control.db', fileBytes: 900 * MB, walBytes: 0, pageSize: 4096, pageCount: 1000, freelistCount: freePages, freeBytes: freePages * 4096, tables: [], collections: [], replays: { count: 0, runs: 0, terminals: 0, orphaned: 0, chunks: 0, bytes: 0, largest: null } },
    service: { url: null, metrics: null, note: 'The control service is not running; service metrics are skipped.' },
  });

  it('pairs every metric of two snapshots, including ones only one of them has', () => {
    const before = snapshot(320 * MB, 5, [{ name: 'watchdog', count: 8 }]), after = snapshot(160 * MB, 1);
    const rows = compareSnapshots(before, after);
    expect(rows.find((row) => row.label === 'pty-host private')).toEqual({ section: 'processes', label: 'pty-host private', unit: 'bytes', before: 320 * MB, after: 160 * MB });
    expect(rows.find((row) => row.label === 'watchdog count')).toMatchObject({ before: 8, after: null });
    expect(rows.find((row) => row.label === 'free pages')).toMatchObject({ section: 'database', before: 5, after: 1 });
    expect(snapshotMetrics(after).some((metric) => metric.section === 'service')).toBe(false);
    const text = renderComparison(before, after);
    expect(text).toContain('pty-host private');
    expect(text).toContain('-160.0 MB (-50.0%)');
    expect(text).not.toContain('pty-host count');
    expect(text).toMatch(/\d+ of \d+ metrics are unchanged\./);
  });

  it('reports the live-session discovery and helper starts, and shows them as missing for a service that predates them', () => {
    const recorder = new ServiceMetrics(); recorder.liveSessionScans.record(80); recorder.liveSessionDiscovery.record(60); recorder.liveSessionHelperStarts = 1;
    const current = recorder.report({ terminals: 0, runs: 0 }); recorder.close();
    const { liveSessionDiscovery: _timing, liveSessionHelperStarts: _starts, ...older } = current;
    const before = { ...snapshot(MB, 1), service: { url: 'http://127.0.0.1:1', metrics: older as MetricsReport } }, after = { ...snapshot(MB, 1), service: { url: 'http://127.0.0.1:1', metrics: current } };
    const rows = compareSnapshots(before, after);
    expect(rows.find((row) => row.label === 'live-session discovery rate')).toMatchObject({ unit: 'per min', before: null, after: expect.any(Number) });
    expect(rows.find((row) => row.label === 'live-session discovery avg')).toMatchObject({ before: null, after: 60 });
    expect(rows.find((row) => row.label === 'live-session helper starts')).toMatchObject({ unit: 'count', before: null, after: 1 });
    expect(renderSnapshot(after)).toMatch(/live-session discovery\s+\S+ \/min\s+60\.0 ms/);
    expect(renderSnapshot(after)).toContain('live-session helper started 1 times');
    expect(renderSnapshot(before)).toMatch(/live-session discovery\s+-\s+-/);
  });
});

describe('perf snapshot formatting', () => {
  it('formats bytes, durations, counts and rates in one way', () => {
    expect(formatValue(512, 'bytes')).toBe('512 B');
    expect(formatValue(1536, 'bytes')).toBe('1.5 KB');
    expect(formatValue(-2 * MB, 'bytes')).toBe('-2.0 MB');
    expect(formatValue(1.5 * 1024 * MB, 'bytes')).toBe('1.5 GB');
    expect(formatValue(2048, 'bytes/s')).toBe('2.0 KB/s');
    expect(formatValue(1.234, 'ms')).toBe('1.23 ms');
    expect(formatValue(15.67, 'ms')).toBe('15.7 ms');
    expect(formatValue(1_234_567, 'count')).toBe('1,234,567');
    expect(formatValue(0.5, 'per s')).toBe('0.50 /s');
    expect(formatValue(3, 'per min')).toBe('3.00 /min');
    expect(formatValue(null, 'bytes')).toBe('-');
    expect(formatChange(100, 150, 'count')).toBe('+50 (+50.0%)');
    expect(formatChange(0, 5, 'count')).toBe('+5');
    expect(formatChange(5, 5, 'count')).toBe('0');
    expect(formatChange(null, 5, 'count')).toBe('-');
  });

  it('aligns tables: names left, numbers right', () => {
    expect(renderTable(['role', 'count'], [['pty-host', '8'], ['watchdog', '12']])).toBe(['role      count', '--------  -----', 'pty-host      8', 'watchdog     12'].join('\n'));
  });
});

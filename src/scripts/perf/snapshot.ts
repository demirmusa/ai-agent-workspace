import { existsSync } from 'node:fs';
import { arch, cpus, release, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { controlRequest } from '../../cli/commands/control/client.js';
import { CONTROL_TOKEN_ENV, readServiceLock, serviceDataDir } from '../../shared/core/control-endpoint.js';
import { defaultControlDataDir, pathKey } from '../../shared/core/paths.js';
import { CONTROL_DATABASE_FILE, databaseStatistics, type DatabaseStatistics } from '../../control-server/store.js';
import type { MetricsReport, TimingSummary } from '../../control-server/metrics.js';
import { desktopProfileDir } from '../../desktop-app/user-data.js';
import { emptyProcessReport, processReport, type ProcessAnchors, type ProcessGroup, type ProcessReport } from './processes.js';
import { formatChange, formatValue, renderTable, type Unit } from './format.js';

/** One measurement of an AIWS installation: its processes, its database and its service's rolling metrics. */
export interface PerfSnapshot {
  /** Format of this file; a comparison reads older and newer snapshots alike. */
  version: 1;
  takenAt: string; durationMs: number;
  host: { platform: string; release: string; arch: string; cpus: number; cpuModel: string; totalMemoryBytes: number; node: string };
  dataDirectory: string;
  processes: ProcessReport;
  database: DatabaseStatistics | null; databaseNote?: string;
  service: { url: string | null; metrics: MetricsReport | null; note?: string };
}

/** Reads the service's metrics; a service that is down, unreachable or older than the endpoint leaves a note instead. */
async function serviceMetrics(lock: { pid: number; url?: string } | undefined): Promise<PerfSnapshot['service']> {
  if (!lock?.url) return { url: null, metrics: null, note: lock ? 'The control service is starting; service metrics are skipped.' : 'The control service is not running; service metrics are skipped.' };
  try { return { url: lock.url, metrics: await controlRequest(lock.url, process.env[CONTROL_TOKEN_ENV], '/api/system/metrics') as MetricsReport }; }
  catch (error) {
    const message = (error as Error).message;
    return { url: lock.url, metrics: null, note: message === 'API endpoint not found.' ? 'The running service is older than /api/system/metrics; restart the app on this build to collect service metrics.' : `Service metrics are unavailable: ${message}` };
  }
}

/** `processes` lists the installation's processes; tests replace it. */
export async function takeSnapshot(dataDirectory = serviceDataDir(), processes: (anchors: ProcessAnchors) => Promise<ProcessReport> = processReport): Promise<PerfSnapshot> {
  const started = performance.now(), takenAt = new Date().toISOString(), lock = readServiceLock(dataDirectory);
  // The service is asked first, so the snapshot's own disk and process scans do not show in its numbers.
  const service = await serviceMetrics(lock);
  // The desktop app keeps its browser profile in the default data directory only.
  const profileDirectory = pathKey(resolve(dataDirectory)) === pathKey(resolve(defaultControlDataDir())) ? desktopProfileDir() : null;
  const listed = processes({ servicePid: lock?.pid ?? null, profileDirectory, selfPid: process.pid })
    .catch((error: Error) => emptyProcessReport(lock?.pid ?? null, `Processes could not be listed: ${error.message}`));
  // Read while PowerShell or ps lists the processes.
  const path = join(dataDirectory, CONTROL_DATABASE_FILE);
  let database: DatabaseStatistics | null = null, databaseNote: string | undefined;
  if (!existsSync(path)) databaseNote = `There is no database at ${path}.`;
  else try { database = databaseStatistics(path); } catch (error) { databaseNote = `The database could not be read: ${(error as Error).message}`; }
  const cpu = cpus(), snapshot: PerfSnapshot = {
    version: 1, takenAt, durationMs: 0,
    host: { platform: process.platform, release: release(), arch: arch(), cpus: cpu.length, cpuModel: cpu[0]?.model.trim() ?? '', totalMemoryBytes: totalmem(), node: process.version },
    dataDirectory, processes: await listed, database, ...(databaseNote ? { databaseNote } : {}), service,
  };
  snapshot.durationMs = Math.round(performance.now() - started);
  return snapshot;
}

/**
 * The service's timed operations, in report order. Live-session scans and their native discovery are rare, so they are
 * counted per minute. A snapshot of an older service may lack an operation; it shows as missing.
 */
const OPERATIONS = [['broadcasts', 'broadcasts'], ['statePatches', 'state patches'], ['saves', 'saves'], ['terminalSaves', 'terminal saves'], ['liveSessionScans', 'live-session scans'], ['liveSessionDiscovery', 'live-session discovery']] as const satisfies ReadonlyArray<readonly [keyof MetricsReport, string]>;
const PER_MINUTE: ReadonlySet<string> = new Set(['liveSessionScans', 'liveSessionDiscovery']);
const rate = (key: string, timing: TimingSummary | undefined): [number | null, Unit] => PER_MINUTE.has(key) ? [timing?.perMinute ?? null, 'per min'] : [timing?.perSecond ?? null, 'per s'];

export interface SnapshotMetric { section: 'processes' | 'database' | 'service'; label: string; unit: Unit; value: number | null }

/** Every number of a snapshot worth comparing, labelled and in report order. */
export function snapshotMetrics(snapshot: PerfSnapshot): SnapshotMetric[] {
  const metrics: SnapshotMetric[] = [];
  const add = (section: SnapshotMetric['section'], label: string, unit: Unit, value: number | null | undefined): void => { metrics.push({ section, label, unit, value: value ?? null }); };
  const group = (prefix: string, item: ProcessGroup): void => {
    add('processes', `${prefix}${item.name} count`, 'count', item.count); add('processes', `${prefix}${item.name} private`, 'bytes', item.privateBytes); add('processes', `${prefix}${item.name} working set`, 'bytes', item.workingSetBytes);
  };
  for (const item of snapshot.processes.roles) group('', item);
  group('', snapshot.processes.total);
  for (const item of snapshot.processes.workload) group('workload ', item);
  const database = snapshot.database;
  if (database) {
    add('database', 'file', 'bytes', database.fileBytes); add('database', 'WAL', 'bytes', database.walBytes);
    add('database', 'pages', 'count', database.pageCount); add('database', 'free pages', 'count', database.freelistCount); add('database', 'free', 'bytes', database.freeBytes);
    for (const table of database.tables) { add('database', `${table.name} rows`, 'count', table.rows); add('database', `${table.name} bytes`, 'bytes', table.bytes); add('database', `${table.name} index bytes`, 'bytes', table.indexBytes); }
    for (const collection of database.collections) { add('database', `records.${collection.name} rows`, 'count', collection.rows); add('database', `records.${collection.name} bytes`, 'bytes', collection.bytes); }
    const replays = database.replays;
    add('database', 'replays', 'count', replays.count); add('database', 'compressed replays', 'count', replays.compressed); add('database', 'orphaned replays', 'count', replays.orphaned); add('database', 'replay bytes', 'bytes', replays.bytes); add('database', 'largest replay', 'bytes', replays.largest?.bytes);
  }
  const service = snapshot.service.metrics;
  if (service) {
    const loop = service.eventLoopDelay;
    add('service', 'event-loop delay p50', 'ms', loop?.p50Ms); add('service', 'event-loop delay p99', 'ms', loop?.p99Ms); add('service', 'event-loop delay max', 'ms', loop?.maxMs);
    for (const [key, label] of OPERATIONS) {
      const timing = service[key] as TimingSummary | undefined, [value, unit] = rate(key, timing);
      add('service', `${label} rate`, unit, value); add('service', `${label} avg`, 'ms', timing?.avgMs); add('service', `${label} p99`, 'ms', timing?.p99Ms); add('service', `${label} max`, 'ms', timing?.maxMs);
    }
    add('service', 'live-session helper starts', 'count', service.liveSessionHelperStarts);
    add('service', 'terminal bytes relayed', 'bytes/s', service.terminalBytes.perSecond);
    add('service', 'running PTYs', 'count', service.ptys.total);
    add('service', 'service heap used', 'bytes', service.memory.heapUsedBytes); add('service', 'service RSS', 'bytes', service.memory.rssBytes);
  }
  return metrics;
}

export interface ComparisonRow extends Omit<SnapshotMetric, 'value'> { before: number | null; after: number | null }

/** The metrics of two snapshots side by side; one only the other has shows as missing on its side. */
export function compareSnapshots(before: PerfSnapshot, after: PerfSnapshot): ComparisonRow[] {
  const rows = new Map<string, ComparisonRow>(), key = (metric: SnapshotMetric): string => `${metric.section}\n${metric.label}`;
  for (const metric of snapshotMetrics(before)) rows.set(key(metric), { section: metric.section, label: metric.label, unit: metric.unit, before: metric.value, after: null });
  for (const metric of snapshotMetrics(after)) {
    const row = rows.get(key(metric));
    if (row) row.after = metric.value; else rows.set(key(metric), { section: metric.section, label: metric.label, unit: metric.unit, before: null, after: metric.value });
  }
  return [...rows.values()];
}

/** The metrics that differ between two snapshots, by section. */
export function renderComparison(before: PerfSnapshot, after: PerfSnapshot): string {
  const rows = compareSnapshots(before, after), changed = rows.filter((row) => row.before !== row.after);
  return [`Before: ${before.takenAt}   After: ${after.takenAt}`, ...(['processes', 'database', 'service'] as const).map((section) => {
    const items = changed.filter((row) => row.section === section);
    return items.length ? `\n${renderTable([section, 'before', 'after', 'change'], items.map((row) => [row.label, formatValue(row.before, row.unit), formatValue(row.after, row.unit), formatChange(row.before, row.after, row.unit)]))}` : '';
  }), `\n${rows.length - changed.length} of ${rows.length} metrics are unchanged.`].filter(Boolean).join('\n');
}

/** The short human-readable summary printed after the JSON. */
export function renderSnapshot(snapshot: PerfSnapshot): string {
  const sections: string[] = [], bytes = (value: number | null | undefined): string => formatValue(value, 'bytes'), count = (value: number | null | undefined): string => formatValue(value, 'count');
  const processes = snapshot.processes, groups = (title: string, items: ProcessGroup[]): string => renderTable([title, 'count', 'private', 'working set'], items.map((item) => [item.name, count(item.count), bytes(item.privateBytes), bytes(item.workingSetBytes)]));
  sections.push(`AIWS processes (${snapshot.host.platform}, root ${processes.rootPid ?? '-'}, service ${processes.servicePid ?? '-'})${processes.note ? `\n${processes.note}` : ''}`);
  if (processes.roles.length) sections.push(groups('role', [...processes.roles, processes.total]));
  if (processes.workload.length) sections.push(groups('running under AIWS', processes.workload));
  const database = snapshot.database;
  if (!database) sections.push(`Database\n${snapshot.databaseNote ?? '-'}`);
  else {
    const replays = database.replays, largest = replays.largest;
    sections.push(`Database ${database.path}\nfile ${bytes(database.fileBytes)}, WAL ${bytes(database.walBytes)}, free ${bytes(database.freeBytes)} (${count(database.freelistCount)} of ${count(database.pageCount)} pages)${database.autoVacuum ? `, auto_vacuum ${database.autoVacuum}` : ''}`);
    sections.push(renderTable(['table', 'rows', 'bytes', 'index bytes'], database.tables.map((table) => [table.name, count(table.rows), bytes(table.bytes), bytes(table.indexBytes)])));
    if (database.collections.length) sections.push(renderTable(['records collection', 'rows', 'bytes'], database.collections.map((collection) => [collection.name, count(collection.rows), bytes(collection.bytes)])));
    sections.push(`Terminal replays: ${count(replays.count)} (${count(replays.runs)} task runs, ${count(replays.terminals)} terminals, ${count(replays.orphaned)} orphaned), ${bytes(replays.bytes)} in ${count(replays.chunks)} chunks${replays.compressed === undefined ? '' : ` and ${count(replays.compressed)} compressed rows`}`
      + (largest ? `\nLargest replay: ${largest.id} (${largest.owner ?? 'orphaned'}), ${bytes(largest.bytes)} ${largest.chunks ? `in ${count(largest.chunks)} chunks` : 'compressed'}` : ''));
  }
  const service = snapshot.service, metrics = service.metrics;
  if (!metrics) sections.push(`Service${service.url ? ` ${service.url}` : ''}\n${service.note ?? '-'}`);
  else {
    const loop = metrics.eventLoopDelay, ms = (value: number | undefined): string => formatValue(value, 'ms');
    sections.push(`Service ${service.url} (pid ${metrics.pid}, up ${formatValue(metrics.uptimeMs / 60_000, 'count')} min)${metrics.enabled ? '' : '\nMetrics are turned off (AIWS_CONTROL_METRICS=off).'}`
      + (loop ? `\nevent-loop delay over ${formatValue(loop.windowMs / 1000, 'count')} s: p50 ${ms(loop.p50Ms)}, p99 ${ms(loop.p99Ms)}, max ${ms(loop.maxMs)} (sampled every ${loop.resolutionMs} ms)` : ''));
    sections.push(renderTable(['operation (last minute)', 'rate', 'avg', 'p99', 'max'], OPERATIONS.map(([key, label]) => {
      const timing = metrics[key] as TimingSummary | undefined, [value, unit] = rate(key, timing);
      return [label, formatValue(value, unit), ms(timing?.avgMs), ms(timing?.p99Ms), ms(timing?.maxMs)];
    })));
    sections.push(`terminal output relayed ${formatValue(metrics.terminalBytes.perSecond, 'bytes/s')}; running PTYs ${metrics.ptys.total} (${metrics.ptys.terminals} terminals, ${metrics.ptys.runs} task runs); live-session helper started ${formatValue(metrics.liveSessionHelperStarts, 'count')} times; service heap ${bytes(metrics.memory.heapUsedBytes)}, RSS ${bytes(metrics.memory.rssBytes)}`);
  }
  return sections.join('\n\n');
}

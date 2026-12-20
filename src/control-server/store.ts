import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, openSync, closeSync, unlinkSync, statSync, statfsSync, utimesSync, readdirSync, chmodSync } from 'node:fs';
import { resolve, join, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { deflateSync, inflateSync } from 'node:zlib';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { ControlSettings, ControlState, ProjectLabel, ProjectStats, Question, Run, Task } from './types.js';
import type { ServiceMetrics } from './metrics.js';
import { DEFAULT_AUDIT_RETENTION_DAYS, type AuditFilter, type AuditRecord, type AuditStorage } from './audit-log.js';
import { mergeLabels, validateLabel } from './labels.js';
import { ControlError, DEFAULT_REVIEW_SLOT, DEFAULT_TASK_MERGE_MODE } from './types.js';
import { ErrorLog } from './error-log.js';
import { runEnded } from './service/common.js';
import { replayCut, type ReplayRun } from './replay-cut.js';
import { checkingStateChanges, MissedChangeError, RECORD_COLLECTIONS, reportMissedChange, StateChanges, type StateChange } from './state-changes.js';
import { liveRecords } from './service/state-view.js';
import { defaultControlDataDir } from '../shared/core/paths.js';
import { processAlive, SERVICE_LOCK_FILE, SERVICE_LOCK_STALE_MS } from '../shared/core/control-endpoint.js';
import { DEFAULT_WORKER_IMAGE, DEFAULT_WORKER_RESOURCES } from './execution-backends/worker.js';
import { transaction } from './db/records.js';
import { backupDatabase, BACKUP_RESERVE, MB, megabytes, writeAtomically } from './db/backup.js';
import { openRepositories, type Repositories } from './db/repositories.js';
import { RecordPages, visibleBatches } from './db/record-pages.js';
import { runView, taskViews } from './service/state-view.js';
import { ChangeCapture, type CapturedChanges } from './db/change-capture.js';
import { ProjectStatsQuery } from './db/project-stats.js';
import { configureConnection, createSchema, ensureIndexes, SCHEMA_VERSION, TERMINAL_TABLES_SQL } from './db/schema.js';
import { REPLAY_BACKUP_AT_META, REPLAY_BACKUP_FILE_META, SETTINGS_UPGRADE_META } from './db/service-tables.js';
import { StateTables } from './db/state-tables.js';
import { WorkRecords } from './work-records.js';
import { BATCH, WorkQueries } from './db/work-queries.js';
import { StoreJournal, type RefusedEntry } from './store-journal.js';
import { backUpV1, isV1Database, migrateV1, readV1Catalog } from './db/migrate-v1.js';
import { runScriptSealer } from './run-script-memory.js';
import { emptyProviderArgs, normalizeModelPreferences, migrateProjectProviders, normalizeProviderSettings, validateProviderArgs } from './provider-args.js';

export function emptyControlState(): ControlState {
  return { schemaVersion: 1, projects: [], tasks: [], runs: [], terminals: [], questions: [], agents: [], skills: [], workflows: [], plannerMessages: [], schedules: [],
    settings: { taskMergeMode: DEFAULT_TASK_MERGE_MODE, systemEnabled: true, defaultProvider: 'codex', maxConcurrent: 3, reviewSlot: DEFAULT_REVIEW_SLOT, executionMode: 'native', dockerImage: DEFAULT_WORKER_IMAGE, worker: { ...DEFAULT_WORKER_RESOURCES }, workerImages: [], autoSyncSeconds: 0, providerArgs: emptyProviderArgs(), addedProviders: ['codex'], defaultModels: {}, disabledModels: {}, autoModeProviders: [], customProviders: [], agentTrigger: '/ai', systemPrompt: '', voiceProvider: 'claude', usageFooter: { pins: {}, hidden: [] }, terminalGpu: true, replayRetentionDays: 14, auditRetentionDays: DEFAULT_AUDIT_RETENTION_DAYS } };
}
/** Terminal replay kept per run; older output is dropped from the front. */
export const TERMINAL_REPLAY_LIMIT = 1_000_000;
/** Replay a finished task run keeps once it is older than `replayRetentionDays`. Project terminals keep the full limit: their restore after a restart reads it. */
export const RETAINED_REPLAY_LIMIT = 200_000;
/**
 * A finished replay is stored as one zlib deflate row. On real agent output (about 1 MB of ANSI text) deflate decodes
 * slightly faster than brotli (1.6 against 1.8 ms per MB) at a 14x ratio, and a replay is read far more often than written.
 */
export const REPLAY_ENCODING = 'deflate';
export function encodeReplay(text: string): Uint8Array { return deflateSync(Buffer.from(text, 'utf8')); }
export function decodeReplay(encoding: string, data: Uint8Array): string {
  if (encoding !== REPLAY_ENCODING) throw new Error(`Unknown terminal replay encoding: ${encoding}`);
  return inflateSync(data).toString('utf8');
}
/** The maintenance pass needs a run's timing and screen geometry. Only a cut needs its resize history. */
const REPLAY_OWNER_COLUMNS = 'id, terminal_kind IS NOT NULL AS terminal, status, started_at AS startedAt, finished_at AS finishedAt, cols, rows, terminal_mode AS terminalMode';
type ReplayOwner = Pick<Run, 'id' | 'status' | 'startedAt' | 'finishedAt'> & ReplayRun;
type ReplayOwnerRow = Omit<ReplayOwner, 'terminalResizes'> & { terminal: number };
type ReplayCheck = { run: ReplayOwner; terminal: boolean; stored?: boolean };
const replayFinished = (run: ReplayOwner): boolean => Boolean(run.finishedAt) || runEnded(run);
/** These are hints. Evicting one can repeat a trim or warning, but never discards replay data. */
function limitReplayCache(cache: Set<string> | Map<string, number>): void {
  if (cache.size > BATCH) cache.delete(cache.keys().next().value!);
}
/** Appends a PTY chunk to the run's in-memory replay and returns the chunk's offset in the run's terminal stream. */
export function appendReplay(run: Run, previous: string, data: string): number {
  const offset = run.terminalLength ?? previous.length;
  run.terminalLength = offset + data.length;
  let output = previous + data;
  // Trim in batches; slicing a megabyte string for every PTY chunk is quadratic.
  if (output.length > TERMINAL_REPLAY_LIMIT * 1.25) output = output.slice(-TERMINAL_REPLAY_LIMIT);
  run.terminalOutput = output;
  return offset;
}
/** The event journal's retention: the newest events the database keeps. */
const STORED_EVENTS = 200_000;
const NOTHING_UNSTORED: ReadonlySet<string> = new Set();
/** How soon records read into memory leave it again when no save does that first. */
const EVICTION_MS = 1000;
/** A save that failed, or left a record the tables refused, is tried again after 1 s, then 2, 4, … up to a minute. */
const SAVE_RETRY_MS = 1000, SAVE_RETRY_MAX_MS = 60_000;
const lockHeartbeatMs = 10_000;
/** Distinguishes a live start from a lock left by an earlier process with this PID (common in containers). */
const startupOwner = randomUUID();

/**
 * Replays: a live run appends its PTY output as chunks (terminal_chunks). Once it has finished, the maintenance below
 * rewrites its replay as one compressed row (terminal_replays: the stream offset and length of the text, its encoding
 * and the data). A run that starts again (a restarted terminal, a resumed run) appends new chunks after that row.
 */
/** Wait after a run finishes before its replay is compacted: a closing PTY may still flush output. */
const COMPACT_GRACE_MS = 60_000;
/** How often stored replays are checked against their owner and the retention setting. */
const REPLAY_CHECK_MS = 60 * 60_000;
/** Maintenance timing: the first step after startup (terminals are restored first), the pause between steps while work is left, and the pause when there is none. */
const MAINTENANCE_START_MS = 10_000, MAINTENANCE_BUSY_MS = 500, MAINTENANCE_IDLE_MS = 30_000;
/** Work one maintenance step may do before it yields; one replay can take longer (10-20 ms for 1 MB, measured), so a step does about one large replay or several small ones. */
export const MAINTENANCE_STEP_MS = 10;
/** Pages one incremental vacuum statement returns to the file system: about 1 MB, a few milliseconds. */
const VACUUM_STEP_PAGES = 256;

/** Limits of the database maintenance; tests lower them. */
export const storageMaintenance = {
  /** A full VACUUM at startup pays off only for a large file with much free space. */
  vacuumMinBytes: 100 * MB, vacuumMinFreeRatio: 0.2,
  /** Free space below this stays in the file for reuse; above it, idle steps return it to the file system. */
  idleVacuumMinBytes: 4 * MB,
  /** Free bytes of the file system that holds `path`. */
  freeDiskBytes(path: string): number { const stats = statfsSync(path); return Number(stats.bavail) * Number(stats.bsize); },
};
export interface PageInfo { autoVacuum: number; pageSize: number; pageCount: number; freelistCount: number; fileBytes: number }
/**
 * Whether the one full VACUUM that turns on incremental vacuum should run now. At startup it runs only for a file over
 * 100 MB with more than 20% free pages; `requested` (aiws control maintenance vacuum) skips those two thresholds. It never
 * runs without enough free disk: the VACUUM writes a temporary copy and a WAL of the live pages, so it needs twice their size, and at least the file's size.
 */
export function fullVacuumPlan(info: PageInfo, freeDiskBytes: () => number, requested = false): { run: boolean; reason: 'incremental' | 'small' | 'few free pages' | 'disk' | null; neededBytes: number } {
  const neededBytes = Math.max(info.fileBytes, 2 * (info.pageCount - info.freelistCount) * info.pageSize);
  if (info.autoVacuum === 2) return { run: false, reason: 'incremental', neededBytes };
  if (!requested && info.fileBytes <= storageMaintenance.vacuumMinBytes) return { run: false, reason: 'small', neededBytes };
  if (!requested && info.freelistCount <= info.pageCount * storageMaintenance.vacuumMinFreeRatio) return { run: false, reason: 'few free pages', neededBytes };
  if (freeDiskBytes() < neededBytes) return { run: false, reason: 'disk', neededBytes };
  return { run: true, reason: null, neededBytes };
}
/**
 * What one maintenance step did: replays compacted, trimmed to their retention and removed with their run, and free pages
 * returned to the file system. `waiting` is set while a cut replay is rendered off the step (see replayCut); it settles
 * once the cut is ready, and the next step writes it.
 */
export interface MaintenanceStep { compacted: number; trimmed: number; removed: number; vacuumedPages: number; more: boolean; waiting?: Promise<void> }
export interface VacuumReport { mode: 'full' | 'incremental'; durationMs: number; before: { fileBytes: number; freeBytes: number }; after: { fileBytes: number; freeBytes: number; walBytes: number } }

/** The SQLite database of a control data directory. */
export const CONTROL_DATABASE_FILE = 'control.db';

/** node:sqlite ships inside Node 22.13+ and Electron, so there is nothing to install or compile. */
function openDatabase(path: string, readOnly = false): DatabaseSync {
  // Node 22 still labels the module experimental; that warning is noise for every CLI call.
  const emit = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (/SQLite/i.test(typeof warning === 'string' ? warning : warning.message)) return;
    (emit as (...args: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    const { DatabaseSync: Database } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    return new Database(path, { readOnly });
  } finally { process.emitWarning = emit; }
}
/** The first column of a one-row query, such as a PRAGMA or COUNT(*). */
const scalar = (db: DatabaseSync, sql: string): number => Number(Object.values(db.prepare(sql).get() ?? {})[0] ?? 0);

export interface DatabaseStatistics {
  path: string; fileBytes: number; walBytes: number;
  pageSize: number; pageCount: number; freelistCount: number; freeBytes: number;
  /** none, full or incremental (PRAGMA auto_vacuum); missing in snapshots taken before it was reported. */
  autoVacuum?: 'none' | 'full' | 'incremental';
  /** Rows and on-disk bytes of each table's own pages and of its indexes; bytes are null when SQLite has no dbstat table. */
  tables: Array<{ name: string; rows: number; bytes: number | null; indexBytes: number | null }>;
  /**
   * State records per collection, and the on-disk bytes of their tables (with their indexes; runs and project
   * terminals share theirs by row count). Bytes are 0 when SQLite has no dbstat table.
   */
  collections: Array<{ name: string; rows: number; bytes: number }>;
  /**
   * Stored terminal replays: how many there are, whose they are (a run, a terminal, or neither any more) and the largest
   * one. `bytes` counts what is stored: chunk text and compressed rows; `compressed` replays have such a row.
   */
  replays: { count: number; runs: number; terminals: number; orphaned: number; chunks: number; compressed?: number; bytes: number; largest: { id: string; owner: 'runs' | 'terminals' | null; chunks: number; bytes: number } | null };
}

/** Count a resumed run's compressed row and subsequent chunks as one replay. The only MAX in the
 * aggregate makes SQLite take the ungrouped id, owner and chunk count from the largest replay. */
function replayStatistics(db: DatabaseSync, relational: boolean, hasCompressed: boolean): DatabaseStatistics['replays'] {
  const compressed = hasCompressed ? 'SELECT run_id, length(data) AS bytes FROM terminal_replays' : 'SELECT NULL AS run_id, 0 AS bytes WHERE 0';
  const owners = relational
    ? "SELECT id, CASE WHEN terminal_kind IS NULL THEN 'runs' ELSE 'terminals' END AS owner FROM runs"
    : "SELECT id, collection AS owner FROM records WHERE collection IN ('runs', 'terminals')";
  const row = db.prepare(`WITH
    compressed AS NOT MATERIALIZED (${compressed}),
    chunks AS (SELECT run_id, COUNT(*) AS n, SUM(length(CAST(data AS BLOB))) AS bytes FROM terminal_chunks GROUP BY run_id),
    stored AS (
      SELECT run_id, n, chunks.bytes + COALESCE(compressed.bytes, 0) AS size, compressed.bytes IS NOT NULL AS zipped
      FROM chunks LEFT JOIN compressed USING (run_id)
      UNION ALL
      SELECT run_id, 0, bytes, 1 FROM compressed
      WHERE NOT EXISTS (SELECT 1 FROM terminal_chunks WHERE terminal_chunks.run_id = compressed.run_id)
    )
    SELECT COUNT(*) AS count, COUNT(*) FILTER (WHERE owner = 'runs') AS runs,
      COUNT(*) FILTER (WHERE owner = 'terminals') AS terminals, COUNT(*) FILTER (WHERE owner IS NULL) AS orphaned,
      COALESCE(SUM(n), 0) AS chunks, COALESCE(SUM(zipped), 0) AS compressed, COALESCE(SUM(size), 0) AS bytes,
      run_id AS id, owner, n AS largestChunks, MAX(size) AS largestBytes
    FROM stored LEFT JOIN (${owners}) ON id = stored.run_id`).get() as unknown as Omit<DatabaseStatistics['replays'], 'largest'> & {
      id: string | null; owner: 'runs' | 'terminals' | null; largestChunks: number; largestBytes: number;
    };
  const { id, owner, largestChunks, largestBytes, ...totals } = row;
  return { ...totals, largest: id === null ? null : { id, owner, chunks: largestChunks, bytes: largestBytes } };
}

/** Statistics of a control database, read in one read-only transaction: safe while the service runs, and it takes no lock. */
export function databaseStatistics(path: string): DatabaseStatistics {
  const db = openDatabase(path, true), size = (file: string): number => existsSync(file) ? statSync(file).size : 0;
  try {
    db.exec('BEGIN');
    const number = (sql: string): number => scalar(db, sql);
    const pageSize = number('PRAGMA page_size'), pageCount = number('PRAGMA page_count'), freelistCount = number('PRAGMA freelist_count');
    let pages: Array<{ table: string; own: number; bytes: number }> | undefined;
    try { pages = db.prepare("SELECT s.tbl_name AS \"table\", s.type = 'table' AS own, SUM(d.pgsize) AS bytes FROM dbstat d JOIN sqlite_schema s ON s.name = d.name GROUP BY 1, 2").all() as typeof pages; } catch { /* SQLite built without dbstat. */ }
    const bytes = (table: string, own: boolean): number | null => pages ? pages.filter((row) => row.table === table && Boolean(row.own) === own).reduce((total, row) => total + row.bytes, 0) : null;
    const tables = (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>)
      .map(({ name }) => ({ name, rows: number(`SELECT COUNT(*) FROM "${name.replaceAll('"', '""')}"`), bytes: bytes(name, true), indexBytes: bytes(name, false) }));
    // A database an older version wrote (not upgraded yet) has no record tables to count.
    const relational = number('PRAGMA user_version') === SCHEMA_VERSION, repos = relational ? openRepositories(db) : undefined;
    const counts = new Map(tables.map(({ name, rows }) => [name, rows]));
    const collections = repos ? RECORD_COLLECTIONS.map((name) => {
      const aggregate = repos[name].aggregate, shared = counts.get(aggregate.root.name)!;
      const rows = name === 'runs' || name === 'terminals' || name === 'projects' ? repos[name].count('', []) : shared;
      const size = aggregate.tables.reduce((total, table) => total + (bytes(table.name, true) ?? 0) + (bytes(table.name, false) ?? 0), 0);
      return { name, rows, bytes: shared ? Math.round(size * rows / shared) : 0 };
    }).sort((a, b) => b.bytes - a.bytes) : [];
    const replays = replayStatistics(db, relational, counts.has('terminal_replays'));
    const autoVacuum = (['none', 'full', 'incremental'] as const)[number('PRAGMA auto_vacuum')] ?? 'none';
    return { path, fileBytes: size(path), walBytes: size(`${path}-wal`), pageSize, pageCount, freelistCount, freeBytes: freelistCount * pageSize, autoVacuum, tables, collections, replays };
  } finally { db.close(); }
}
function normalizeSettings(settings: Partial<ControlSettings> | undefined): ControlSettings {
  const normalized = { ...emptyControlState().settings, ...settings } as ControlSettings;
  // Legacy global worktree settings never enable isolation for every project.
  delete (normalized as unknown as Record<string, unknown>).useWorktree;
  delete (normalized as unknown as Record<string, unknown>).mainBranch;
  delete (normalized as unknown as Record<string, unknown>).providerEnv;
  normalized.providerArgs = validateProviderArgs(settings?.providerArgs);
  // Older settings files have no worker resources, or only some of them.
  normalized.worker = { ...DEFAULT_WORKER_RESOURCES, ...settings?.worker };
  // A new installation adds only the default provider; settings files from before added providers keep every provider they left on.
  Object.assign(normalized, normalizeProviderSettings({ ...normalized, addedProviders: settings?.addedProviders }), normalizeModelPreferences(normalized));
  delete (normalized as unknown as Record<string, unknown>).disabledProviders;
  return normalized;
}

/** What the store does besides storing: the built-in plugins' upgrade of legacy fields (see `upgrade`). */
export interface ControlStoreOptions {
  /**
   * Moves fields older AIWS versions stored into their current place. The v1 database upgrade passes the catalog
   * first and each batch of work records separately. The older state.json import passes the whole state once.
   */
  upgrade?(state: ControlState): void;
}

/**
 * One service owns a directory. The control state lives in an SQLite database (control.db) of typed relational tables
 * (db/schema.ts): projects, tasks, runs and catalog entries with their child tables, an append-only event and message
 * journal, the audit log, and terminal replays (appended chunks while a run is live, one compressed row once it has
 * finished). Settings stay in a small, human-readable settings.json. A database an older version wrote is upgraded
 * once, after a mandatory backup (db/migrate-v1.ts).
 *
 * The service keeps working on the in-memory state; a save writes only the rows of the records that changed since the
 * previous save, in one transaction (db/state-tables.ts). The event journal and task messages are not part of that
 * state: `journal` (store-journal.ts) appends them to their tables and reads them a page at a time. While the service
 * is idle, maintain() compacts finished replays, applies the replay retention and returns free pages to the file
 * system, a little at a time.
 */
export class ControlStore implements AuditStorage {
  readonly directory: string;
  /** The SQLite database file. */
  readonly path: string;
  readonly settingsPath: string;
  /** Pre-SQLite state.json; imported once and kept as state.json.pre-sqlite. */
  readonly legacyPath: string;
  state: ControlState;
  /** Finds, adds and removes tasks, runs and questions (work-records.ts). */
  readonly records = new WorkRecords(() => this.state);
  /** Which records changed since the previous save; see `state-changes.ts`. */
  private readonly changes = new StateChanges();
  private readonly saveMarks = this.changes.consumer();
  private db: DatabaseSync | undefined;
  private tables!: Repositories;
  private stateTables!: StateTables;
  /** The event journal and task messages, on disk (store-journal.ts). */
  journal!: StoreJournal;
  private lockPath: string;
  private lockId = randomUUID();
  private lockTimer: NodeJS.Timeout | undefined;
  private saveTimer: NodeJS.Timeout | undefined;
  private saveDue = 0;
  private dirty = false;
  private closed = false;
  private persistedSettings = '';
  /** Saves that failed in a row, and when the next attempt may run (see SAVE_RETRY_MS). */
  private saveFailures = 0;
  private retryAt = 0;
  /** Save problems already reported, so a record or error that stays is reported once and not at every attempt. */
  private reported = new Set<string>();
  private terminalPending = new Map<string, { offset: number; data: string }>();
  private terminalTrimmed = new Map<string, number>();
  private importedTerminalLogs: string[] = [];
  private insertsSincePrune = 0;
  private statements: Record<string, StatementSync> = {};
  private capture: ChangeCapture | undefined;
  private statsQuery: ProjectStatsQuery | undefined;
  private recordPages: RecordPages | undefined;
  /** The first read enables tracking. After that, consume the temporary task deltas on every commit. */
  private stats: Record<string, ProjectStats> | undefined;
  private refreshRunning = false;
  private readonly commitListeners = new Set<(changes: CapturedChanges, terminal: boolean) => void>();
  private maintenanceTimer: NodeJS.Timeout | undefined;
  private evictionTimer: NodeJS.Timeout | undefined;
  private queries!: WorkQueries;
  /** Replays may be rewritten once a backup exists or none was needed (see backUp). */
  private replaysWritable = false;
  /** The run whose chunks the maintenance looked at last; the next step continues after it, so a restart simply starts over. */
  private chunkCursor = '';
  /** Last compressed replay checked this pass. Undefined between hourly passes. */
  private replayCursor: string | undefined;
  private replayCheckDue = 0;
  /** Replays that could not be decoded; they are left as they are. */
  private damagedReplays = new Set<string>();
  /** Totals of the current maintenance pass, logged when it did much. */
  private pass = { compacted: 0, trimmed: 0, removed: 0, started: 0 };
  /** The cut replay being rendered (see compact): the run, the stored end offset and the limit it is for, and the result once ready. */
  private cut: { runId: string; end: number; limit: number; replay?: string; ready: Promise<void> } | undefined;
  constructor(directory = defaultControlDataDir(), private readonly metrics?: ServiceMetrics, private readonly options: ControlStoreOptions = {}) {
    this.directory = resolve(directory);
    this.path = join(this.directory, CONTROL_DATABASE_FILE); this.settingsPath = join(this.directory, 'settings.json'); this.legacyPath = join(this.directory, 'state.json');
    this.lockPath = join(this.directory, SERVICE_LOCK_FILE);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.acquire();
    try {
      const fresh = !existsSync(this.path);
      const db = this.db = openDatabase(this.path);
      configureConnection(db);
      // SQLite creates its files with the process umask; task text, prompts and terminal output stay private to the owner.
      for (const file of [this.path, `${this.path}-wal`, `${this.path}-shm`]) { try { chmodSync(file, 0o600); } catch { /* Not created yet, or a file system without POSIX modes. */ } }
      const version = scalar(db, 'PRAGMA user_version');
      if (isV1Database(db)) this.upgradeV1();
      else if (version === 0) createSchema(db);
      // The replay tables keep the shape of version 1, which created them at every start: a database copied without them gets them back.
      else if (version === SCHEMA_VERSION) { db.exec(TERMINAL_TABLES_SQL); ensureIndexes(db); }
      else if (version !== SCHEMA_VERSION) throw new Error(`${CONTROL_DATABASE_FILE} was written by a newer AIWS version (schema ${version}); this version reads schema ${SCHEMA_VERSION}. Update AIWS.`);
      this.tables = openRepositories(db); this.stateTables = new StateTables(this.tables); this.queries = new WorkQueries(db);
      // A crash between committing the database and writing settings.json must not lose legacy settings.
      if (this.tables.meta.get(SETTINGS_UPGRADE_META)) {
        const recovery = { ...emptyControlState(), settings: normalizeSettings(this.readSettings()?.value) };
        this.options.upgrade?.(recovery);
        writeAtomically(this.settingsPath, JSON.stringify(recovery.settings, null, 2));
        this.tables.meta.delete(SETTINGS_UPGRADE_META);
      }
      this.journal = new StoreJournal(db, this.tables, (entries) => this.refusedEntries(entries), () => Boolean(this.db) && !this.closed);
      this.journal.onAppend((kind) => { if (kind === 'events') this.insertsSincePrune++; this.schedule(1000); });
      this.prepare();
      if (fresh && existsSync(this.legacyPath)) this.state = this.importLegacy();
      else { this.state = this.load(); this.normalize(); this.adoptLabels(db); }
      if (fresh) { this.save(); this.finishImport(); }
      this.prune();
      this.prepareStorage(fresh);
      this.capture = new ChangeCapture(db);
      this.recordPages = new RecordPages(db, this.tables, (query) => this.stats && this.statsQuery?.pageTotal(this.stats, query));
      const queries = this.queries, stateTables = this.stateTables;
      this.records.connect({
        flushed: () => this.closed || !this.db ? undefined : { queries, marked: this.saveMarks.peek() },
        mark: (change) => this.changes.mark(change),
        remove: (name, ids) => { stateTables.remove(name, ids); this.dirty = true; this.schedule(150); },
        unstored: () => stateTables.orphans.size || stateTables.refused.size ? new Set([...stateTables.orphans, ...stateTables.refused.keys()]) : NOTHING_UNSTORED,
        load: (name, ids) => stateTables.load(name, ids) as unknown as Array<Task | Run | Question>,
        position: (name, id) => stateTables.position(name, id),
        compare: (name, item) => stateTables.compare(name, item as unknown as { id: string } & Record<string, unknown>),
        removed: (name, id) => stateTables.removed(name, id),
        removedIds: (name) => stateTables.removedIds(name),
        evicted: (name, id) => stateTables.evict(name, id),
        release: (name, id) => stateTables.release(name, id),
        loaded: () => this.scheduleEviction(),
      });
      // The latest runs of the live tasks join the working set.
      this.evict();
      if (checkingStateChanges()) this.checkWorkingSet();
    } catch (error) { this.closed = true; this.close(true); throw error; }
  }
  /**
   * Upgrades a database an older version wrote (db/migrate-v1.ts): backup first, then the records normalized as that
   * version loaded them, written in one transaction. Any failure leaves the database as it was and stops the start.
   */
  private upgradeV1(): void {
    const db = this.db!, log = (message: string): void => this.log(message);
    let backup: ReturnType<typeof backUpV1>;
    try { backup = backUpV1(db, this.path, this.settingsPath, () => storageMaintenance.freeDiskBytes(this.directory), log); }
    catch (error) { log((error as Error).message); throw error; }
    try {
      this.state = { ...emptyControlState(), ...readV1Catalog(db), settings: this.readSettings()?.value ?? emptyControlState().settings };
      this.normalize(); this.options.upgrade?.(this.state);
      migrateV1(db, this.state, runScriptSealer(this.directory), log, {
        backup, upgrade: (name, items) => this.options.upgrade?.({ ...emptyControlState(), [name]: items }),
        adoptLabels: () => this.adoptLabels(db),
        checkSource: () => {
          if (!this.ownsLock()) throw new Error('the service lost its data directory lock during upgrade');
          if (this.readSettings()?.raw !== backup.settings) throw new Error('settings.json changed during backup or upgrade');
        },
      });
    } catch (error) {
      const message = `Upgrading ${CONTROL_DATABASE_FILE} to the new storage failed, so it stays as it was (its backup ${backup.path} is kept): ${(error as Error).message}`;
      log(message);
      throw new Error(message, { cause: error });
    }
  }
  private ownsLock(): boolean { return (JSON.parse(readFileSync(this.lockPath, 'utf8')) as { id: string }).id === this.lockId; }
  private acquire(): void {
    try {
      const fd = openSync(this.lockPath, 'wx', 0o600);
      try { writeFileSync(fd, JSON.stringify({ pid: process.pid, id: this.lockId, starting: startupOwner })); } finally { closeSync(fd); }
      this.lockTimer = setInterval(() => { try { const now = new Date(); utimesSync(this.lockPath, now, now); } catch { /* Lock gone; close() handles it. */ } }, lockHeartbeatMs);
      this.lockTimer.unref();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        const lock = JSON.parse(readFileSync(this.lockPath, 'utf8')) as { pid: number; starting?: string };
        // Synchronous startup (VACUUM INTO and the schema upgrade) may outlast a heartbeat lease. The
        // advertised lock no longer has this flag, so a reused PID still ages out as usual.
        const starting = lock.starting && (lock.pid !== process.pid || lock.starting === startupOwner);
        if (!processAlive(lock.pid) || (!starting && Date.now() - statSync(this.lockPath).mtimeMs > SERVICE_LOCK_STALE_MS)) { unlinkSync(this.lockPath); this.acquire(); return; }
      } catch { /* An unreadable lock must be inspected, never silently stolen. */ }
      throw new ControlError(`Control data directory is already in use: ${this.directory}`, 409);
    }
  }
  /** Names the listening address in the lock, so `aiws control` finds this service on any port. Never includes the token. */
  advertise(url: string): void {
    writeFileSync(this.lockPath, JSON.stringify({ pid: process.pid, id: this.lockId, url }));
  }
  private prepare(): void {
    const db = this.db!;
    this.statements = {
      insertChunk: db.prepare('INSERT OR REPLACE INTO terminal_chunks (run_id, offset, data) VALUES (?, ?, ?)'),
      // Offsets count UTF-16 units. SQLite length(TEXT) counts code points up to the first NUL.
      // Keep the chunk spanning the boundary and use the primary key to find its predecessors.
      trimChunks: db.prepare(`DELETE FROM terminal_chunks WHERE run_id = ? AND offset <
        (SELECT MAX(offset) FROM terminal_chunks WHERE run_id = ? AND offset <= ?)`),
      deleteChunks: db.prepare('DELETE FROM terminal_chunks WHERE run_id = ?'),
      readChunks: db.prepare('SELECT offset, data FROM terminal_chunks WHERE run_id = ? ORDER BY offset'),
      // The next run with chunks after a given one: a seek on the primary key, never a scan of the chunk text.
      nextChunkRun: db.prepare('SELECT run_id FROM terminal_chunks WHERE run_id > ? ORDER BY run_id LIMIT 1'),
      readReplay: db.prepare('SELECT offset, length, encoding, data FROM terminal_replays WHERE run_id = ?'),
      replayEnd: db.prepare('SELECT offset + length AS end FROM terminal_replays WHERE run_id = ?'),
      lastChunk: db.prepare('SELECT offset, data FROM terminal_chunks WHERE run_id = ? ORDER BY offset DESC LIMIT 1'),
      writeReplay: db.prepare('INSERT INTO terminal_replays (run_id, offset, length, encoding, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT (run_id) DO UPDATE SET offset = excluded.offset, length = excluded.length, encoding = excluded.encoding, data = excluded.data'),
      trimReplay: db.prepare('DELETE FROM terminal_replays WHERE run_id = ? AND offset + length <= ?'),
      deleteReplay: db.prepare('DELETE FROM terminal_replays WHERE run_id = ?'),
      replayOwner: db.prepare(`SELECT ${REPLAY_OWNER_COLUMNS} FROM runs WHERE id = ?`),
      replayResizes: db.prepare('SELECT offset, cols, rows FROM run_terminal_resizes WHERE run_id = ? ORDER BY position'),
      // Seek one page, skipping short replays with an owner. Always return the last id so even an
      // entire page of skipped replays advances the cursor and yields when the time budget expires.
      replayPage: db.prepare(`WITH page AS MATERIALIZED (
          SELECT run_id, length FROM terminal_replays WHERE run_id > ? ORDER BY run_id LIMIT ?
        ), candidates AS MATERIALIZED (
          SELECT run_id, length FROM page WHERE length > ? OR run_id = (SELECT MAX(run_id) FROM page)
            OR NOT EXISTS (SELECT 1 FROM runs WHERE id = page.run_id)
        ) SELECT run_id, length, ${REPLAY_OWNER_COLUMNS} FROM candidates LEFT JOIN runs ON id = run_id ORDER BY run_id`),
    };
  }
  /** The settings file and its text; undefined when there is none. */
  private readSettings(): { value: ControlSettings; raw: string } | undefined {
    if (!existsSync(this.settingsPath)) return undefined;
    const raw = readFileSync(this.settingsPath, 'utf8');
    try { return { value: JSON.parse(raw) as ControlSettings, raw }; } catch { throw new Error(`Damaged control settings: ${this.settingsPath}`); }
  }
  /**
   * Reads the stored state; with track, it also becomes what the next save compares with, and of the tasks, runs and
   * questions only the live ones are read (the working set, work-records.ts). Without track every record is read.
   */
  private load(track = true): ControlState {
    const work = track ? this.queries.liveIds(this.tables.schedules.all().flatMap((schedule) => schedule.lastTaskId ? [schedule.lastTaskId] : [])) : undefined;
    const state = { ...emptyControlState(), ...(track ? this.stateTables : new StateTables(this.tables)).read(track, work) } as ControlState;
    const settings = this.readSettings();
    if (settings) { state.settings = settings.value; if (track) this.persistedSettings = settings.raw; }
    return state;
  }
  /** One-time import of the JSON state used before SQLite, including its terminal replays. */
  private importLegacy(): ControlState {
    const state = JSON.parse(readFileSync(this.legacyPath, 'utf8')) as ControlState;
    if (state.schemaVersion !== 1 || !['projects', 'tasks', 'runs', 'questions'].every((key) => Array.isArray((state as unknown as Record<string, unknown>)[key]))) {
      throw new Error('Unsupported or damaged control state');
    }
    this.state = state; this.normalize(); this.adoptLabels(); this.options.upgrade?.(state);
    // Older versions duplicated every PTY chunk as an event.
    for (const event of state.events ?? []) if (event.type !== 'terminal.output') this.journal.appendEvent(event);
    for (const message of state.messages ?? []) this.journal.appendMessage(message);
    delete state.events; delete state.messages;
    for (const run of state.runs) {
      let output = typeof run.terminalOutput === 'string' ? run.terminalOutput : undefined;
      const log = join(this.directory, 'runs', run.id, 'terminal.log');
      if (output === undefined && existsSync(log)) { try { output = readFileSync(log, 'utf8'); this.importedTerminalLogs.push(log); } catch { /* Replays are best effort. */ } }
      if (!output) continue;
      const end = run.terminalLength ?? output.length;
      run.terminalOutput = output; run.terminalLength = end;
      this.terminalPending.set(run.id, { offset: end - output.length, data: output });
    }
    return state;
  }
  private finishImport(): void {
    if (existsSync(this.legacyPath)) renameSync(this.legacyPath, `${this.legacyPath}.pre-sqlite`);
    for (const log of this.importedTerminalLogs) { try { unlinkSync(log); } catch { /* Already gone. */ } }
    this.importedTerminalLogs = [];
    // Interrupted JSON saves of older versions.
    for (const name of readdirSync(this.directory)) if (/^\.state-.*\.tmp$/.test(name)) { try { unlinkSync(join(this.directory, name)); } catch { /* Keep. */ } }
  }
  /** Projects from before labels existed adopt their task tags in order, without loading historical tasks. */
  private adoptLabels(db?: DatabaseSync): boolean {
    const state = this.state;
    function* tags(projectId: string): Iterable<string> {
      if (db) {
        const rows = db.prepare('SELECT name FROM task_tags JOIN tasks ON tasks.id = task_tags.task_id WHERE tasks.project_id = ? ORDER BY tasks.position, task_tags.position');
        for (const row of rows.iterate(projectId)) yield row.name as string;
      } else for (const task of state.tasks) if (task.projectId === projectId) yield* task.tags ?? [];
    }
    function* labels(projectId: string): Iterable<ProjectLabel> {
      for (const name of tags(projectId)) {
        try { yield validateLabel({ name }); } catch { /* Not a valid label name. */ }
      }
    }
    let changed = false;
    for (const project of [...state.projects, ...(state.generalWorkspace ? [state.generalWorkspace] : [])]) {
      if (!project.labels) { project.labels = mergeLabels([], labels(project.id)).labels; changed = true; }
    }
    return changed;
  }
  private normalize(): void {
    const state = this.state;
    state.settings = normalizeSettings(state.settings);
    for (const project of [...state.projects, ...(state.generalWorkspace ? [state.generalWorkspace] : [])]) {
      if (project.providerSettings) { delete (project.providerSettings as Record<string, unknown>).providerEnv; migrateProjectProviders(project.providerSettings as Record<string, unknown>, state.settings); }
      project.useWorktree ??= false; project.mainBranch ??= 'main';
    }
    state.agents ??= []; state.skills ??= []; state.workflows ??= []; state.plannerMessages ??= []; state.schedules ??= []; state.terminals ??= [];
    if (!Array.isArray(state.agents) || !Array.isArray(state.skills)) throw new Error('Damaged control agent or skill catalog');
  }
  /** Reads data kept beside the state (drafts, claims, the change feed, run script history); undefined once the store is closed. */
  read<T>(work: (tables: Repositories) => T): T | undefined { return this.db && !this.closed ? work(this.tables) : undefined; }
  /** Writes data kept beside the state, at once and in one transaction; nothing once the store is closed. */
  update(work: (tables: Repositories) => void): void { if (this.db && !this.closed) transaction(this.db, () => work(this.tables)); }
  /** Single values of the service, such as this controller's id (db/service-tables.ts). */
  getMeta(key: string): string | undefined { return this.read((tables) => tables.meta.get(key)); }
  setMeta(key: string, value: string): void { this.update((tables) => tables.meta.set(key, value)); }
  /** Appends an audit record (audit-log.ts) at once, outside the state and its saves; returns its `seq`. */
  appendAudit(record: Omit<AuditRecord, 'seq'>): number {
    if (!this.db || this.closed) return 0;
    return transaction(this.db, () => this.tables.audit.append({ ...record, seq: 0 }));
  }
  /** The newest audit records that match, newest first (db/journal.ts). */
  readAudit(filter: AuditFilter, limit: number): AuditRecord[] { return this.read((tables) => tables.audit.query(filter, limit)) ?? []; }
  /** Deletes the audit records older than `before`; the table's triggers let nothing newer go. */
  pruneAudit(before: string): number {
    if (!this.db || this.closed) return 0;
    return transaction(this.db, () => this.tables.audit.prune(before));
  }
  /** Replay for a run, loaded from the database on first use: its compressed row, if any, then its chunks. */
  terminalOutput(run: Run): string {
    if (typeof run.terminalOutput !== 'string') {
      const stored = this.db && !this.closed ? this.storedReplay(run.id).text : '';
      const pending = this.terminalPending.get(run.id);
      const output = (stored + (pending?.data ?? '')).slice(-TERMINAL_REPLAY_LIMIT);
      if (!replayFinished(run)) run.terminalOutput = output;
      return output;
    }
    return run.terminalOutput;
  }
  /**
   * A run's stored replay: the compressed row followed by the chunks written after it, and the stream offset where it
   * ends. A row that cannot be decoded is left out (`damaged`) rather than failing the run's terminal.
   */
  private storedReplay(runId: string): { text: string; end: number; damaged: boolean } {
    const replay = this.statements.readReplay!.get(runId) as { offset: number; length: number; encoding: string; data: Uint8Array } | undefined;
    let text = '', end = 0, damaged = false;
    if (replay) {
      try { text = decodeReplay(replay.encoding, replay.data); end = replay.offset + replay.length; }
      catch (error) {
        damaged = true;
        if (!this.damagedReplays.has(runId)) {
          this.damagedReplays.add(runId); limitReplayCache(this.damagedReplays);
          process.emitWarning(`AIWS terminal replay of ${runId} could not be read: ${(error as Error).message}`);
        }
      }
    }
    for (const chunk of this.statements.readChunks!.iterate(runId) as Iterable<{ offset: number; data: string }>) { text += chunk.data; end = chunk.offset + chunk.data.length; }
    return { text, end, damaged };
  }
  /** Appends a PTY chunk and returns its offset in the run's terminal stream. */
  appendTerminal(run: Run, data: string): number {
    const offset = appendReplay(run, this.terminalOutput(run), data);
    // The row and the state view carry the stream length; the run is a task run or a project terminal.
    this.changes.mark({ runs: [run], terminals: [run] });
    let pending = this.terminalPending.get(run.id);
    if (pending && pending.offset + pending.data.length === offset) pending.data += data;
    else this.terminalPending.set(run.id, pending = { offset, data });
    // The save keeps only the last replay's worth of a run (writeTerminal), so a flood (a large `cat`) waits for it as
    // its tail alone: writing a second's worth of output whole blocked the service for most of a second. The cut is at
    // least a quarter replay, so writeTerminal also trims every older chunk and no gap is left in the stored stream.
    if (pending.data.length > TERMINAL_REPLAY_LIMIT * 1.25) { const cut = pending.data.length - TERMINAL_REPLAY_LIMIT; pending.offset += cut; pending.data = pending.data.slice(cut); }
    this.schedule(1000);
    return offset;
  }
  /**
   * Calls `listener` after every commit that changed records, with the records it changed (db/change-capture.ts): the
   * broadcast sends exactly those, whatever code path wrote them. Returns the function that stops it.
   */
  onCommit(listener: (changes: CapturedChanges, terminal: boolean) => void): () => void {
    this.commitListeners.add(listener);
    return () => { this.commitListeners.delete(listener); };
  }
  /** Records the tables refused (db/state-tables.ts): changed in memory, not in the database, by collection. */
  refusedIds(): Map<string, Set<string>> {
    const refused = new Map<string, Set<string>>();
    for (const key of this.stateTables.refused.keys()) { const [name, id] = [key.slice(0, key.indexOf(' ')), key.slice(key.indexOf(' ') + 1)]; let ids = refused.get(name); if (!ids) refused.set(name, ids = new Set()); ids.add(id); }
    return refused;
  }
  /** `terminal`: a save of terminal output, whose run changes go out with the next broadcast instead of causing one. */
  private captured(terminal = false): void {
    const changes = this.capture?.take();
    for (const table of ['tasks', 'runs', 'questions'] as const) if (changes?.records.has(table)) this.queries.changed(table);
    if (changes?.records.has('tasks')) {
      this.records.tasksChanged();
      this.recordPages?.searchIndex?.schedule();
      if (this.statsQuery) {
        try { this.stats = this.statsQuery.read(this.stats); this.refreshRunning = false; }
        catch (error) {
          // The write was committed. A failed refresh must rebuild from SQL, never replay half a delta.
          this.stats = undefined;
          this.report([`AIWS could not refresh project statistics: ${(error as Error).message}`]);
        }
      }
    } else if (changes?.records.has('runs')) this.refreshRunning = true;
    if (changes?.size) for (const listener of this.commitListeners) listener(changes, terminal);
  }
  /**
   * Task counts per project (db/project-stats.ts) as of the last commit. A state broadcast commits first; a read between
   * broadcasts may lag the newest change, which the next broadcast sends. It never commits itself: it may run in the
   * middle of an operation whose changes are not marked yet.
   */
  projectStats(): Record<string, ProjectStats> {
    if (this.closed || !this.db || this.db.isTransaction) return this.stats ?? {};
    this.statsQuery ??= new ProjectStatsQuery(this.db);
    if (!this.stats) this.stats = this.statsQuery.read();
    else if (this.refreshRunning) this.stats = this.statsQuery.withRunning(this.stats);
    this.refreshRunning = false;
    return this.stats;
  }
  /**
   * Pages of tasks, runs and questions read from the tables (db/record-pages.ts). A scheduled save is committed first,
   * so a page holds every change the service marked.
   */
  pages(): RecordPages {
    if (this.closed || !this.db || !this.recordPages) throw new ControlError('The control database is closed.', 503);
    this.commitPending();
    return this.recordPages;
  }
  /** One WAL snapshot for an entire export. Never hold a read transaction on the writer while the network drains. */
  *exportRecords(projects?: readonly string[]) {
    const db = openDatabase(this.path, true);
    try {
      db.exec('PRAGMA temp_store=FILE; BEGIN');
      const tables = openRepositories(db), queries = new WorkQueries(db), now = Date.now();
      const journal = new StoreJournal(db, tables, () => {}, () => true);
      yield { name: 'tasks' };
      for (const page of visibleBatches(tables.tasks, 'tasks', projects)) {
        yield { items: taskViews(page, journal, queries.runUsage(page.map(task => task.id), [])) };
      }
      yield { name: 'runs' };
      for (const page of visibleBatches(tables.runs, 'runs', projects)) yield { items: page.map(run => runView(run, now)) };
      yield { name: 'questions' };
      for (const page of visibleBatches(tables.questions, 'questions', projects)) yield { items: page };
    } finally { db.close(); }
  }
  /**
   * Writes every change since the previous save in one transaction, comparing every record, also those that left memory
   * while something still holds them (work-records.ts adopt).
   */
  save(): void { if (!this.closed && this.db) this.records.adopt({ full: true }); this.write(false); }
  /**
   * Writes every change since the previous save in one transaction. A scheduled save (`marked`) encodes only the records
   * that are new or marked since the previous save, plus a sweep slice (db/state-tables.ts). A save of terminal
   * output or journal entries alone writes only the runs whose streams grew.
   */
  private write(marked: boolean): void {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = undefined; }
    if (this.closed || !this.db) return;
    const light = marked && !this.dirty && !this.journal.deletesPending, terminal = this.terminalPending.size > 0;
    if (light && !terminal && !this.journal.pending) return;
    const started = performance.now();
    let removed: ReadonlySet<string> | undefined, began = false;
    try {
      transaction(this.db, () => {
        began = true;
        if (!light) {
          this.dirty = false;
          const marks = this.saveMarks.take();
          removed = this.stateTables.write(this.state, marked && !marks.all ? marks : null).runs;
        }
        this.journal.write(!light);
        this.writeTerminal(removed);
        if (light && terminal) for (const name of ['runs', 'terminals'] as const) this.stateTables.writeRecords(this.state, name, this.terminalPending);
      });
    } catch (error) {
      // A failed BEGIN leaves the digests intact. After a rollback the next save must compare
      // every record again and repeat any trims. Pending terminal chunks still include this write.
      if (began) { this.stateTables.forget(); this.journal.rolledBack(); this.terminalTrimmed.clear(); }
      this.dirty = true;
      this.changes.mark({ full: true });
      throw error;
    }
    this.stateTables.committed();
    this.journal.committed();
    this.terminalPending.clear();
    for (const runId of removed ?? []) {
      this.terminalTrimmed.delete(runId); this.damagedReplays.delete(runId);
      if (this.cut?.runId === runId) this.cut = undefined;
    }
    // A finished run's replay can now be read from the database.
    if (!light || terminal) for (const collection of [this.state.runs, this.state.terminals]) {
      for (const run of collection) if (run.terminalOutput !== undefined && replayFinished(run)) delete run.terminalOutput;
    }
    this.captured(light);
    if (!light) {
      this.evict();
      const settings = JSON.stringify(this.state.settings, null, 2);
      if (settings !== this.persistedSettings) {
        try { writeAtomically(this.settingsPath, settings); this.persistedSettings = settings; }
        catch (error) { this.dirty = true; throw error; }
      }
    }
    this.refusedRecords();
    if (this.insertsSincePrune > 5000) this.prune();
    if (!light) this.metrics?.saves.record(performance.now() - started);
    else if (terminal) this.metrics?.terminalSaves.record(performance.now() - started);
  }
  /**
   * Drops the tasks, runs and questions that are neither live nor taken this turn from memory (work-records.ts evict);
   * one whose edit was not marked is marked and saved first.
   */
  private evict(): void {
    if (this.evictionTimer) { clearTimeout(this.evictionTimer); this.evictionTimer = undefined; }
    if (this.closed || !this.db) return;
    if (this.records.evict(this.saveMarks.peek())) { this.dirty = true; this.schedule(150); }
  }
  /** Records were read into memory: they leave it again shortly, unless a save does that first. */
  private scheduleEviction(): void {
    if (this.evictionTimer || this.closed) return;
    this.evictionTimer = setTimeout(() => { this.evictionTimer = undefined; try { this.evict(); } catch (error) { this.report([`AIWS could not release records from memory: ${(error as Error).message}`]); } }, EVICTION_MS);
    this.evictionTimer.unref();
  }
  /**
   * Under the change check, after the start: memory holds exactly the live records of the stored state
   * (service/state-view.ts liveRecords), so the database's choice of the working set mirrors it.
   */
  private checkWorkingSet(): void {
    const stored = new StateTables(this.tables).read(false), live = liveRecords(stored as ControlState, new Map());
    for (const name of ['tasks', 'runs', 'questions'] as const) {
      const expected = new Set(live[name].map((item) => item.id)), actual = new Set(this.state[name].map((item) => item.id));
      for (const id of new Set([...expected, ...actual])) if (expected.has(id) !== actual.has(id)) reportMissedChange(new MissedChangeError('query', name, id));
    }
  }
  /** The event journal is bounded: the database keeps the newest STORED_EVENTS. */
  private prune(): void {
    this.insertsSincePrune = 0;
    this.journal.keepNewestEvents(STORED_EVENTS);
  }
  /**
   * After a save: records the tables refused (db/state-tables.ts) were left out of it and stay in memory, so the save
   * is tried again with a growing pause while any is left. Each is reported once.
   */
  private refusedRecords(): void {
    const refused = [...this.stateTables.refused].map(([what, error]) => ({ what, error }));
    if (!refused.length && !this.journal.pending) { this.saveFailures = 0; this.retryAt = 0; this.reported.clear(); return; }
    this.report(refused.map(({ what, error }) => `AIWS could not store ${what}, so it is kept in memory and stored again later: ${error.message}`));
    this.retry();
  }
  /** Journal entries the tables refused stay waiting (store-journal.ts) and are written with a later save. */
  private refusedEntries(entries: RefusedEntry[]): void {
    this.report(entries.map(({ what, error }) => `AIWS could not store ${what}, so it is kept in memory and stored again later: ${error.message}`));
  }
  /** Warns about each problem once; one that is gone and comes back is reported again. */
  private report(problems: string[]): void {
    for (const problem of problems) if (!this.reported.has(problem)) { this.reported.add(problem); process.emitWarning(problem); }
  }
  /** Schedules the next attempt after a failed or incomplete save: 1 s, then twice as long each time, up to a minute. */
  private retry(): void {
    const delay = Math.min(SAVE_RETRY_MAX_MS, SAVE_RETRY_MS * 2 ** this.saveFailures++);
    this.retryAt = Date.now() + delay; this.dirty = true;
    this.schedule(delay);
  }
  /** Mark an edit immediately, even when its caller defers scheduling a save until more work finishes. */
  markChanged(change: StateChange): void {
    // A marked record that left memory comes back, so that this save writes it.
    this.records.adopt(change);
    if (change.full || change.tasks?.length) this.records.tasksChanged();
    this.changes.mark(change);
  }
  /**
   * Records what changed (see `StateChange`; with `full`, anything may have) and coalesces bursts of mutations into one
   * write. The service's `changed()` comes here; the next broadcast commits the write first (`commitPending`).
   */
  scheduleSave(change: StateChange, delay = 150): void {
    this.markChanged(change); this.dirty = true; this.schedule(delay);
  }
  private schedule(delay: number): void {
    if (this.closed) return;
    // While a failed save waits for its retry, nothing is attempted sooner.
    const due = Math.max(Date.now() + delay, this.retryAt);
    if (this.saveTimer && this.saveDue <= due) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveDue = due;
    this.saveTimer = setTimeout(() => { this.saveTimer = undefined; this.scheduledSave(); }, due - Date.now());
  }
  /** A save of what was marked; a failure is reported and tried again later. */
  private scheduledSave(): void {
    try { this.write(true); }
    catch (error) { this.report([`AIWS control state could not be saved, so it is kept in memory and saved again later: ${(error as Error).message}`]); this.retry(); }
  }
  /**
   * Writes a scheduled save now, so that its changes are committed and captured: a state broadcast sends what the
   * database holds. While a failed save waits for its retry, nothing is written sooner.
   */
  commitPending(): void {
    if (this.closed || !this.db || !this.saveTimer || Date.now() < this.retryAt) return;
    clearTimeout(this.saveTimer); this.saveTimer = undefined;
    this.scheduledSave();
  }
  /**
   * Writes pending PTY chunks without consuming them until COMMIT. A run keeps about one replay of history,
   * trimmed in quarter-replay steps. A deleted run or terminal takes its replay with it.
   */
  private writeTerminal(removed?: ReadonlySet<string>): void {
    const statements = this.statements;
    for (const id of removed ?? []) { statements.deleteChunks!.run(id); statements.deleteReplay!.run(id); }
    for (const [runId, chunk] of this.terminalPending) {
      if (removed?.has(runId)) continue;
      statements.insertChunk!.run(runId, chunk.offset, chunk.data);
      const keepFrom = chunk.offset + chunk.data.length - TERMINAL_REPLAY_LIMIT;
      if (keepFrom - (this.terminalTrimmed.get(runId) ?? 0) > TERMINAL_REPLAY_LIMIT / 4) {
        statements.trimChunks!.run(runId, runId, keepFrom); statements.trimReplay!.run(runId, keepFrom);
        this.terminalTrimmed.set(runId, keepFrom); limitReplayCache(this.terminalTrimmed);
      }
    }
  }
  /** Writes pending changes now. */
  flush(): Promise<void> {
    if (this.saveTimer || this.dirty || this.terminalPending.size || this.journal.pending || this.journal.deletesPending) this.save();
    return Promise.resolve();
  }
  /**
   * Runs maintain() while the service is idle: soon again while work is left, rarely when there is none; a step waiting
   * for a cut replay is followed by one once the cut is ready. The service starts it; a store a tool opens does not.
   */
  startMaintenance(): void {
    if (this.maintenanceTimer || this.closed) return;
    const next = (delay: number): void => {
      this.maintenanceTimer = setTimeout(() => {
        let step: MaintenanceStep | undefined;
        try { step = this.maintain(); } catch (error) { process.emitWarning(`AIWS database maintenance failed: ${(error as Error).message}`); }
        if (this.closed) return;
        if (step?.waiting) void step.waiting.then(() => { if (!this.closed) next(MAINTENANCE_BUSY_MS); });
        else next(step?.more ? MAINTENANCE_BUSY_MS : MAINTENANCE_IDLE_MS);
      }, delay);
      this.maintenanceTimer.unref();
    };
    next(MAINTENANCE_START_MS);
  }
  /**
   * One bounded step of maintenance. The chunks of a finished run or terminal (also those older versions left) become
   * one compressed row; chunks whose run is gone are dropped. Compressed replays are checked hourly: a task run past its
   * retention keeps its last RETAINED_REPLAY_LIMIT characters, a replay whose run is gone is dropped. Then free pages go
   * back to the file system. A live run's replay is never touched. The step stops once `budgetMs` is spent (after at
   * least one replay), or at a replay that waits for its cut (see compact), and tells whether work is left; after a
   * restart the walk simply starts over.
   */
  maintain(budgetMs = MAINTENANCE_STEP_MS, now = Date.now()): MaintenanceStep {
    const step: MaintenanceStep = { compacted: 0, trimmed: 0, removed: 0, vacuumedPages: 0, more: false };
    if (this.closed || !this.db) return step;
    const started = performance.now(), spent = (): boolean => performance.now() - started >= budgetMs, statements = this.statements;
    if (this.replaysWritable) {
      // Look up owners only for actual candidates. Idle ticks without any replay need no map of terminals.
      let terminals: Map<string, Run> | undefined;
      const owner = (runId: string, stored?: ReplayOwnerRow): ReplayCheck | undefined => {
        terminals ??= new Map(this.state.terminals.map((run) => [run.id, run]));
        const terminal = terminals.get(runId);
        if (terminal) return { run: terminal, terminal: true };
        const run = this.records.peek('runs', runId) as Run | undefined;
        if (run) return { run, terminal: false };
        const row = stored ?? statements.replayOwner!.get(runId) as ReplayOwnerRow | undefined;
        return row?.id != null ? { run: row, terminal: Boolean(row.terminal), stored: true } : undefined;
      };
      this.pass.started ||= now;
      const handle = (runId: string, stored?: ReplayOwnerRow & { length: number }): 'removed' | ReturnType<ControlStore['compact']> => {
        const found = owner(runId, stored);
        if (!found) { this.damagedReplays.delete(runId); return 'removed'; }
        const limit = this.replayLimit(found, now);
        if (stored && stored.length <= limit) return 'skipped';
        if (!this.settled(found.run, now)) return 'skipped';
        return this.compact(found.run, limit, found.stored);
      };
      while (!step.more && this.replayCursor === undefined) {
        const cursor = this.chunkCursor, runId = (statements.nextChunkRun!.get(cursor) as { run_id: string } | undefined)?.run_id;
        if (runId === undefined) {
          this.chunkCursor = '';
          if (now >= this.replayCheckDue) this.replayCursor = '';
          break;
        }
        this.chunkCursor = runId;
        const result = handle(runId);
        // The walk goes on from this replay once its cut is ready.
        if (result === 'waiting') { this.chunkCursor = cursor; step.waiting = this.cut!.ready; step.more = true; break; }
        if (result === 'removed') { statements.deleteChunks!.run(runId); step.removed++; }
        else if (result === 'compacted') step.compacted++;
        step.more = spent();
      }
      while (!step.more && this.replayCursor !== undefined) {
        const minimum = this.state.settings.replayRetentionDays > 0 ? RETAINED_REPLAY_LIMIT : TERMINAL_REPLAY_LIMIT;
        const page = statements.replayPage!.all(this.replayCursor, BATCH, minimum) as Array<ReplayOwnerRow & { run_id: string; length: number }>;
        if (!page.length) { this.replayCursor = undefined; this.replayCheckDue = now + REPLAY_CHECK_MS; break; }
        for (const item of page) {
          const runId = item.run_id, result = handle(runId, item);
          if (result === 'waiting') { step.waiting = this.cut!.ready; step.more = true; break; }
          this.replayCursor = runId;
          if (result === 'removed') { statements.deleteReplay!.run(runId); step.removed++; }
          else if (result === 'compacted') step.trimmed++;
          if (spent()) { step.more = true; break; }
        }
      }
      const pass = this.pass; pass.compacted += step.compacted; pass.trimmed += step.trimmed; pass.removed += step.removed;
      if (!step.more) {
        // A whole pass is done; one that converted much (the first after an upgrade) is logged.
        if (pass.compacted + pass.trimmed + pass.removed >= 20) {
          const info = this.pageInfo();
          this.log(`Terminal replays: ${pass.compacted} compacted, ${pass.trimmed} trimmed to their retention and ${pass.removed} without a run removed in ${Math.round((now - pass.started) / 1000)} s. ${CONTROL_DATABASE_FILE} is ${megabytes(info.fileBytes)} with ${megabytes(info.freelistCount * info.pageSize)} free${info.autoVacuum === 2 ? ', which idle steps return to the file system' : ''}.`);
        }
        this.pass = { compacted: 0, trimmed: 0, removed: 0, started: 0 };
      }
    }
    if (!step.more) { const vacuumed = this.vacuumIdle(spent); step.vacuumedPages = vacuumed.pages; step.more = vacuumed.more; }
    return step;
  }
  /** A finished run whose output has settled: a closing PTY had time to flush, and nothing waits to be saved. */
  private settled(run: ReplayOwner, now: number): boolean {
    const finished = Date.parse(run.finishedAt ?? '');
    return replayFinished(run) && !this.terminalPending.has(run.id) && !this.damagedReplays.has(run.id) && (Number.isNaN(finished) || now - finished >= COMPACT_GRACE_MS);
  }
  /** Characters a replay keeps: the full limit, or the retained tail for a task run that finished longer than replayRetentionDays ago (0 keeps every replay whole). */
  private replayLimit({ run, terminal }: ReplayCheck, now: number): number {
    const days = this.state.settings.replayRetentionDays, finished = Date.parse(run.finishedAt ?? run.startedAt);
    return !terminal && days > 0 && replayFinished(run) && now - (Number.isNaN(finished) ? 0 : finished) > days * 86_400_000 ? RETAINED_REPLAY_LIMIT : TERMINAL_REPLAY_LIMIT;
  }
  /**
   * Rewrites a run's stored replay as one compressed row of at most `limit` characters. A longer replay is cut by
   * replayCut(), which renders the dropped part in a terminal emulator outside the maintenance step, one replay at a time:
   * until the cut is ready this returns 'waiting', and a later call writes it, unless the stored replay grew or the limit
   * changed meanwhile. A replay that cannot be decoded is left alone.
   */
  private compact(run: ReplayOwner, limit: number, stored = false): 'compacted' | 'waiting' | 'skipped' {
    const cut = this.cut;
    if (cut && cut.replay === undefined) return 'waiting';
    this.cut = undefined;
    if (cut?.runId === run.id && cut.limit === limit && cut.end === this.storedEnd(run.id)) return this.writeReplay(run.id, cut.replay!, cut.end);
    const { text, end, damaged } = this.storedReplay(run.id);
    if (damaged) return 'skipped';
    if (text.length <= limit) return this.writeReplay(run.id, text, end);
    if (stored) run.terminalResizes = this.statements.replayResizes!.all(run.id) as NonNullable<Run['terminalResizes']>;
    const next: NonNullable<ControlStore['cut']> = { runId: run.id, end, limit, ready: Promise.resolve() };
    next.ready = replayCut(text, end - text.length, limit, run).then((replay) => { next.replay = replay; });
    this.cut = next;
    return 'waiting';
  }
  /** Where a run's stored replay ends in its terminal stream: at its last chunk, else at its compressed row. */
  private storedEnd(runId: string): number {
    const chunk = this.statements.lastChunk!.get(runId) as { offset: number; data: string } | undefined;
    return chunk ? chunk.offset + chunk.data.length : (this.statements.replayEnd!.get(runId) as { end: number } | undefined)?.end ?? 0;
  }
  /** Stores `replay`, which ends at stream offset `end`, as a run's one compressed row in place of its chunks, in one short transaction. */
  private writeReplay(runId: string, replay: string, end: number): 'compacted' {
    const db = this.db!, statements = this.statements, data = replay ? encodeReplay(replay) : undefined;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (data) statements.writeReplay!.run(runId, end - replay.length, replay.length, REPLAY_ENCODING, data);
      else statements.deleteReplay!.run(runId);
      statements.deleteChunks!.run(runId);
      db.exec('COMMIT');
      return 'compacted';
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* The transaction already ended. */ }
      throw error;
    }
  }
  private vacuuming = false;
  /** In incremental mode, returns free pages to the file system a step at a time once more than storageMaintenance.idleVacuumMinBytes are free, until none are left. */
  private vacuumIdle(spent: () => boolean): { pages: number; more: boolean } {
    const info = this.pageInfo();
    let free = info.freelistCount, pages = 0;
    if (info.autoVacuum !== 2 || (!this.vacuuming && free * info.pageSize < storageMaintenance.idleVacuumMinBytes)) return { pages, more: false };
    this.vacuuming = true;
    while (free > 0) {
      this.db!.exec(`PRAGMA incremental_vacuum(${VACUUM_STEP_PAGES})`);
      const left = this.scalar('PRAGMA freelist_count');
      pages += free - left;
      if (left >= free) break;
      free = left;
      if (spent()) break;
    }
    if (free === 0) { this.vacuuming = false; this.checkpoint(); }
    return { pages, more: this.vacuuming };
  }
  /**
   * `aiws control maintenance vacuum`: returns every free page to the file system now. A database that is not in
   * incremental mode yet gets its one full VACUUM, which needs free disk space and blocks the service while it runs.
   */
  async vacuum(): Promise<VacuumReport> {
    if (this.closed || !this.db) throw new ControlError('The control database is closed.', 409);
    // The WAL goes into the file first, so the sizes before and after compare the whole database.
    const started = performance.now(); this.checkpoint();
    const before = this.pageInfo();
    let mode: VacuumReport['mode'] = 'incremental';
    if (before.autoVacuum !== 2) {
      const plan = fullVacuumPlan(before, () => storageMaintenance.freeDiskBytes(this.directory), true);
      if (!plan.run) throw new ControlError(`Not enough free disk space to compact ${CONTROL_DATABASE_FILE}: it needs about ${megabytes(plan.neededBytes)}.`, 409);
      mode = 'full';
      try { this.fullVacuum(before); } catch (error) { throw new ControlError(`Compacting ${CONTROL_DATABASE_FILE} failed: ${(error as Error).message}`, 409); }
    } else {
      // Steps with pauses between them, so saves and requests go on meanwhile.
      for (let free = before.freelistCount; free > 0;) {
        this.db.exec(`PRAGMA incremental_vacuum(${VACUUM_STEP_PAGES * 4})`);
        const left = this.scalar('PRAGMA freelist_count');
        if (left >= free) break;
        free = left;
        await new Promise((resolve) => setImmediate(resolve));
        if (this.closed || !this.db) throw new ControlError('The control database was closed during the vacuum.', 409);
      }
      this.vacuuming = false; this.checkpoint();
    }
    const after = this.pageInfo(), wal = `${this.path}-wal`;
    return { mode, durationMs: Math.round(performance.now() - started), before: { fileBytes: before.fileBytes, freeBytes: before.freelistCount * before.pageSize },
      after: { fileBytes: after.fileBytes, freeBytes: after.freelistCount * after.pageSize, walBytes: existsSync(wal) ? statSync(wal).size : 0 } };
  }
  /**
   * At startup, before the service listens: the first start of this version copies the database before replays an older
   * version wrote are rewritten, then a large file with much free space gets the one full VACUUM that turns on
   * incremental vacuum. Both are skipped when the disk is too full, and tried again at the next start.
   */
  private prepareStorage(fresh: boolean): void {
    if (this.getMeta(REPLAY_BACKUP_AT_META) !== undefined) this.replaysWritable = true;
    // A new database, or one without chunks, holds nothing an older version wrote.
    else if (fresh || !this.statements.nextChunkRun!.get('')) { this.setMeta(REPLAY_BACKUP_AT_META, new Date().toISOString()); this.replaysWritable = true; }
    else this.replaysWritable = this.backUp();
    const info = this.pageInfo();
    if (info.autoVacuum === 2) return;
    const plan = fullVacuumPlan(info, () => storageMaintenance.freeDiskBytes(this.directory));
    if (plan.reason === 'disk') this.log(`Skipped the one-time compaction of ${CONTROL_DATABASE_FILE} (${megabytes(info.fileBytes)}, ${megabytes(info.freelistCount * info.pageSize)} free in it): it needs about ${megabytes(plan.neededBytes)} of free disk space. It is tried again at the next start.`);
    if (plan.run) { try { this.fullVacuum(info); } catch { /* Logged; the database is unchanged. */ } }
  }
  /** Copies the database, without its free pages, to control.db.pre-compaction. Returns whether the copy exists; without one, stored replays stay as they are. */
  private backUp(): boolean {
    const target = `${this.path}.pre-compaction`, info = this.pageInfo(), needed = (info.pageCount - info.freelistCount) * info.pageSize + BACKUP_RESERVE;
    let free = Infinity;
    try { free = storageMaintenance.freeDiskBytes(this.directory); } catch { /* Unknown: a full disk fails the copy instead. */ }
    if (free < needed) { this.log(`Stored terminal replays are not compacted yet: the backup of ${CONTROL_DATABASE_FILE} taken first needs about ${megabytes(needed)} of free disk space. It is tried again at the next start.`); return false; }
    const started = performance.now();
    try {
      backupDatabase(this.db!, target);
      this.update((tables) => { tables.meta.set(REPLAY_BACKUP_AT_META, new Date().toISOString()); tables.meta.set(REPLAY_BACKUP_FILE_META, basename(target)); });
      this.log(`Backed up ${CONTROL_DATABASE_FILE} to ${basename(target)} (${megabytes(statSync(target).size)} in ${((performance.now() - started) / 1000).toFixed(1)} s) before compacting the stored terminal replays. Delete it once the app works as expected.`);
      return true;
    } catch (error) {
      this.log(`Stored terminal replays are not compacted yet: backing up ${CONTROL_DATABASE_FILE} failed (${(error as Error).message}). It is tried again at the next start.`);
      return false;
    }
  }
  /** The one full VACUUM that turns on incremental vacuum. It blocks the service while it runs: seconds for a large file. A failure leaves the database as it was. */
  private fullVacuum(before: PageInfo): void {
    const started = performance.now();
    this.log(`Compacting ${CONTROL_DATABASE_FILE} once to turn on incremental vacuum: ${megabytes(before.fileBytes)}, of which ${megabytes(before.freelistCount * before.pageSize)} free.`);
    try { this.db!.exec('PRAGMA auto_vacuum = INCREMENTAL; VACUUM'); this.checkpoint(); }
    catch (error) { this.log(`Compacting ${CONTROL_DATABASE_FILE} failed, so it stays as it was: ${(error as Error).message}`); throw error; }
    this.log(`Compacted ${CONTROL_DATABASE_FILE} in ${((performance.now() - started) / 1000).toFixed(1)} s: ${megabytes(before.fileBytes)} to ${megabytes(statSync(this.path).size)}.`);
  }
  /** Moves the WAL into the database and empties it; a reader still using the WAL just leaves it for a later checkpoint. */
  private checkpoint(): void { this.db!.exec('PRAGMA wal_checkpoint(TRUNCATE)'); }
  private scalar(sql: string): number { return scalar(this.db!, sql); }
  private pageInfo(): PageInfo {
    return { autoVacuum: this.scalar('PRAGMA auto_vacuum'), pageSize: this.scalar('PRAGMA page_size'), pageCount: this.scalar('PRAGMA page_count'), freelistCount: this.scalar('PRAGMA freelist_count'), fileBytes: statSync(this.path).size };
  }
  /** Maintenance notices go to the service log (logs/errors.log) and to stderr, which `aiws control serve` shows. */
  private log(message: string): void {
    new ErrorLog(this.directory).write({ source: 'server', message });
    process.stderr.write(`AIWS: ${message}\n`);
  }
  /** The state as stored on disk (database and settings file). */
  readPersisted(): ControlState { if (!this.db) throw new Error('Control store is closed.'); return this.load(false); }
  /** The raw stored content, for verifying that an operation wrote nothing. */
  persistedSnapshot(): string {
    if (!this.db) return '';
    // Every table but the compressed replays, whose rows appear as their text.
    const tables = (this.db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'terminal_replays' ORDER BY name").all() as Array<{ name: string }>)
      .map(({ name }) => [name, this.db!.prepare(`SELECT * FROM ${name} ORDER BY 1, 2`).all()]);
    // A check for some output finds it in a chunk or in a compressed replay.
    const replays = (this.db.prepare('SELECT run_id, offset, length, encoding, data FROM terminal_replays ORDER BY run_id').all() as Array<{ encoding: string; data: Uint8Array }>)
      .map(({ data, ...row }) => ({ ...row, text: decodeReplay(row.encoding, data) }));
    return JSON.stringify([tables, replays, existsSync(this.settingsPath) ? readFileSync(this.settingsPath, 'utf8') : null]);
  }
  snapshot(): ControlState { return structuredClone(this.state); }
  close(failed = false): void {
    if (!failed && !this.closed && this.state) { try { this.save(); } catch { /* Keep releasing the lock. */ } }
    this.closed = true;
    if (this.lockTimer) { clearInterval(this.lockTimer); this.lockTimer = undefined; }
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = undefined; }
    if (this.maintenanceTimer) { clearTimeout(this.maintenanceTimer); this.maintenanceTimer = undefined; }
    if (this.evictionTimer) { clearTimeout(this.evictionTimer); this.evictionTimer = undefined; }
    this.recordPages?.searchIndex?.close();
    try { this.db?.close(); } catch { /* Already closed. */ }
    this.db = undefined;
    try {
      if (this.ownsLock()) unlinkSync(this.lockPath);
    } catch { /* Already released. */ }
  }
}

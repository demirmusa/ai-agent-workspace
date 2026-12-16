import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { ControlStore, databaseStatistics, decodeReplay, encodeReplay, fullVacuumPlan, REPLAY_ENCODING, RETAINED_REPLAY_LIMIT, replayTail, storageMaintenance, TERMINAL_REPLAY_LIMIT, type PageInfo } from '../store.js';
import { startControlServer, type RunningControlServer } from '../server.js';
import type { ProjectTerminal, Run, Task } from '../types.js';

const roots: string[] = [], stores: ControlStore[] = [], servers: RunningControlServer[] = [];
const limits = { ...storageMaintenance };
const directory = () => { const root = mkdtempSync(join(tmpdir(), 'aiws-replays-')); roots.push(root); return root; };
const open = (root: string) => { const store = new ControlStore(root); stores.push(store); return store; };
const close = (store: ControlStore) => { store.close(); stores.splice(stores.indexOf(store), 1); };
const reopen = (store: ControlStore) => { close(store); return open(store.directory); };
const DAY = 86_400_000, MB = 1024 * 1024;
const iso = (time: number) => new Date(time).toISOString();
/** Past the grace a closing PTY gets before its finished replay is compacted. */
const later = () => Date.now() + 2 * 60_000;
const task = (id: string): Task => ({ id, projectId: 'project_1', title: id, description: '', status: 'done', priority: 0, provider: 'codex', dependsOn: [], createdAt: iso(Date.now()), updatedAt: iso(Date.now()) } as unknown as Task);
const run = (id: string, taskId: string, finishedAt: number | null = Date.now()): Run => ({ id, taskId, provider: 'codex', status: finishedAt === null ? 'running' : 'completed', startedAt: iso((finishedAt ?? Date.now()) - 60_000), finishedAt: finishedAt === null ? null : iso(finishedAt), exitCode: finishedAt === null ? null : 0, executionMode: 'native', terminalMode: 'pty', pendingCommands: [], continuation: 0 });
const terminal = (id: string, finishedAt: number | null = Date.now()): ProjectTerminal => ({ ...run(id, '', finishedAt), projectId: 'project_1', terminalKind: 'shell', title: 'Terminal' } as unknown as ProjectTerminal);
/** Terminal output with colors, cursor movement and wide characters, `size` characters long. */
const output = (size: number, seed = 'x') => { let text = ''; for (let line = 0; text.length < size; line++) text += `\u001b[3${line % 8}m${seed} line ${line} héllo 🚀\u001b[0m \u001b[2K\u001b[1G${'.'.repeat(line % 40)}\r\n`; return text.slice(0, size); };
const rows = (store: ControlStore, table: 'terminal_chunks' | 'terminal_replays', runId: string) => {
  const db = new DatabaseSync(store.path, { readOnly: true });
  try { return db.prepare(`SELECT * FROM ${table} WHERE run_id = ?`).all(runId) as Array<Record<string, unknown>>; } finally { db.close(); }
};
/** Runs maintenance steps until no work is left, as the idle timer would. */
const drain = (store: ControlStore, now = later(), budget = 25) => {
  const total = { compacted: 0, trimmed: 0, removed: 0, vacuumedPages: 0, steps: 0 };
  for (let more = true; more;) { const step = store.maintain(budget, now); more = step.more; total.steps++; total.compacted += step.compacted; total.trimmed += step.trimmed; total.removed += step.removed; total.vacuumedPages += step.vacuumedPages; if (total.steps > 10_000) throw new Error('Maintenance never finished'); }
  return total;
};
/** Turns a database this version wrote into one an older version left: no compressed replays, no backup marker, no incremental vacuum. */
const makeOlder = (path: string) => {
  const db = new DatabaseSync(path);
  db.exec("DROP TABLE terminal_replays; DELETE FROM meta WHERE key = 'replay-backup'; PRAGMA auto_vacuum = NONE; VACUUM; PRAGMA wal_checkpoint(TRUNCATE)"); db.close();
};
beforeEach(() => { vi.spyOn(process.stderr, 'write').mockImplementation(() => true); });
afterEach(async () => {
  vi.restoreAllMocks(); Object.assign(storageMaintenance, limits);
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('terminal replay storage', () => {
  it('encodes a replay as deflate and decodes it back with its colors and wide characters, and cuts a replay at a sequence boundary', () => {
    const text = output(200_000), data = encodeReplay(text);
    expect(data.length).toBeLessThan(Buffer.byteLength(text) / 5);
    expect(decodeReplay(REPLAY_ENCODING, data)).toBe(text);
    expect(() => decodeReplay('br', data)).toThrow('Unknown terminal replay encoding: br');
    expect(replayTail('short', 10)).toBe('short');
    // The cut moves to the next escape sequence or line start, so no half sequence is printed.
    expect(replayTail('abcdef\u001b[31mred', 10)).toBe('\u001b[31mred');
    expect(replayTail('abcdef\r\nline', 8)).toBe('line');
    expect(replayTail('x'.repeat(1000), 10)).toBe('x'.repeat(10));
    // Never inside a sequence that is still open at the cut (here a long window title), nor between the halves of a surrogate pair.
    expect(replayTail(`${'a'.repeat(100)}\u001b]0;${'t'.repeat(400)}\u0007${'b'.repeat(50)}`, 200)).toBe('b'.repeat(50));
    expect(replayTail('🚀'.repeat(1000), 11)).toBe('🚀'.repeat(5));
    // Making room for the restored state moves the cut past a sequence's start: it moves on to the sequence's end, not into it.
    const room = `\u001b[?1049h${'p'.repeat(100)}abc\u001b[?25l${'x'.repeat(21)}`;
    expect(replayTail(room, 30)).toBe(`\u001b[?1049h\u001b[?25l${'x'.repeat(16)}`);
    // The kept part starts in the drawing state the dropped part left: the alternate screen an agent opened at its
    // start, its scroll region and a hidden cursor. Modes that were turned back off, or that only concern input, are not repeated.
    const agent = '\u001b[?1049h\u001b[?1000;1006h\u001b[2;20r\u001b[?25l' + 'frame '.repeat(100) + '\u001b[Hlast';
    expect(replayTail(agent, 30)).toBe('\u001b[?1049h\u001b[2;20r\u001b[?25l\u001b[Hlast');
    expect(replayTail(agent, 30).length).toBeLessThanOrEqual(30);
    expect(replayTail('\u001b[?1049h\u001b[5;9r\u001b[?25lold\u001b[?1049l\u001b[?25h' + 'y'.repeat(100), 20)).toBe('y'.repeat(20));
  });

  it('compacts a finished replay into one row and reads it together with the chunks written after it, across restarts', () => {
    let store = open(directory());
    store.state.tasks.push(task('task_a')); store.state.runs.push(run('run_a', 'task_a', null), run('run_live', 'task_a', null));
    const first = output(30_000, 'a');
    store.appendTerminal(store.state.runs[0]!, first.slice(0, 10_000)); store.save(); store.appendTerminal(store.state.runs[0]!, first.slice(10_000)); store.save();
    store.appendTerminal(store.state.runs[1]!, 'still running'); store.save();
    Object.assign(store.state.runs[0]!, { status: 'completed', finishedAt: iso(Date.now()), exitCode: 0 }); store.save();
    // A closing PTY may still flush output: nothing is compacted during the grace period.
    expect(store.maintain(25, Date.now())).toMatchObject({ compacted: 0 });
    expect(store.maintain(25, later())).toMatchObject({ compacted: 1, more: false });
    expect(rows(store, 'terminal_chunks', 'run_a')).toHaveLength(0);
    expect(rows(store, 'terminal_replays', 'run_a')).toEqual([expect.objectContaining({ offset: 0, length: 30_000, encoding: 'deflate' })]);
    expect(store.terminalOutput(store.state.runs[0]!)).toBe(first);
    // A live run's chunks are never touched.
    expect(rows(store, 'terminal_chunks', 'run_live')).toHaveLength(1); expect(rows(store, 'terminal_replays', 'run_live')).toHaveLength(0);
    // The run continues: new output is appended as chunks after the compressed row.
    Object.assign(store.state.runs[0]!, { status: 'running', finishedAt: null, exitCode: null });
    store.appendTerminal(store.state.runs[0]!, '\u001b[32mmore\u001b[0m'); store.save();
    expect(store.terminalOutput(store.state.runs[0]!)).toBe(`${first}\u001b[32mmore\u001b[0m`);
    store = reopen(store);
    expect(rows(store, 'terminal_chunks', 'run_a')).toEqual([expect.objectContaining({ offset: 30_000 })]);
    expect(store.terminalOutput(store.state.runs[0]!)).toBe(`${first}\u001b[32mmore\u001b[0m`);
    expect(store.state.runs[0]!.terminalLength).toBe(30_013);
    Object.assign(store.state.runs[0]!, { status: 'failed', finishedAt: iso(Date.now()), exitCode: 1 }); store.save(); delete store.state.runs[0]!.terminalOutput;
    expect(store.maintain(25, later())).toMatchObject({ compacted: 1 });
    expect(rows(store, 'terminal_chunks', 'run_a')).toHaveLength(0);
    expect(rows(store, 'terminal_replays', 'run_a')).toEqual([expect.objectContaining({ offset: 0, length: 30_013 })]);
    store = reopen(store);
    expect(store.terminalOutput(store.state.runs[0]!)).toBe(`${first}\u001b[32mmore\u001b[0m`);
    expect(store.persistedSnapshot()).toContain('more');
  });

  it('drops a compressed row once a restarted terminal has written a whole replay after it', () => {
    const store = open(directory());
    store.state.terminals.push(terminal('shell_a'));
    store.appendTerminal(store.state.terminals[0]!, output(600_000, 'before')); store.save();
    store.maintain(25, later());
    expect(rows(store, 'terminal_replays', 'shell_a')).toHaveLength(1);
    Object.assign(store.state.terminals[0]!, { status: 'running', finishedAt: null });
    const after = output(1_100_000, 'after');
    for (let start = 0; start < after.length; start += 100_000) { store.appendTerminal(store.state.terminals[0]!, after.slice(start, start + 100_000)); store.save(); }
    expect(rows(store, 'terminal_replays', 'shell_a')).toHaveLength(0);
    delete store.state.terminals[0]!.terminalOutput;
    expect(store.terminalOutput(store.state.terminals[0]!)).toBe(after.slice(-TERMINAL_REPLAY_LIMIT));
  });

  it('keeps only the end of an old task run replay, keeps project terminals and recent runs whole, and keeps everything with retention 0', () => {
    let store = open(directory());
    const now = Date.now(), long = output(300_000, 'old');
    store.state.tasks.push(task('task_a'));
    store.state.runs.push(run('run_old', 'task_a', now - 20 * DAY), run('run_recent', 'task_a', now - 2 * DAY));
    store.state.terminals.push(terminal('shell_old', now - 20 * DAY));
    for (const item of [...store.state.runs, ...store.state.terminals]) store.appendTerminal(item, long);
    store.save();
    expect(drain(store, now)).toMatchObject({ compacted: 3 });
    const kept = store.terminalOutput(store.state.runs[0]!);
    expect(kept.length).toBeLessThanOrEqual(RETAINED_REPLAY_LIMIT); expect(kept.length).toBeGreaterThan(RETAINED_REPLAY_LIMIT - 256);
    expect(long.endsWith(kept)).toBe(true); expect(kept.startsWith('\u001b')).toBe(true);
    expect(rows(store, 'terminal_replays', 'run_old')[0]).toMatchObject({ offset: 300_000 - kept.length, length: kept.length });
    expect(store.terminalOutput(store.state.runs[1]!)).toBe(long);
    expect(store.terminalOutput(store.state.terminals[0]!)).toBe(long);
    // The hourly check trims a run once it passes the retention.
    expect(drain(store, now + 15 * DAY)).toMatchObject({ trimmed: 1, compacted: 0 });
    expect(store.terminalOutput(store.state.runs[1]!).length).toBeLessThanOrEqual(RETAINED_REPLAY_LIMIT);
    expect(store.terminalOutput(store.state.terminals[0]!)).toBe(long);

    store = open(directory());
    store.state.settings.replayRetentionDays = 0;
    store.state.tasks.push(task('task_a')); store.state.runs.push(run('run_old', 'task_a', now - 400 * DAY));
    store.appendTerminal(store.state.runs[0]!, long); store.save();
    expect(drain(store, now)).toMatchObject({ compacted: 1, trimmed: 0 });
    expect(store.terminalOutput(store.state.runs[0]!)).toBe(long);
    expect(drain(store, now + 400 * DAY)).toMatchObject({ trimmed: 0 });
    expect(TERMINAL_REPLAY_LIMIT).toBeGreaterThan(RETAINED_REPLAY_LIMIT);
  });

  it('converts the chunks an older version left in small batches after a backup, resumes after a restart and drops chunks without a run', () => {
    const root = directory(); let store = open(root);
    store.state.tasks.push(task('task_a'));
    for (let index = 0; index < 5; index++) store.state.runs.push(run(`run_${index}`, 'task_a'));
    store.state.runs.push(run('run_live', 'task_a', null)); store.state.terminals.push(terminal('shell_a'));
    for (const item of [...store.state.runs, ...store.state.terminals]) for (let chunk = 0; chunk < 4; chunk++) { store.appendTerminal(item, output(5_000, `${item.id}-${chunk}`)); store.save(); }
    const expected = new Map([...store.state.runs, ...store.state.terminals].map((item) => [item.id, store.terminalOutput(item)]));
    close(store);
    makeOlder(join(root, 'control.db'));
    const raw = new DatabaseSync(join(root, 'control.db')); raw.prepare("INSERT INTO terminal_chunks (run_id, offset, data) VALUES ('run_gone', 0, 'orphan')").run(); raw.close();

    store = open(root);
    const backup = join(root, 'control.db.pre-compaction');
    expect(existsSync(backup)).toBe(true);
    expect(JSON.parse(store.getMeta('replay-backup')!)).toMatchObject({ file: 'control.db.pre-compaction' });
    expect(readFileSync(join(root, 'logs', 'errors.log'), 'utf8')).toContain('Backed up control.db to control.db.pre-compaction');
    // A zero budget handles one replay per step.
    expect(store.maintain(0, later())).toMatchObject({ more: true });
    expect(store.maintain(0, later())).toMatchObject({ more: true });
    const backupTime = statSync(backup).mtimeMs;
    store = reopen(store);
    expect(statSync(backup).mtimeMs).toBe(backupTime);
    const rest = drain(store, later(), 0);
    expect(rest.compacted + rest.removed).toBe(5); expect(rest.steps).toBeGreaterThanOrEqual(5);
    for (const item of [...store.state.runs, ...store.state.terminals]) {
      expect(store.terminalOutput(item)).toBe(expected.get(item.id));
      expect(rows(store, 'terminal_chunks', item.id)).toHaveLength(item.id === 'run_live' ? 4 : 0);
      expect(rows(store, 'terminal_replays', item.id)).toHaveLength(item.id === 'run_live' ? 0 : 1);
    }
    expect(rows(store, 'terminal_chunks', 'run_gone')).toHaveLength(0);
    // The backup still holds the replays as the older version wrote them.
    const copy = new DatabaseSync(backup, { readOnly: true });
    try { expect(copy.prepare('SELECT COUNT(DISTINCT run_id) AS runs FROM terminal_chunks').get()).toEqual({ runs: 8 }); } finally { copy.close(); }
    expect(databaseStatistics(store.path).replays).toMatchObject({ count: 7, compressed: 6, chunks: 4, orphaned: 0 });
  });

  it('deletes the replay of a deleted task, run or terminal in either format', () => {
    let store = open(directory());
    store.state.tasks.push(task('task_a'), task('task_b'));
    store.state.runs.push(run('run_compact', 'task_a'), run('run_mixed', 'task_a'), run('run_chunks', 'task_b', null)); store.state.terminals.push(terminal('shell_a'));
    for (const item of [...store.state.runs, ...store.state.terminals]) store.appendTerminal(item, `output of ${item.id}`);
    store.save(); store.maintain(25, later());
    Object.assign(store.state.runs[1]!, { status: 'running', finishedAt: null }); store.appendTerminal(store.state.runs[1]!, ' and more'); store.save();
    expect(rows(store, 'terminal_replays', 'run_mixed')).toHaveLength(1); expect(rows(store, 'terminal_chunks', 'run_mixed')).toHaveLength(1);
    store.state.tasks = store.state.tasks.filter((item) => item.id !== 'task_a'); store.state.runs = store.state.runs.filter((item) => item.taskId !== 'task_a'); store.state.terminals = [];
    store.save(); store = reopen(store);
    for (const id of ['run_compact', 'run_mixed', 'shell_a']) { expect(rows(store, 'terminal_replays', id)).toHaveLength(0); expect(rows(store, 'terminal_chunks', id)).toHaveLength(0); }
    expect(store.persistedSnapshot()).not.toContain('output of run_compact');
    expect(store.terminalOutput(store.state.runs[0]!)).toBe('output of run_chunks');
  });
});

describe('database vacuum', () => {
  const info = (change: Partial<PageInfo> = {}): PageInfo => ({ autoVacuum: 0, pageSize: 4096, pageCount: 230_000, freelistCount: 80_000, fileBytes: 230_000 * 4096, ...change });
  const disk = (bytes: number) => vi.fn(() => bytes);

  it('runs the one full VACUUM at startup only for a large file with over 20% free pages and enough free disk', () => {
    const live = (230_000 - 80_000) * 4096;
    expect(fullVacuumPlan(info(), disk(10_000 * MB))).toEqual({ run: true, reason: null, neededBytes: 2 * live });
    expect(fullVacuumPlan(info({ autoVacuum: 2 }), disk(10_000 * MB))).toMatchObject({ run: false, reason: 'incremental' });
    expect(fullVacuumPlan(info({ fileBytes: 90 * MB }), disk(10_000 * MB))).toMatchObject({ run: false, reason: 'small' });
    expect(fullVacuumPlan(info({ freelistCount: 40_000 }), disk(10_000 * MB))).toMatchObject({ run: false, reason: 'few free pages' });
    // It needs a temporary copy and a WAL of the live pages, and never less than the file's size.
    expect(fullVacuumPlan(info(), disk(2 * live - 1))).toMatchObject({ run: false, reason: 'disk', neededBytes: 2 * live });
    expect(fullVacuumPlan(info({ freelistCount: 200_000 }), disk(info().fileBytes - 1))).toMatchObject({ run: false, reason: 'disk', neededBytes: info().fileBytes });
    // Asked for explicitly, size and free pages do not matter; free disk still does. The disk is looked at last.
    expect(fullVacuumPlan(info({ fileBytes: 90 * MB, freelistCount: 1 }), disk(10_000 * MB), true)).toMatchObject({ run: true });
    expect(fullVacuumPlan(info(), disk(0), true)).toMatchObject({ run: false, reason: 'disk' });
    const unused = disk(0); fullVacuumPlan(info({ fileBytes: 90 * MB }), unused); expect(unused).not.toHaveBeenCalled();
  });

  it('turns an older database to incremental vacuum once at startup after a backup, returns free pages while idle, and skips both on a full disk', async () => {
    Object.assign(storageMaintenance, { vacuumMinBytes: 0, idleVacuumMinBytes: 64 * 1024 });
    const build = () => {
      const root = directory(), store = open(root);
      store.state.tasks.push(task('task_a')); store.state.runs.push(run('run_a', 'task_a'), run('run_b', 'task_a'));
      for (let chunk = 0; chunk < 40; chunk++) { for (const item of store.state.runs) store.appendTerminal(item, output(20_000, `${item.id}-${chunk}`)); store.save(); }
      close(store); makeOlder(join(root, 'control.db'));
      // Free pages, as deleted runs leave them.
      const raw = new DatabaseSync(join(root, 'control.db')); raw.exec("DELETE FROM terminal_chunks WHERE run_id = 'run_b'; PRAGMA wal_checkpoint(TRUNCATE)"); raw.close();
      expect(databaseStatistics(join(root, 'control.db'))).toMatchObject({ autoVacuum: 'none', freelistCount: expect.any(Number) });
      return root;
    };
    // A full disk: no backup, so no replay is rewritten, and no VACUUM; both are logged and tried again later.
    const full = build();
    storageMaintenance.freeDiskBytes = () => 0;
    let store = open(full);
    expect(existsSync(join(full, 'control.db.pre-compaction'))).toBe(false);
    expect(store.maintain(25, later())).toMatchObject({ compacted: 0 });
    expect(databaseStatistics(store.path).autoVacuum).toBe('none');
    expect(readFileSync(join(full, 'logs', 'errors.log'), 'utf8')).toMatch(/backup of control\.db taken first needs about [\d.]+ MB of free disk space[\s\S]*Skipped the one-time compaction/);
    await expect(store.vacuum()).rejects.toThrow('Not enough free disk space');
    close(store);

    Object.assign(storageMaintenance, { freeDiskBytes: limits.freeDiskBytes });
    const root = build(), before = databaseStatistics(join(root, 'control.db'));
    store = open(root);
    const after = databaseStatistics(store.path);
    expect(existsSync(join(root, 'control.db.pre-compaction'))).toBe(true);
    expect(after).toMatchObject({ autoVacuum: 'incremental', freelistCount: 0 });
    expect(after.fileBytes).toBeLessThan(before.fileBytes);
    expect(readFileSync(join(root, 'logs', 'errors.log'), 'utf8')).toMatch(/Compacting control\.db once[\s\S]*Compacted control\.db in/);
    // Compaction frees the chunk pages; idle steps return them to the file system.
    const work = drain(store);
    expect(work.compacted).toBe(1); expect(work.vacuumedPages).toBeGreaterThan(0);
    expect(databaseStatistics(store.path).freelistCount).toBe(0);
    expect(databaseStatistics(store.path).fileBytes).toBeLessThan(after.fileBytes / 3);
    // The second start finds nothing to do.
    store = reopen(store);
    expect(readFileSync(join(root, 'logs', 'errors.log'), 'utf8').match(/Compacting control\.db once/g)).toHaveLength(1);
    expect(store.terminalOutput(store.state.runs[0]!)).toHaveLength(40 * 20_000);
  });

  it('vacuums on demand: incremental steps in incremental mode, the full VACUUM on an older database', async () => {
    const root = directory(); let store = open(root);
    store.state.tasks.push(task('task_a')); store.state.runs.push(run('run_a', 'task_a'));
    for (let chunk = 0; chunk < 20; chunk++) { store.appendTerminal(store.state.runs[0]!, output(20_000, `${chunk}`)); store.save(); }
    store.state.runs = []; store.save();
    expect(databaseStatistics(store.path).freelistCount).toBeGreaterThan(0);
    const incremental = await store.vacuum();
    expect(incremental).toMatchObject({ mode: 'incremental', after: { freeBytes: 0, walBytes: 0 } });
    expect(incremental.after.fileBytes).toBeLessThan(incremental.before.fileBytes);
    close(store); makeOlder(join(root, 'control.db'));
    store = open(root);
    const full = await store.vacuum();
    expect(full).toMatchObject({ mode: 'full', after: { freeBytes: 0 } });
    expect(databaseStatistics(store.path).autoVacuum).toBe('incremental');
  });

  it('serves the vacuum and the retention setting over HTTP', async () => {
    const root = directory(), dataDir = join(root, 'data'); mkdirSync(dataDir);
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ maxConcurrent: 4 }));
    const server = await startControlServer({ port: 0, dataDir, staticDir: root }); servers.push(server);
    expect(server.service.store.state.settings.replayRetentionDays).toBe(14);
    const patch = await fetch(`${server.url}/api/settings`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ replayRetentionDays: 7 }) });
    expect(((await patch.json()) as { replayRetentionDays: number }).replayRetentionDays).toBe(7);
    for (const value of [-1, 1.5, '7', 4000]) expect(() => server.service.updateSettings({ replayRetentionDays: value })).toThrow('replayRetentionDays');
    expect(server.service.updateSettings({ maxConcurrent: 5 }).replayRetentionDays).toBe(7);
    const vacuum = await fetch(`${server.url}/api/system/vacuum`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(vacuum.status).toBe(200);
    expect(await vacuum.json()).toMatchObject({ mode: 'incremental', after: { freeBytes: 0 } });
  });
});

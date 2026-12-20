import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import headless, { type IBufferCell, type Terminal } from '@xterm/headless';
import { ControlStore, databaseStatistics, decodeReplay, encodeReplay, fullVacuumPlan, REPLAY_ENCODING, RETAINED_REPLAY_LIMIT, storageMaintenance, TERMINAL_REPLAY_LIMIT, type PageInfo } from '../store.js';
import { replayCut, replayTail } from '../replay-cut.js';
import { startControlServer, type RunningControlServer } from '../server.js';
import { terminalSize, type ProjectTerminal, type Run, type Task } from '../types.js';
import { BATCH } from '../db/work-queries.js';
import { writeV1Database } from './fixtures/db-v1.js';

const roots: string[] = [], stores: ControlStore[] = [], servers: RunningControlServer[] = [];
const limits = { ...storageMaintenance };
const directory = () => { const root = mkdtempSync(join(tmpdir(), 'aiws-replays-')); roots.push(root); return root; };
/** Opens the store with the project the test tasks and terminals belong to: a record is stored only while its project is. */
const open = (root: string) => {
  const store = new ControlStore(root); stores.push(store);
  if (!store.state.projects.some((project) => project.id === 'project_1')) { store.state.projects.push({ id: 'project_1', name: 'Project', description: '', repositoryPath: root, connection: null, createdAt: iso(0), updatedAt: iso(0) }); store.save(); }
  return store;
};
const close = (store: ControlStore) => { store.close(); stores.splice(stores.indexOf(store), 1); };
const reopen = (store: ControlStore) => { close(store); return open(store.directory); };
const DAY = 86_400_000, MB = 1024 * 1024;
const iso = (time: number) => new Date(time).toISOString();
/** Past the grace a closing PTY gets before its finished replay is compacted. */
const later = () => Date.now() + 2 * 60_000;
const task = (id: string): Task => ({ id, projectId: 'project_1', title: id, description: '', status: 'done', priority: 0, provider: 'codex', dependsOn: [], autoStart: false, currentRunId: null, createdAt: iso(Date.now()), updatedAt: iso(Date.now()) });
const run = (id: string, taskId: string, finishedAt: number | null = Date.now()): Run => ({ id, taskId, provider: 'codex', status: finishedAt === null ? 'running' : 'completed', startedAt: iso((finishedAt ?? Date.now()) - 60_000), finishedAt: finishedAt === null ? null : iso(finishedAt), exitCode: finishedAt === null ? null : 0, executionMode: 'native', terminalMode: 'pty', pendingCommands: [], continuation: 0 });
const terminal = (id: string, finishedAt: number | null = Date.now()): ProjectTerminal => ({ ...run(id, '', finishedAt), projectId: 'project_1', terminalKind: 'shell', title: 'Terminal' } as unknown as ProjectTerminal);
/** Terminal output with colors, cursor movement and wide characters, `size` characters long. */
const output = (size: number, seed = 'x') => { let text = ''; for (let line = 0; text.length < size; line++) text += `\u001b[3${line % 8}m${seed} line ${line} héllo 🚀\u001b[0m \u001b[2K\u001b[1G${'.'.repeat(line % 40)}\r\n`; return text.slice(0, size); };
const rows = (store: ControlStore, table: 'terminal_chunks' | 'terminal_replays', runId: string) => {
  const db = new DatabaseSync(store.path, { readOnly: true });
  try { return db.prepare(`SELECT * FROM ${table} WHERE run_id = ?`).all(runId) as Array<Record<string, unknown>>; } finally { db.close(); }
};
/** Runs maintenance steps until no work is left, as the idle timer would, waiting for each cut replay to be rendered. */
const drain = async (store: ControlStore, now = later(), budget = 25) => {
  const total = { compacted: 0, trimmed: 0, removed: 0, vacuumedPages: 0, steps: 0 };
  for (let more = true; more;) { const step = store.maintain(budget, now); more = step.more; total.steps++; total.compacted += step.compacted; total.trimmed += step.trimmed; total.removed += step.removed; total.vacuumedPages += step.vacuumedPages; if (total.steps > 10_000) throw new Error('Maintenance never finished'); await step.waiting; }
  return total;
};
/**
 * Everything xterm.js draws a cell with besides its text: both colors with their palette, every style flag, the
 * underline's style and color, the hyperlink and the width. The underline's style and color and the hyperlink are only in
 * the internal cell data, which getCell() returns.
 */
const cellStyle = (screen: Terminal, cell: IBufferCell) => {
  const own = cell as IBufferCell & { getUnderlineStyle(): number; getUnderlineColorMode(): number; getUnderlineColor(): number; extended: { urlId: number } };
  const links = (screen as unknown as { _core: { _oscLinkService: { getLinkData(id: number): { uri: string } | undefined } } })._core._oscLinkService;
  return [cell.getFgColorMode(), cell.getFgColor(), cell.getBgColorMode(), cell.getBgColor(), cell.isBold(), cell.isDim(), cell.isItalic(), cell.isUnderline(), own.getUnderlineStyle(), own.getUnderlineColorMode(), own.getUnderlineColor(),
    cell.isBlink(), cell.isInverse(), cell.isInvisible(), cell.isStrikethrough(), cell.isOverline(), cell.getWidth(), own.extended.urlId ? links.getLinkData(own.extended.urlId)?.uri : ''].join(':');
};
/**
 * The final screen the Agent Console shows for a replay that ends at stream offset `end` (control-ui/terminal.js: the
 * size recorded at the replay's start, then each recorded resize inside it): the active screen, the cursor, each row's
 * text and each cell's style (cellStyle).
 */
const consoleScreen = async (replay: string, end: number, item: Run) => {
  const resizes = (item.terminalResizes?.length ?? 0) > 1 ? item.terminalResizes! : [], start = end - replay.length;
  const initial = resizes.filter((resize) => resize.offset <= start).at(-1) ?? resizes[0] ?? terminalSize(item);
  const screen = new headless.Terminal({ cols: initial.cols, rows: initial.rows, scrollback: 5000, allowProposedApi: true });
  const write = (data: string) => new Promise<void>((resolve) => screen.write(data, resolve));
  let from = 0;
  for (const resize of resizes.filter((step) => step.offset > start && step.offset < end)) { await write(replay.slice(from, resize.offset - start)); screen.resize(resize.cols, resize.rows); from = resize.offset - start; }
  await write(replay.slice(from));
  const buffer = screen.buffer.active, text: string[] = [], styles: string[] = [];
  for (let y = 0; y < screen.rows; y++) {
    const line = buffer.getLine(buffer.baseY + y)!; text.push(line.translateToString(false, 0, screen.cols).trimEnd());
    styles.push(Array.from({ length: screen.cols }, (_, x) => cellStyle(screen, line.getCell(x)!)).join(' '));
  }
  screen.dispose();
  return { buffer: buffer.type, cursor: [buffer.cursorX, buffer.cursorY], text, styles };
};
/**
 * A full-screen agent CLI as Claude Code or Codex draws one: on the alternate screen, a colored frame, an input box and a
 * status line drawn once, then `frames` frames that only rewrite the row that changed.
 */
const fullScreenAgent = (frames: number) => {
  let text = `\u001b[?1049h\u001b[?25l\u001b[2J\u001b[H\u001b[38;5;75m╭${'─'.repeat(78)}╮`;
  for (let row = 2; row < 24; row++) text += `\u001b[${row};1H│\u001b[${row};80H│`;
  text += `\u001b[24;1H╰${'─'.repeat(78)}╯\u001b[0m\u001b[26;1H\u001b[1;48;5;236m > ask anything \u001b[0m\u001b[30;1H\u001b[32m● model · 42% context\u001b[0m`;
  for (let frame = 0; frame < frames; frame++) text += `\u001b[${3 + (frame % 20)};3H\u001b[3${1 + (frame % 7)}mstep ${frame} ${'·'.repeat(frame % 50)}\u001b[0m\u001b[K\u001b[38;5;75m\u001b[${3 + (frame % 20)};80H│\u001b[0m`;
  return text;
};
/**
 * A full-screen agent CLI that fills its rows at 120 columns and is then made 80 columns wide, so its rows keep cells the
 * narrower screen hides; afterwards `frames` frames rewrite some rows and leave a background color set.
 */
const narrowedAgent = (frames: number) => {
  let text = '\u001b[?1049h\u001b[H';
  for (let row = 1; row <= 30; row++) text += `\u001b[${row};1H\u001b[3${1 + (row % 7)}m${String(row % 10).repeat(120)}`;
  const narrowed = text.length;
  for (let frame = 0; frame < frames; frame++) text += `\u001b[${3 + (frame % 10)};3H\u001b[0;1;48;2;30;40;50mstep ${frame} ${'·'.repeat(frame % 40)}\u001b[K`;
  return { text, narrowed };
};
/** A shell prints `lines` lines; then an agent CLI draws `frames` frames on the alternate screen and exits back to the shell. */
const shellThenAgent = (lines: number, frames: number) => {
  let text = '';
  for (let line = 0; line < lines; line++) text += `$ line ${line}\r\n`;
  text += '\u001b[?1049h\u001b[H';
  for (let frame = 0; frame < frames; frame++) text += `\u001b[${1 + (frame % 20)};1Hframe ${frame} ${'·'.repeat(frame % 50)}\u001b[K`;
  return `${text}\u001b[?1049l`;
};
/** An agent CLI that keeps its input box below a scroll region on the normal screen (as Codex does) and scrolls `lines` lines of output inside the region. */
const inlineAgent = (lines: number) => {
  let text = `\u001b[2J\u001b[22;1H\u001b[36m${'━'.repeat(60)}\u001b[0m\u001b[24;1H\u001b[1m› type here\u001b[0m\u001b[1;20r\u001b[?25l`;
  for (let line = 0; line < lines; line++) text += `\u001b[20;1H\n\u001b[3${1 + (line % 7)}mline ${line} ${'='.repeat(line % 40)}\u001b[0m`;
  return text;
};
/**
 * An agent CLI started from a shell that printed a hyperlink: on the alternate screen it draws a hyperlink that stays on
 * the screen, sets `modes`, then opens a hyperlink and sets the text style `style`, draws `frames` frames that keep both
 * (a cut falls among them) and a line that stays on the screen, closes the link, draws a few more frames without a reset
 * and, with `exit`, goes back to the shell's screen.
 */
const linkedAgent = (frames: number, style: string, modes = '', exit = false) => {
  const frame = (index: number) => `\u001b[${2 + (index % 20)};1H\u001b[1mstep\u001b[22m ${index}\u001b[K`;
  let text = '\u001b]8;;https://example.invalid/shell\u001b\\$ shell link\u001b]8;;\u001b\\\r\n\u001b[?1049h\u001b[H';
  text += `\u001b[27;1H\u001b[32m\u001b]8;id=top;https://example.invalid/top\u001b\\top link\u001b]8;;\u001b\\\u001b[0m${modes}`;
  for (let index = 0; index < 2_000; index++) text += frame(index);
  text += `\u001b]8;id=docs;https://example.invalid/docs\u001b\\\u001b[${style}m`;
  for (let index = 0; index < frames; index++) text += frame(2_000 + index);
  text += '\u001b[25;1Hsee the docs\u001b]8;;\u001b\\';
  for (let index = 0; index < 40; index++) text += frame(2_000 + frames + index);
  return exit ? `${text}\u001b[?1049l` : text;
};
/** Turns a database this version wrote into one an older version left: no compressed replays, no backup marker, no incremental vacuum. */
const makeOlder = (path: string) => {
  const db = new DatabaseSync(path);
  db.exec("DROP TABLE terminal_replays; DELETE FROM meta WHERE key LIKE 'replay-backup-%'; PRAGMA auto_vacuum = NONE; VACUUM; PRAGMA wal_checkpoint(TRUNCATE)"); db.close();
};
beforeEach(() => { vi.spyOn(process.stderr, 'write').mockImplementation(() => true); });
afterEach(async () => {
  vi.restoreAllMocks(); Object.assign(storageMaintenance, limits);
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('terminal replay storage', () => {
  it.each(['full', 'terminal'])('keeps pending output across a failed %s COMMIT and appends later data exactly once', async (mode) => {
    let store = open(directory());
    const shell = terminal('shell', null);
    store.state.terminals.push(shell); store.appendTerminal(shell, 'stored'); store.save();
    // A deferred foreign key fails at COMMIT, after all statements of the save have succeeded.
    const db = (store as unknown as { db: DatabaseSync }).db;
    db.exec(`CREATE TEMP TABLE parent (id INTEGER PRIMARY KEY);
      CREATE TEMP TABLE child (id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TEMP TRIGGER fail_commit AFTER INSERT ON terminal_chunks BEGIN INSERT INTO child VALUES (1); END;`);
    store.appendTerminal(shell, ' first');
    if (mode === 'full') expect(() => store.save()).toThrow(/FOREIGN KEY/);
    else store.commitPending();
    expect(rows(store, 'terminal_chunks', shell.id)).toHaveLength(1);
    db.exec('DROP TRIGGER fail_commit');
    delete shell.terminalOutput;
    expect(store.terminalOutput(shell)).toBe('stored first');
    store.appendTerminal(shell, ' second'); await store.flush();
    expect(rows(store, 'terminal_chunks', shell.id)).toHaveLength(2);
    store = reopen(store);
    expect(store.terminalOutput(store.state.terminals[0]!)).toBe('stored first second');
    expect(store.state.terminals[0]!.terminalLength).toBe('stored first second'.length);
  });

  it('retries a full save after a competing SQLite writer blocks BEGIN', async () => {
    const store = open(directory()), other = new DatabaseSync(store.path);
    (store as unknown as { db: DatabaseSync }).db.exec('PRAGMA busy_timeout = 0');
    try {
      other.exec('BEGIN IMMEDIATE');
      store.state.projects[0]!.name = 'After lock';
      expect(() => store.save()).toThrow(/locked/);
    } finally { other.close(); }
    await store.flush();
    expect(store.readPersisted().projects[0]!.name).toBe('After lock');
  });

  it('retains the chunk straddling a UTF-16 replay boundary and trims older chunks by offset', () => {
    let store = open(directory());
    const shell = terminal('shell', null), wide = '🚀'.repeat(300_000), tail = 'x'.repeat(750_000);
    store.state.terminals.push(shell);
    store.appendTerminal(shell, 'before'); store.save();
    store.appendTerminal(shell, wide); store.save();
    store.appendTerminal(shell, tail); store.save();
    expect(rows(store, 'terminal_chunks', shell.id).map((row) => row.offset)).toEqual(['before'.length, 'before'.length + wide.length]);
    store = reopen(store);
    expect(store.terminalOutput(store.state.terminals[0]!)).toBe((wide + tail).slice(-TERMINAL_REPLAY_LIMIT));
  });

  it('counts legacy replays in bytes and identifies owners before migration, even without a compressed table', () => {
    const path = writeV1Database(directory(), {
      records: { runs: [{ id: 'r1' }], terminals: [{ id: 't1' }] },
      chunks: { r1: 'hi', t1: '🚀', gone: '?' },
    });
    makeOlder(path);
    expect(databaseStatistics(path).replays).toEqual({
      count: 3, runs: 1, terminals: 1, orphaned: 1, compressed: 0, bytes: 7, chunks: 3,
      largest: { id: 't1', owner: 'terminals', chunks: 1, bytes: 4 },
    });
  });

  it('yields after a page of short stored replays and follows the cursor to a later orphan', async () => {
    const store = open(directory()), now = later(), encoded = encodeReplay('x');
    expect(databaseStatistics(store.path).replays).toMatchObject({ count: 0, bytes: 0, largest: null });
    store.state.tasks.push(task('task_a')); store.save();
    const ids = Array.from({ length: BATCH + 1 }, (_, index) => `r_${index}`);
    store.update((tables) => ids.forEach((id, index) => tables.runs.insertNew(run(id, 'task_a'), index)));
    const db = new DatabaseSync(store.path);
    try {
      db.exec('BEGIN');
      const insert = db.prepare('INSERT INTO terminal_replays (run_id, offset, length, encoding, data) VALUES (?, 0, 1, ?, ?)');
      for (const id of [...ids, 'z_orphan']) insert.run(id, REPLAY_ENCODING, encoded);
      db.exec('COMMIT');
    } finally { db.close(); }
    expect(store.maintain(0, now)).toMatchObject({ more: true, removed: 0 });
    expect(rows(store, 'terminal_replays', 'z_orphan')).toHaveLength(1);
    expect(await drain(store, now, 0)).toMatchObject({ removed: 1, trimmed: 0 });
    expect(databaseStatistics(store.path).replays).toMatchObject({ runs: ids.length, orphaned: 0, bytes: encoded.length * ids.length });
    expect(store.state.runs).toHaveLength(0);
  });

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
    store.appendTerminal(store.records.runs()[0]!, first.slice(0, 10_000)); store.save(); store.appendTerminal(store.records.runs()[0]!, first.slice(10_000)); store.save();
    store.appendTerminal(store.records.runs()[1]!, 'still running'); store.save();
    Object.assign(store.records.runs()[0]!, { status: 'completed', finishedAt: iso(Date.now()), exitCode: 0 }); store.save();
    // A closing PTY may still flush output: nothing is compacted during the grace period.
    expect(store.maintain(25, Date.now())).toMatchObject({ compacted: 0 });
    expect(store.maintain(25, later())).toMatchObject({ compacted: 1, more: false });
    expect(rows(store, 'terminal_chunks', 'run_a')).toHaveLength(0);
    expect(rows(store, 'terminal_replays', 'run_a')).toEqual([expect.objectContaining({ offset: 0, length: 30_000, encoding: 'deflate' })]);
    expect(store.terminalOutput(store.records.runs()[0]!)).toBe(first);
    // A live run's chunks are never touched.
    expect(rows(store, 'terminal_chunks', 'run_live')).toHaveLength(1); expect(rows(store, 'terminal_replays', 'run_live')).toHaveLength(0);
    // The run continues: new output is appended as chunks after the compressed row.
    Object.assign(store.records.runs()[0]!, { status: 'running', finishedAt: null, exitCode: null });
    store.appendTerminal(store.records.runs()[0]!, '\u001b[32mmore\u001b[0m'); store.save();
    expect(store.terminalOutput(store.records.runs()[0]!)).toBe(`${first}\u001b[32mmore\u001b[0m`);
    store = reopen(store);
    expect(rows(store, 'terminal_chunks', 'run_a')).toEqual([expect.objectContaining({ offset: 30_000 })]);
    expect(store.terminalOutput(store.records.runs()[0]!)).toBe(`${first}\u001b[32mmore\u001b[0m`);
    expect(store.records.runs()[0]!.terminalLength).toBe(30_013);
    const bytes = encodeReplay(first).length + 13;
    expect(databaseStatistics(store.path).replays).toEqual({
      count: 2, runs: 2, terminals: 0, orphaned: 0, compressed: 1, bytes: bytes + 'still running'.length, chunks: 2,
      largest: { id: 'run_a', owner: 'runs', chunks: 1, bytes },
    });
    Object.assign(store.records.runs()[0]!, { status: 'failed', finishedAt: iso(Date.now()), exitCode: 1 }); store.save(); delete store.records.runs()[0]!.terminalOutput;
    expect(store.maintain(25, later())).toMatchObject({ compacted: 1 });
    expect(rows(store, 'terminal_chunks', 'run_a')).toHaveLength(0);
    expect(rows(store, 'terminal_replays', 'run_a')).toEqual([expect.objectContaining({ offset: 0, length: 30_013 })]);
    store = reopen(store);
    expect(store.terminalOutput(store.records.runs()[0]!)).toBe(`${first}\u001b[32mmore\u001b[0m`);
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

  it('saves only the last replay of a flood between two saves, without a gap after the chunks saved before it', () => {
    let store = open(directory());
    store.state.terminals.push(terminal('shell_a', null));
    // Whole lines: a stream that ends inside a surrogate pair cannot be stored as text.
    const before = output(300_000, 'before').replace(/[^\n]*$/, ''), flood = output(5_000_000, 'flood').replace(/[^\n]*$/, '');
    store.appendTerminal(store.state.terminals[0]!, before); store.save();
    for (let start = 0; start < flood.length; start += 64_000) store.appendTerminal(store.state.terminals[0]!, flood.slice(start, start + 64_000));
    store.save();
    const chunks = rows(store, 'terminal_chunks', 'shell_a') as Array<{ offset: number; data: string }>;
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.data.length).toBeLessThanOrEqual(TERMINAL_REPLAY_LIMIT * 1.25);
    expect(chunks[0]!.offset + chunks[0]!.data.length).toBe(before.length + flood.length);
    store = reopen(store);
    expect(store.terminalOutput(store.state.terminals[0]!)).toBe((before + flood).slice(-TERMINAL_REPLAY_LIMIT));
    expect(store.state.terminals[0]!.terminalLength).toBe(before.length + flood.length);
  });

  it('keeps only the end of an old task run replay, keeps project terminals and recent runs whole, and keeps everything with retention 0', async () => {
    let store = open(directory());
    const now = Date.now(), long = output(300_000, 'old');
    store.state.tasks.push(task('task_a'));
    store.state.runs.push(run('run_old', 'task_a', now - 20 * DAY), run('run_recent', 'task_a', now - 2 * DAY));
    store.state.terminals.push(terminal('shell_old', now - 20 * DAY));
    for (const item of [...store.records.runs(), ...store.state.terminals]) store.appendTerminal(item, long);
    store.save();
    expect(await drain(store, now)).toMatchObject({ compacted: 3 });
    const kept = store.terminalOutput(store.records.runs()[0]!);
    // The newest output as it was, after the screen the older output left (see the render test below).
    expect(kept.length).toBeLessThanOrEqual(RETAINED_REPLAY_LIMIT); expect(kept.length).toBeGreaterThan(RETAINED_REPLAY_LIMIT - 10_000);
    expect(long.endsWith(kept.slice(-(RETAINED_REPLAY_LIMIT - 10_000)))).toBe(true);
    expect(rows(store, 'terminal_replays', 'run_old')[0]).toMatchObject({ offset: 300_000 - kept.length, length: kept.length });
    expect(store.terminalOutput(store.records.runs()[1]!)).toBe(long);
    expect(store.terminalOutput(store.state.terminals[0]!)).toBe(long);
    // The hourly check trims a run once it passes the retention.
    expect(await drain(store, now + 15 * DAY)).toMatchObject({ trimmed: 1, compacted: 0 });
    expect(store.terminalOutput(store.records.runs()[1]!).length).toBeLessThanOrEqual(RETAINED_REPLAY_LIMIT);
    expect(store.terminalOutput(store.state.terminals[0]!)).toBe(long);

    store = open(directory());
    store.state.settings.replayRetentionDays = 0;
    store.state.tasks.push(task('task_a')); store.state.runs.push(run('run_old', 'task_a', now - 400 * DAY));
    store.appendTerminal(store.records.runs()[0]!, long); store.save();
    expect(await drain(store, now)).toMatchObject({ compacted: 1, trimmed: 0 });
    expect(store.terminalOutput(store.records.runs()[0]!)).toBe(long);
    expect(await drain(store, now + 400 * DAY)).toMatchObject({ trimmed: 0 });
    expect(TERMINAL_REPLAY_LIMIT).toBeGreaterThan(RETAINED_REPLAY_LIMIT);
  });

  it('cuts an old full-screen agent replay so the Agent Console still shows its frame, input box and status line in their colors', async () => {
    const store = open(directory()), now = Date.now(), replay = fullScreenAgent(6_000);
    expect(replay.length).toBeGreaterThan(2 * RETAINED_REPLAY_LIMIT);
    store.state.tasks.push(task('task_a'));
    // Where the cut falls for this replay, and how long the screen put in front of it is.
    const probe = await replayCut(replay, 0, RETAINED_REPLAY_LIMIT, { cols: 100, rows: 30, terminalMode: 'pty' });
    let same = 0; while (probe[probe.length - 1 - same] === replay[replay.length - 1 - same]) same++;
    const inside = replay.length - same - Math.floor((probe.length - same) / 2);
    // The console redraws a replay at the sizes recorded by offset from its start. Two resizes that fall inside that
    // screen would be applied in the middle of drawing it, so the cut has to move on.
    const old = { ...run('run_tui', 'task_a', now - 20 * DAY), cols: 100, rows: 30, terminalResizes: [{ offset: 0, cols: 100, rows: 30 }, { offset: inside, cols: 60, rows: 30 }, { offset: inside + 300, cols: 100, rows: 30 }] };
    store.state.runs.push(old); store.appendTerminal(old, replay); store.save();
    // The cut is rendered off the step: the step says what it waits for, and a later step writes the cut.
    const first = store.maintain(25, now);
    expect(first).toMatchObject({ compacted: 0, more: true }); expect(first.waiting).toBeInstanceOf(Promise);
    expect(rows(store, 'terminal_chunks', 'run_tui')).toHaveLength(1);
    await first.waiting;
    expect(store.maintain(25, now)).toMatchObject({ compacted: 1 });
    const kept = store.terminalOutput(old), whole = await consoleScreen(replay, replay.length, old);
    expect(kept.length).toBeLessThanOrEqual(RETAINED_REPLAY_LIMIT);
    expect(rows(store, 'terminal_replays', 'run_tui')[0]).toMatchObject({ offset: replay.length - kept.length, length: kept.length });
    // The kept replay starts after both resizes: the console draws the screen in front of it at the size it had there.
    expect(replay.length - kept.length).toBeGreaterThanOrEqual(inside + 300);
    expect(whole.text[0]).toMatch(/^╭─{59}/); expect(whole.text[25]).toBe(' > ask anything'); expect(whole.text[29]).toBe('● model · 42% context');
    expect(await consoleScreen(kept, replay.length, old)).toEqual(whole);
    // The newest part alone (the plain cut) loses what was drawn once.
    const plain = await consoleScreen(replayTail(replay, RETAINED_REPLAY_LIMIT), replay.length, old);
    expect(plain.text[0]).toBe(''); expect(plain.text[29]).toBe('');
  });

  it('restores the scroll region an agent keeps its input box below', async () => {
    const replay = inlineAgent(5_000), item = { ...run('run_inline', 'task_a', 0), cols: 100, rows: 30 };
    const kept = await replayCut(replay, 0, RETAINED_REPLAY_LIMIT, item), whole = await consoleScreen(replay, replay.length, item);
    expect(kept.length).toBeLessThanOrEqual(RETAINED_REPLAY_LIMIT);
    expect(whole.text[19]).toMatch(/^line 4999 /); expect(whole.text[21]).toBe('━'.repeat(60)); expect(whole.text[23]).toBe('› type here');
    expect(await consoleScreen(kept, replay.length, item)).toEqual(whole);
  });

  it('keeps the screen exact when it got narrower before the cut and colors are still set at the cut', async () => {
    const { text: replay, narrowed } = narrowedAgent(8_000), item = { ...run('run_narrow', 'task_a', 0), cols: 80, rows: 30, terminalResizes: [{ offset: 0, cols: 120, rows: 30 }, { offset: narrowed, cols: 80, rows: 30 }] };
    const kept = await replayCut(replay, 0, RETAINED_REPLAY_LIMIT, item), whole = await consoleScreen(replay, replay.length, item);
    expect(kept.length).toBeLessThanOrEqual(RETAINED_REPLAY_LIMIT);
    expect(whole.buffer).toBe('alternate'); expect(whole.text[0]).toBe('1'.repeat(80)); expect(whole.text[29]).toBe('0'.repeat(80));
    expect(await consoleScreen(kept, replay.length, item)).toEqual(whole);
  });

  it('keeps the rows above the normal screen that a resize after the cut brings back into view', async () => {
    const replay = shellThenAgent(100, 6_000), item = { ...run('run_shell', 'task_a', 0), cols: 100, rows: 40 };
    // The window gets taller while the agent runs, well after where the cut falls: the shell screen under it takes rows from above.
    const probe = await replayCut(replay, 0, RETAINED_REPLAY_LIMIT, { ...item, rows: 30 });
    let same = 0; while (probe[probe.length - 1 - same] === replay[replay.length - 1 - same]) same++;
    const resized = { ...item, terminalResizes: [{ offset: 0, cols: 100, rows: 30 }, { offset: replay.length - same + 20_000, cols: 100, rows: 40 }] };
    const kept = await replayCut(replay, 0, RETAINED_REPLAY_LIMIT, resized), whole = await consoleScreen(replay, replay.length, resized);
    expect(replay.length - kept.length).toBeLessThan(replay.length - same + 20_000);
    expect(whole.buffer).toBe('normal'); expect(whole.text[0]).toBe('$ line 61');
    expect(await consoleScreen(kept, replay.length, resized)).toEqual(whole);
  });

  it('keeps the hyperlinks on both screens and the text style the dropped part left set, and a link left open neither underlines the rest nor gets lost', async () => {
    const item = { ...run('run_link', 'task_a', 0), cols: 100, rows: 30 };
    // The link's own dashed underline must not turn into a lasting underline; one the replay set keeps its curly style.
    // Links drawn before the cut keep their link and dashed underline, also with origin and insert mode set at the cut.
    const cases: Array<[string, string, boolean]> = [['2;3;7;9;53;38;5;3;44;58;5;9', '', false], ['4:3;38;2;10;20;30;58;2;200;0;0', '', false], ['1', '\u001b[1;28r\u001b[?6h\u001b[4h', false], ['3', '', true]];
    for (const [style, modes, exit] of cases) {
      const replay = linkedAgent(10_000, style, modes, exit), kept = await replayCut(replay, 0, RETAINED_REPLAY_LIMIT, item), whole = await consoleScreen(replay, replay.length, item);
      expect(kept.length).toBeLessThanOrEqual(RETAINED_REPLAY_LIMIT);
      // The link is open at the cut: it opened before the kept part, which closes it.
      expect(replay.length - kept.length).toBeGreaterThan(replay.indexOf('\u001b]8;id=docs;')); expect(kept).toContain('\u001b]8;;\u001b\\');
      if (exit) { expect(whole.text[0]).toBe('$ shell link'); expect(whole.styles[0]).toContain('https://example.invalid/shell'); }
      else { expect(whole.text).toContain('see the docs'); expect(whole.text[26]).toBe('top link'); expect(whole.styles[26]).toContain('https://example.invalid/top'); }
      expect(await consoleScreen(kept, replay.length, item)).toEqual(whole);
    }
  });

  it('drops a cut whose replay grew while it was rendered, and cuts it again', async () => {
    const store = open(directory()), now = Date.now(), replay = fullScreenAgent(6_000);
    store.state.tasks.push(task('task_a'));
    const old = run('run_tui', 'task_a', now - 20 * DAY);
    store.state.runs.push(old); store.appendTerminal(old, replay); store.save();
    const first = store.maintain(25, now);
    expect(first.waiting).toBeInstanceOf(Promise);
    // The run is resumed and writes more before the cut is ready.
    Object.assign(old, { status: 'running', finishedAt: null }); store.appendTerminal(old, '\u001b[28;1Hresumed'); store.save();
    Object.assign(old, { status: 'completed', finishedAt: iso(now - 20 * DAY) }); store.save(); delete old.terminalOutput;
    await first.waiting;
    expect(await drain(store, now)).toMatchObject({ compacted: 1 });
    const kept = store.terminalOutput(old);
    expect(kept.endsWith('\u001b[28;1Hresumed')).toBe(true); expect(kept.length).toBeLessThanOrEqual(RETAINED_REPLAY_LIMIT);
    expect(rows(store, 'terminal_chunks', 'run_tui')).toHaveLength(0);
    expect((await consoleScreen(kept, replay.length + 17, old)).text[27]).toBe('resumed');
  });

  it('falls back to the plain cut, and keeps the whole replay when it fits', async () => {
    expect(await replayCut('short', 0, 10, { terminalMode: 'pty' })).toBe('short');
    // Without the emulator (here it cannot read the run's size) the newest output is still kept.
    const broken = { terminalMode: 'pty' as const, get cols(): number { throw new Error('No size'); } };
    expect(await replayCut(`${'x'.repeat(100)}\u001b[31mred`, 0, 20, broken)).toBe('\u001b[31mred');
  });

  it('converts the chunks an older version left in small batches after a backup, resumes after a restart and drops chunks without a run', async () => {
    const root = directory(); let store = open(root);
    store.state.tasks.push(task('task_a'));
    for (let index = 0; index < 5; index++) store.state.runs.push(run(`run_${index}`, 'task_a'));
    store.state.runs.push(run('run_live', 'task_a', null)); store.state.terminals.push(terminal('shell_a'));
    for (const item of [...store.records.runs(), ...store.state.terminals]) for (let chunk = 0; chunk < 4; chunk++) { store.appendTerminal(item, output(5_000, `${item.id}-${chunk}`)); store.save(); }
    const expected = new Map([...store.records.runs(), ...store.state.terminals].map((item) => [item.id, store.terminalOutput(item)]));
    close(store);
    makeOlder(join(root, 'control.db'));
    const raw = new DatabaseSync(join(root, 'control.db')); raw.prepare("INSERT INTO terminal_chunks (run_id, offset, data) VALUES ('run_gone', 0, 'orphan')").run(); raw.close();

    store = open(root);
    const backup = join(root, 'control.db.pre-compaction');
    expect(existsSync(backup)).toBe(true);
    expect(store.getMeta('replay-backup-file')).toBe('control.db.pre-compaction');
    expect(readFileSync(join(root, 'logs', 'errors.log'), 'utf8')).toContain('Backed up control.db to control.db.pre-compaction');
    // A zero budget handles one replay per step.
    expect(store.maintain(0, later())).toMatchObject({ more: true });
    expect(store.maintain(0, later())).toMatchObject({ more: true });
    const backupTime = statSync(backup).mtimeMs;
    store = reopen(store);
    expect(statSync(backup).mtimeMs).toBe(backupTime);
    const rest = await drain(store, later(), 0);
    expect(rest.compacted + rest.removed).toBe(5); expect(rest.steps).toBeGreaterThanOrEqual(5);
    for (const item of [...store.records.runs(), ...store.state.terminals]) {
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
    for (const item of [...store.records.runs(), ...store.state.terminals]) store.appendTerminal(item, `output of ${item.id}`);
    store.save(); store.maintain(25, later());
    Object.assign(store.records.runs()[1]!, { status: 'running', finishedAt: null }); store.appendTerminal(store.records.runs()[1]!, ' and more'); store.save();
    expect(rows(store, 'terminal_replays', 'run_mixed')).toHaveLength(1); expect(rows(store, 'terminal_chunks', 'run_mixed')).toHaveLength(1);
    store.records.removeTasks(new Set(['task_a'])); store.state.terminals = [];
    store.save(); store = reopen(store);
    for (const id of ['run_compact', 'run_mixed', 'shell_a']) { expect(rows(store, 'terminal_replays', id)).toHaveLength(0); expect(rows(store, 'terminal_chunks', id)).toHaveLength(0); }
    expect(store.persistedSnapshot()).not.toContain('output of run_compact');
    expect(store.terminalOutput(store.records.runs()[0]!)).toBe('output of run_chunks');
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
      for (let chunk = 0; chunk < 40; chunk++) { for (const item of store.records.runs()) store.appendTerminal(item, output(20_000, `${item.id}-${chunk}`)); store.save(); }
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
    const work = await drain(store);
    expect(work.compacted).toBe(1); expect(work.vacuumedPages).toBeGreaterThan(0);
    expect(databaseStatistics(store.path).freelistCount).toBe(0);
    // The 800,000 characters of chunks shrink to one compressed row; the empty tables of the schema stay.
    expect(after.fileBytes - databaseStatistics(store.path).fileBytes).toBeGreaterThan(600 * 1024);
    // The second start finds nothing to do.
    store = reopen(store);
    expect(readFileSync(join(root, 'logs', 'errors.log'), 'utf8').match(/Compacting control\.db once/g)).toHaveLength(1);
    expect(store.terminalOutput(store.records.runs()[0]!)).toHaveLength(40 * 20_000);
  });

  it('vacuums on demand: incremental steps in incremental mode, the full VACUUM on an older database', async () => {
    const root = directory(); let store = open(root);
    store.state.tasks.push(task('task_a')); store.state.runs.push(run('run_a', 'task_a'));
    for (let chunk = 0; chunk < 20; chunk++) { store.appendTerminal(store.records.runs()[0]!, output(20_000, `${chunk}`)); store.save(); }
    store.records.removeTasks(new Set(['task_a'])); store.save();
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

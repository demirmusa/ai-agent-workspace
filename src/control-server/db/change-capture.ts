/**
 * Change capture: which records a write changed, read from the database itself instead of comparing copies.
 *
 * TEMP triggers on the store's own connection note every insert, update and delete of a captured record's rows (its root
 * row and every child row, which name their record) in `temp.changed_rows`. After each commit the store takes the notes
 * and clears them (store.ts); the broadcast and the plugin events read them. A write that leaves a record's rows as they
 * were writes nothing (records.ts), so it is not captured either. Temp triggers belong to the connection: they do not
 * change the database file, and other versions and tools never see them.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { Aggregate, TablePlan } from './mapping.js';
import { agents, skills, workflows } from './codecs/catalog.js';
import { projects } from './codecs/projects.js';
import { runs } from './codecs/runs.js';
import { tasks } from './codecs/tasks.js';
import { plannerMessages, questions, schedules } from './codecs/work.js';

/** A captured record's state collection; `runs` rows of project terminals are captured as `terminals`. */
export type CapturedKind = 'projects' | 'tasks' | 'runs' | 'terminals' | 'questions' | 'agents' | 'skills' | 'workflows' | 'plannerMessages' | 'schedules';
/**
 * What happened to one record since the notes were last taken. `oldStatus` and `oldUpdatedAt` are the values its root row
 * had before the first update (tasks and runs); `moved` says its place in the collection changed.
 */
export interface CapturedChange { op: 'insert' | 'update' | 'delete'; oldStatus?: string; oldUpdatedAt?: string; oldProjectId?: string; oldTaskId?: string; moved?: boolean; /** Inserted within these notes: a delete then means it never existed for anyone. */ created?: boolean }

/** The records changed by one or more commits, by collection and id. */
export class CapturedChanges {
  /** Labels count distinct tasks in the project, excluding archived tasks. */
  labelsChanged = false;
  readonly records = new Map<CapturedKind, Map<string, CapturedChange>>();
  get size(): number { let total = 0; for (const ids of this.records.values()) total += ids.size; return total; }
  of(kind: CapturedKind): ReadonlyMap<string, CapturedChange> { return this.records.get(kind) ?? new Map(); }
  /** Adds a change that came later than the ones already held. */
  add(kind: CapturedKind, id: string, change: CapturedChange): void {
    let ids = this.records.get(kind); if (!ids) this.records.set(kind, ids = new Map());
    const before = ids.get(id);
    if (!before) { ids.set(id, { ...change, ...(change.op === 'insert' ? { created: true } : {}) }); return; }
    // The first change keeps what the record was before; a later delete wins, and a record deleted and written again was updated.
    before.op = change.op === 'delete' ? 'delete' : before.op === 'delete' ? 'update' : before.op;
    if (before.oldProjectId === undefined && change.oldProjectId !== undefined) before.oldProjectId = change.oldProjectId;
    if (before.oldTaskId === undefined && change.oldTaskId !== undefined) before.oldTaskId = change.oldTaskId;
    if (change.moved) before.moved = true;
    if (before.oldStatus === undefined && before.op === 'update' && change.oldStatus !== undefined) before.oldStatus = change.oldStatus;
    if (before.oldUpdatedAt === undefined && before.op === 'update' && change.oldUpdatedAt !== undefined) before.oldUpdatedAt = change.oldUpdatedAt;
  }
  merge(other: CapturedChanges): void { this.labelsChanged ||= other.labelsChanged; for (const [kind, ids] of other.records) for (const [id, change] of ids) this.add(kind, id, change); }
}

/**
 * What one state broadcast carries: the records the commits since the previous broadcast changed, and the records whose
 * view changed without a write (`refreshed`: a running run's active time, a task's journal summary).
 */
export interface BroadcastChanges { captured: CapturedChanges; refreshed: ReadonlyMap<CapturedKind, ReadonlySet<string>> }

const CAPTURED: ReadonlyArray<[Aggregate<never>, CapturedKind]> = ([
  [projects, 'projects'], [tasks, 'tasks'], [runs, 'runs'], [questions, 'questions'], [agents, 'agents'], [skills, 'skills'],
  [workflows, 'workflows'], [plannerMessages, 'plannerMessages'], [schedules, 'schedules'],
] as ReadonlyArray<[Aggregate<unknown>, CapturedKind]>) as ReadonlyArray<[Aggregate<never>, CapturedKind]>;

/** Collections whose order users choose (the patch sends their `order`). */
export const ORDERED_KINDS: ReadonlySet<CapturedKind> = new Set(['projects', 'agents', 'skills', 'workflows', 'schedules']);
const has = (table: TablePlan, column: string): boolean => table.columns.some((item) => item.name === column);
const quote = (text: string): string => `'${text.replace(/'/g, "''")}'`;

/** The SQL that creates the notes table and every trigger; it changes nothing but the connection's temp schema. */
export function changeCaptureSql(): string {
  const statements = [
    'CREATE TEMP TABLE IF NOT EXISTS changed_rows (kind TEXT NOT NULL, id TEXT NOT NULL, op TEXT NOT NULL, old_status TEXT, old_updated_at TEXT, old_project_id TEXT, old_task_id TEXT, labels INTEGER NOT NULL DEFAULT 0, moved INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (kind, id)) WITHOUT ROWID;',
  ];
  // A record noted again keeps its first old values; a delete wins, a delete followed by a write is an update.
  const merge = "ON CONFLICT (kind, id) DO UPDATE SET op = CASE WHEN excluded.op = 'delete' THEN 'delete' WHEN changed_rows.op = 'delete' THEN 'update' ELSE changed_rows.op END, old_status = COALESCE(changed_rows.old_status, excluded.old_status), old_updated_at = COALESCE(changed_rows.old_updated_at, excluded.old_updated_at), old_project_id = COALESCE(changed_rows.old_project_id, excluded.old_project_id), old_task_id = COALESCE(changed_rows.old_task_id, excluded.old_task_id), labels = changed_rows.labels OR excluded.labels, moved = changed_rows.moved OR excluded.moved, created = changed_rows.created";
  for (const [aggregate, kind] of CAPTURED) {
    const root = aggregate.root, key = aggregate.keyColumn;
    const kindOf = (row: 'NEW' | 'OLD'): string => has(root, 'terminal_kind') ? `CASE WHEN ${row}.terminal_kind IS NULL THEN ${quote(kind)} ELSE 'terminals' END` : quote(kind);
    const oldStatus = has(root, 'status') ? 'OLD.status' : 'NULL', oldUpdated = has(root, 'updated_at') ? 'OLD.updated_at' : 'NULL';
    // Once a record has moved or gone, only its previous owner tells us who may receive its removal.
    // An empty project denotes a shared workflow. A child-only change has no previous owner in these notes.
    const oldProject = kind === 'workflows' ? "COALESCE(OLD.project_id, '')" : has(root, 'project_id') ? 'OLD.project_id' : 'NULL', oldTask = has(root, 'task_id') ? 'OLD.task_id' : 'NULL';
    const labels = kind === 'tasks' ? 'OLD.project_id IS NOT NEW.project_id OR (OLD.archived_at IS NULL) <> (NEW.archived_at IS NULL)' : '0';
    const moved = has(root, 'position') ? 'OLD.position IS NOT NEW.position' : '0';
    const name = `aiws_capture_${root.name}`;
    // A record moved by a delete before it changes nothing but its position; only catalogs users reorder note that.
    const updateOf = ORDERED_KINDS.has(kind) ? '' : ` OF ${root.columns.filter((column) => column.name !== 'position').map((column) => column.name).join(', ')}`;
    statements.push(
      `CREATE TEMP TRIGGER IF NOT EXISTS ${name}_insert AFTER INSERT ON main.${root.name} BEGIN INSERT INTO changed_rows (kind, id, op, created) VALUES (${kindOf('NEW')}, NEW.${key}, 'insert', 1) ${merge}; END;`,
      `CREATE TEMP TRIGGER IF NOT EXISTS ${name}_update AFTER UPDATE${updateOf} ON main.${root.name} BEGIN INSERT INTO changed_rows (kind, id, op, old_status, old_updated_at, old_project_id, old_task_id, moved, labels) VALUES (${kindOf('NEW')}, NEW.${key}, 'update', ${oldStatus}, ${oldUpdated}, ${oldProject}, ${oldTask}, ${moved}, ${labels}) ${merge}; END;`,
      `CREATE TEMP TRIGGER IF NOT EXISTS ${name}_delete AFTER DELETE ON main.${root.name} BEGIN INSERT INTO changed_rows (kind, id, op, old_project_id, old_task_id) VALUES (${kindOf('OLD')}, OLD.${key}, 'delete', ${oldProject}, ${oldTask}) ${merge}; END;`,
    );
    // A child row names its record by the owner column; the record was updated (or is being deleted, which wins).
    const owner = root.childKey[0]?.child;
    if (!owner) continue;
    for (const table of aggregate.tables) {
      if (table === root) continue;
      const child = `aiws_capture_${table.name}`;
      const tags = table.name === 'task_tags';
      for (const [event, row] of [['INSERT', 'NEW'], ['UPDATE', 'NEW'], ['DELETE', 'OLD']] as const) {
        const childKind = has(root, 'terminal_kind') ? `COALESCE((SELECT CASE WHEN terminal_kind IS NULL THEN ${quote(kind)} ELSE 'terminals' END FROM main.${root.name} WHERE ${key} = ${row}.${owner}), ${quote(kind)})` : quote(kind);
        statements.push(`CREATE TEMP TRIGGER IF NOT EXISTS ${child}_${event.toLowerCase()} AFTER ${event} ON main.${table.name} BEGIN INSERT INTO changed_rows (kind, id, op, labels) VALUES (${childKind}, ${row}.${owner}, 'update', ${Number(tags)}) ON CONFLICT (kind, id) DO ${tags ? 'UPDATE SET labels = 1' : 'NOTHING'}; END;`);
      }
    }
  }
  return statements.join('\n');
}

interface Row { kind: string; id: string; op: string; old_status: string | null; old_updated_at: string | null; old_project_id: string | null; old_task_id: string | null; moved: number; labels: number; created: number }

/** The capture on one connection. */
export class ChangeCapture {
  private readonly select;
  private readonly clear;
  constructor(db: DatabaseSync) {
    db.exec(changeCaptureSql());
    this.select = db.prepare('SELECT kind, id, op, old_status, old_updated_at, old_project_id, old_task_id, moved, labels, created FROM changed_rows');
    this.clear = db.prepare('DELETE FROM changed_rows');
  }
  /** The notes since the previous call; call it after a commit (a rollback takes its notes with it). */
  take(): CapturedChanges {
    const changes = new CapturedChanges();
    for (const row of this.select.all() as unknown as Row[]) {
      if (row.labels) changes.labelsChanged = true;
      changes.add(row.kind as CapturedKind, row.id, { op: row.op as CapturedChange['op'], ...(row.old_status !== null ? { oldStatus: row.old_status } : {}), ...(row.old_updated_at !== null ? { oldUpdatedAt: row.old_updated_at } : {}), ...(row.old_project_id !== null ? { oldProjectId: row.old_project_id } : {}), ...(row.old_task_id !== null ? { oldTaskId: row.old_task_id } : {}), ...(row.moved ? { moved: true } : {}), ...(row.created ? { created: true } : {}) });
    }
    if (changes.size) this.clear.run();
    return changes;
  }
}

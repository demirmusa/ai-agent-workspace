/** Project counters are a snapshot of the last commit. Only the first read groups all tasks. */
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { ProjectStats } from '../types.js';
import { CONTINUATION_TASK, MILESTONE_TASK, STATUS_GROUP } from './codecs/tasks.js';
import type { TaskPageQuery } from './record-pages.js';

type Snapshot = Record<string, ProjectStats>;
type SessionCounts = Pick<ProjectStats, 'archived' | 'statuses'>;
function addCount(counts: Record<string, number>, name: string, delta: number): void {
  const value = (counts[name] ?? 0) + delta;
  if (value) counts[name] = value; else delete counts[name];
}
const CLOSED = "status IN ('done', 'cancelled')";
const fields = ['project_id', 'status', 'archived_at', 'session_continuation', 'milestone_id', 'updated_at'];
const names = fields.join(', ');

/**
 * Capture the first version of each changed task since the last snapshot on the writer's
 * connection. A rollback (including a refused record's savepoint) rolls back the notes too.
 * AFTER INSERT is deliberate: a conflicting UPSERT runs BEFORE INSERT even on an update.
 * Label membership changes only with tags, project, archive state or deletion. Read the old
 * set before a task deletion because the foreign key can cascade to tags after the owner is gone.
 */
function trackChanges(): string {
  const oldTask = `INSERT INTO stats_before(id, ${names}) VALUES(OLD.id, ${fields.map((name) => 'OLD.' + name).join(', ')}) ON CONFLICT DO NOTHING;`;
  const oldTags = (id: string) => `
    INSERT INTO stats_tags_before
      SELECT DISTINCT t.project_id, aiws_label_key(g.name) FROM tasks t JOIN task_tags g ON g.task_id = t.id
      WHERE t.id = ${id} AND t.archived_at IS NULL AND NOT EXISTS (SELECT 1 FROM stats_tag_tasks WHERE id = ${id});
    INSERT INTO stats_tag_tasks VALUES (${id}) ON CONFLICT DO NOTHING;`;
  return `
    CREATE TEMP TABLE stats_before(id TEXT PRIMARY KEY, project_id TEXT, status TEXT, archived_at TEXT,
      session_continuation INTEGER, milestone_id TEXT, updated_at TEXT) WITHOUT ROWID;
    CREATE TEMP TABLE stats_tag_tasks(id TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TEMP TABLE stats_tags_before(project TEXT NOT NULL, label TEXT NOT NULL);
    CREATE TEMP TRIGGER stats_insert AFTER INSERT ON main.tasks BEGIN
      INSERT INTO stats_before(id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
    END;
    CREATE TEMP TRIGGER stats_update BEFORE UPDATE OF ${names} ON main.tasks
      WHEN ${fields.map((name) => `OLD.${name} IS NOT NEW.${name}`).join(' OR ')}
      BEGIN ${oldTask} END;
    CREATE TEMP TRIGGER stats_owner BEFORE UPDATE OF project_id, archived_at ON main.tasks
      WHEN OLD.project_id IS NOT NEW.project_id OR (OLD.archived_at IS NULL) <> (NEW.archived_at IS NULL)
      BEGIN ${oldTags('OLD.id')} END;
    CREATE TEMP TRIGGER stats_delete BEFORE DELETE ON main.tasks BEGIN ${oldTask} ${oldTags('OLD.id')} END;
    CREATE TEMP TRIGGER stats_tag_insert BEFORE INSERT ON main.task_tags BEGIN ${oldTags('NEW.task_id')} END;
    CREATE TEMP TRIGGER stats_tag_update BEFORE UPDATE OF name, task_id ON main.task_tags
      BEGIN ${oldTags('OLD.task_id')} ${oldTags('NEW.task_id')} END;
    CREATE TEMP TRIGGER stats_tag_delete BEFORE DELETE ON main.task_tags BEGIN ${oldTags('OLD.task_id')} END;`;
}

const changes = `WITH changed AS (
  SELECT ${names}, -1 AS weight FROM stats_before WHERE project_id IS NOT NULL
  UNION ALL SELECT ${fields.map((name) => 't.' + name).join(', ')}, 1 FROM stats_before b CROSS JOIN tasks t ON t.id = b.id
)`;
function counters(db: DatabaseSync, delta: boolean) {
  const source = delta ? 'changed' : 'tasks', prefix = delta ? changes : '', sign = delta ? 'weight' : '1';
  return {
    tasks: db.prepare(`${prefix} SELECT project_id AS project, status, ${CLOSED} AS closed,
      SUM(${sign} * (archived_at IS NOT NULL)) AS archived,
      SUM(${sign} * (archived_at IS NULL AND NOT (${CONTINUATION_TASK}))) AS count,
      SUM(${sign}) AS total, SUM(${sign}) FILTER (WHERE archived_at IS NOT NULL AND ${CONTINUATION_TASK}) AS archivedSessions,
      ${delta ? 'MAX(updated_at) FILTER (WHERE weight < 0)' : 'NULL'} AS previous,
      MAX(updated_at) ${delta ? 'FILTER (WHERE weight > 0)' : ''} AS latest
      FROM ${source} GROUP BY ${STATUS_GROUP.join(', ')}`),
    milestones: db.prepare(`${prefix} SELECT project_id AS project, milestone_id AS milestone,
      SUM(${sign} * (${CLOSED})) AS closed, SUM(${sign}) AS count
      FROM ${source} WHERE ${MILESTONE_TASK} GROUP BY project_id, milestone_id`),
    labels: db.prepare(delta ? `WITH current AS (
        SELECT DISTINCT t.id, t.project_id AS project, aiws_label_key(g.name) AS label
        FROM stats_tag_tasks b CROSS JOIN tasks t ON t.id = b.id CROSS JOIN task_tags g ON g.task_id = b.id
        WHERE t.archived_at IS NULL
      ), diff AS (
        SELECT project, label, -1 AS weight FROM stats_tags_before
        UNION ALL SELECT project, label, 1 FROM current
      ) SELECT project, label, SUM(weight) AS count FROM diff GROUP BY project, label HAVING SUM(weight) <> 0`
      : `SELECT tasks.project_id AS project, aiws_label_key(task_tags.name) AS label, COUNT(DISTINCT task_tags.task_id) AS count
         FROM task_tags CROSS JOIN tasks ON tasks.id = task_tags.task_id
         WHERE task_tags.task_id BETWEEN ? AND ? AND tasks.archived_at IS NULL GROUP BY project, label`),
  };
}

/** Limit the first read's GROUP BY and DISTINCT sort buffers to a range of the tag primary key.
 * Include the last task in full, even if its case variants straddle the requested batch size. */
function* labelBatches(db: DatabaseSync, labels: StatementSync) {
  const end = db.prepare(`SELECT MAX(task_id) AS id FROM (
    SELECT task_id FROM task_tags WHERE task_id >= ? ORDER BY task_id LIMIT 4096
  )`);
  const next = db.prepare('SELECT MIN(task_id) AS id FROM task_tags WHERE task_id > ?');
  let first: string | null = '';
  while (first !== null) {
    const last = end.get(first)!.id;
    if (typeof last !== 'string') break;
    yield* labels.iterate(first, last);
    first = next.get(last)!.id as string | null;
  }
}

export class ProjectStatsQuery {
  private readonly running: StatementSync;
  private readonly latest: StatementSync;
  private readonly delta;
  /** The board excludes session continuations, the page API can include them. Keep the extra
   * counts only for projects with sessions, off the public snapshot and with its lifetime. */
  private readonly sessions = new WeakMap<ProjectStats, SessionCounts>();
  constructor(private readonly db: DatabaseSync) {
    db.function('aiws_label_key', { deterministic: true }, (tag) => String(tag).toLowerCase());
    db.exec(trackChanges());
    this.delta = counters(db, true);
    this.latest = db.prepare('SELECT MAX(updated_at) AS latest FROM tasks WHERE project_id = ?');
    this.running = db.prepare("SELECT tasks.project_id AS project, COUNT(*) AS count FROM runs JOIN tasks ON tasks.id = runs.task_id WHERE runs.status = 'running' GROUP BY tasks.project_id");
  }

  private copy(item: ProjectStats): ProjectStats {
    const next = { ...item }, sessions = this.sessions.get(item);
    if (sessions) this.sessions.set(next, { archived: sessions.archived, statuses: Object.assign(Object.create(null), sessions.statuses) });
    return next;
  }

  /** Only exact matches of the grouped dimensions. More selective pages count their own SQL predicate. */
  pageTotal(stats: Snapshot, query: TaskPageQuery): number | undefined {
    if (this.db.isTransaction || query.ids || query.milestoneId || query.updatedSince || query.q?.trim()
      || query.archived === 'all' || (query.archived && query.statuses) || query.sessionContinuation === true) return;
    const statuses = query.statuses && new Set(query.statuses);
    const sum = (values: ProjectStats['statuses']) => {
      let total = 0;
      for (const status in values) if (!statuses || statuses.has(status)) total += values[status]!;
      return total;
    };
    let total = 0;
    for (const id of query.projectIds ? new Set(query.projectIds) : Object.keys(stats)) {
      const item = stats[id];
      if (!item) continue;
      const sessions = this.sessions.get(item);
      if (query.archived) total += item.archived - (query.sessionContinuation === false ? sessions?.archived ?? 0 : 0);
      else total += sum(item.statuses) + (sessions && query.sessionContinuation === undefined ? sum(sessions.statuses) : 0);
    }
    return total;
  }

  /** Merge grouped changes into a new snapshot without modifying a previously published object. */
  read(before?: Snapshot): Snapshot {
    if (before && this.db.isTransaction) return before;
    const queries = before ? this.delta : counters(this.db, false);
    let stats: Snapshot = before ?? Object.create(null);
    const of = (project: string): ProjectStats => {
      if (stats === before) stats = Object.assign(Object.create(null), before);
      let item = stats[project];
      if (!item) item = stats[project] = { open: 0, statuses: Object.create(null), archived: 0, latestUpdatedAt: null, runningAgents: 0, milestones: Object.create(null), labels: Object.create(null) };
      else if (item === before?.[project]) item = stats[project] = this.copy(item);
      return item;
    };
    // A later timestamp is known directly. Only deleting or backdating the newest task
    // needs a replacement maximum, and only for the project that lost it.
    const lost = new Set<string>(), retained = new Set<string>();
    for (const row of queries.tasks.iterate()) {
      const id = String(row.project), item = of(id), previous = before?.[id], status = String(row.status), count = Number(row.count);
      item.archived += Number(row.archived);
      if (count) {
        if (item.statuses === previous?.statuses) item.statuses = Object.assign(Object.create(null), item.statuses);
        addCount(item.statuses, status, count);
        if (!row.closed) item.open += count;
      }
      const active = Number(row.total) - Number(row.archived) - count, archived = Number(row.archivedSessions);
      if (active || archived) {
        const sessions = this.sessions.get(item) ?? { archived: 0, statuses: Object.create(null) };
        addCount(sessions.statuses, status, active);
        sessions.archived += archived;
        if (sessions.archived || Object.keys(sessions.statuses).length) this.sessions.set(item, sessions);
        else this.sessions.delete(item);
      }
      if (row.previous !== null && (row.previous || null) === previous?.latestUpdatedAt) lost.add(id);
      if (typeof row.latest === 'string') {
        if (previous && row.latest >= (previous.latestUpdatedAt ?? '')) retained.add(id);
        if (row.latest > (item.latestUpdatedAt ?? '')) item.latestUpdatedAt = row.latest;
      }
    }
    for (const row of queries.milestones.iterate()) {
      const count = Number(row.count), closed = Number(row.closed);
      if (!count && !closed) continue;
      const id = String(row.project), item = of(id), milestone = String(row.milestone);
      if (item.milestones === before?.[id]?.milestones) item.milestones = Object.assign(Object.create(null), item.milestones);
      const previous = item.milestones[milestone];
      const next = { open: (previous?.open ?? 0) + count - closed, closed: (previous?.closed ?? 0) + closed };
      if (next.open || next.closed) item.milestones[milestone] = next; else delete item.milestones[milestone];
    }
    for (const row of before ? queries.labels.iterate() : labelBatches(this.db, queries.labels)) {
      const id = String(row.project), item = of(id), label = String(row.label);
      if (item.labels === before?.[id]?.labels) item.labels = Object.assign(Object.create(null), item.labels);
      addCount(item.labels, label, Number(row.count));
    }
    for (const id of lost) if (!retained.has(id)) {
      const latest = this.latest.get(id)!.latest;
      if (latest === null) delete stats[id]; else stats[id]!.latestUpdatedAt = String(latest) || null;
    }
    const result = this.withRunning(stats);
    this.db.exec('DELETE FROM stats_before; DELETE FROM stats_tags_before; DELETE FROM stats_tag_tasks');
    return result;
  }

  /** A run-only commit leaves task, milestone and label counts intact. Do not mutate a published snapshot. */
  withRunning(stats: Snapshot): Snapshot {
    const counts = new Map<string, number>();
    for (const row of this.running.iterate()) counts.set(String(row.project), Number(row.count));
    let next = stats;
    for (const id in stats) {
      const item = stats[id]!;
      const runningAgents = counts.get(id) ?? 0;
      if (runningAgents === item.runningAgents) continue;
      if (next === stats) next = Object.assign(Object.create(null), stats);
      next[id] = this.copy(item);
      next[id].runningAgents = runningAgents;
    }
    return next;
  }
}

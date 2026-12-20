/** Per-project task counts for the interface's sidebar, dashboard and board headers, from one grouped query. */
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { ProjectStats } from '../types.js';
import { ARCHIVED_TASK, CONTINUATION_TASK, MILESTONE_TASK, STATUS_GROUP } from './codecs/tasks.js';

/** Statuses a task leaves the open count with (the sidebar's count of open tasks). */
const CLOSED_STATUSES: ReadonlySet<string> = new Set(['done', 'cancelled']);

export class ProjectStatsQuery {
  private readonly tasks: StatementSync;
  private readonly running: StatementSync;
  private readonly milestones: StatementSync;
  private readonly labels: StatementSync;
  constructor(db: DatabaseSync) {
    this.tasks = db.prepare(`SELECT project_id AS project, status, ${ARCHIVED_TASK} AS archived, ${CONTINUATION_TASK} AS continuation, COUNT(*) AS count, MAX(updated_at) AS latest
      FROM tasks GROUP BY ${STATUS_GROUP.join(', ')}`);
    this.running = db.prepare("SELECT tasks.project_id AS project, COUNT(*) AS count FROM runs JOIN tasks ON tasks.id = runs.task_id WHERE runs.status = 'running' GROUP BY tasks.project_id");
    this.milestones = db.prepare(`SELECT project_id AS project, milestone_id AS milestone, SUM(status IN ('done', 'cancelled')) AS closed, COUNT(*) AS count
      FROM tasks WHERE ${MILESTONE_TASK} GROUP BY project_id, milestone_id`);
    // Keep the interface's Unicode casing while grouping the rows and counting each task once in SQLite.
    db.function('aiws_label_key', { deterministic: true }, (tag) => String(tag).toLowerCase());
    this.labels = db.prepare(`SELECT tasks.project_id AS project, aiws_label_key(task_tags.name) AS label, COUNT(DISTINCT task_tags.task_id) AS count
      FROM task_tags JOIN tasks ON tasks.id = task_tags.task_id WHERE tasks.archived_at IS NULL GROUP BY project, label`);
  }
  /** Every project that has tasks; a project without any is absent. */
  read(reuseLabels?: Record<string, ProjectStats>): Record<string, ProjectStats> {
    const stats: Record<string, ProjectStats> = Object.create(null);
    const of = (project: string): ProjectStats => stats[project] ??= { open: 0, statuses: {}, archived: 0, latestUpdatedAt: null, runningAgents: 0, milestones: Object.create(null), labels: Object.create(null) };
    for (const row of this.tasks.all() as Array<{ project: string; status: string; archived: number; continuation: number; count: number; latest: string | null }>) {
      const item = of(row.project);
      // The board's tasks: a session continuation belongs to the sessions tab, not to a column.
      if (row.archived) item.archived += row.count; else if (!row.continuation) item.statuses[row.status] = (item.statuses[row.status] ?? 0) + row.count;
      if (!row.archived && !row.continuation && !CLOSED_STATUSES.has(row.status)) item.open += row.count;
      if (row.latest && (!item.latestUpdatedAt || row.latest > item.latestUpdatedAt)) item.latestUpdatedAt = row.latest;
    }
    for (const row of this.milestones.all() as Array<{ project: string; milestone: string; closed: number; count: number }>) of(row.project).milestones[row.milestone] = { open: row.count - row.closed, closed: row.closed };
    if (reuseLabels) {
      for (const [id, item] of Object.entries(stats)) item.labels = reuseLabels[id]?.labels ?? item.labels;
    } else {
      for (const row of this.labels.iterate()) of(String(row.project)).labels[String(row.label)] = Number(row.count);
    }
    return this.withRunning(stats);
  }
  /** A run-only commit leaves task, milestone and label counts intact. Do not mutate a published snapshot. */
  withRunning(stats: Record<string, ProjectStats>): Record<string, ProjectStats> {
    const counts = new Map<string, number>();
    for (const row of this.running.iterate()) counts.set(String(row.project), Number(row.count));
    let next = stats;
    for (const [id, item] of Object.entries(stats)) {
      const runningAgents = counts.get(id) ?? 0;
      if (runningAgents === item.runningAgents) continue;
      if (next === stats) next = { ...stats };
      next[id] = { ...item, runningAgents };
    }
    return next;
  }
}

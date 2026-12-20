/** Per-project task counts for the interface's sidebar, dashboard and board headers, from one grouped query. */
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { ProjectStats } from '../types.js';

/** Statuses a task leaves the open count with (the sidebar's count of open tasks). */
const CLOSED_STATUSES: ReadonlySet<string> = new Set(['done', 'cancelled']);

export class ProjectStatsQuery {
  private readonly tasks: StatementSync;
  private readonly running: StatementSync;
  private readonly milestones: StatementSync;
  private readonly labels: StatementSync;
  constructor(db: DatabaseSync) {
    this.tasks = db.prepare(`SELECT project_id AS project, status, archived_at IS NOT NULL AS archived, COALESCE(session_continuation, 0) <> 0 AS continuation, COUNT(*) AS count, MAX(updated_at) AS latest
      FROM tasks GROUP BY project_id, status, archived_at IS NOT NULL, COALESCE(session_continuation, 0) <> 0`);
    this.running = db.prepare("SELECT tasks.project_id AS project, COUNT(*) AS count FROM runs JOIN tasks ON tasks.id = runs.task_id WHERE runs.status = 'running' GROUP BY tasks.project_id");
    this.milestones = db.prepare(`SELECT project_id AS project, milestone_id AS milestone, SUM(status IN ('done', 'cancelled')) AS closed, COUNT(*) AS count
      FROM tasks WHERE milestone_id IS NOT NULL AND COALESCE(session_continuation, 0) = 0 GROUP BY project_id, milestone_id`);
    // Labels are folded in JavaScript, as the interface folds them: SQLite's lower() knows ASCII only.
    this.labels = db.prepare(`SELECT DISTINCT tasks.project_id AS project, tasks.id AS task, task_tags.name AS name
      FROM task_tags JOIN tasks ON tasks.id = task_tags.task_id WHERE tasks.archived_at IS NULL`);
  }
  /** Every project that has tasks; a project without any is absent. */
  read(): Record<string, ProjectStats> {
    const stats: Record<string, ProjectStats> = {};
    const of = (project: string): ProjectStats => stats[project] ??= { open: 0, statuses: {}, archived: 0, latestUpdatedAt: null, runningAgents: 0, milestones: {}, labels: {} };
    for (const row of this.tasks.all() as Array<{ project: string; status: string; archived: number; continuation: number; count: number; latest: string | null }>) {
      const item = of(row.project);
      // The board's tasks: a session continuation belongs to the sessions tab, not to a column.
      if (row.archived) item.archived += row.count; else if (!row.continuation) item.statuses[row.status] = (item.statuses[row.status] ?? 0) + row.count;
      if (!row.archived && !row.continuation && !CLOSED_STATUSES.has(row.status)) item.open += row.count;
      if (row.latest && (!item.latestUpdatedAt || row.latest > item.latestUpdatedAt)) item.latestUpdatedAt = row.latest;
    }
    for (const row of this.running.all() as Array<{ project: string; count: number }>) of(row.project).runningAgents = row.count;
    for (const row of this.milestones.all() as Array<{ project: string; milestone: string; closed: number; count: number }>) of(row.project).milestones[row.milestone] = { open: row.count - row.closed, closed: row.closed };
    const labelled = new Set<string>();
    for (const row of this.labels.all() as Array<{ project: string; task: string; name: string }>) {
      const label = row.name.toLowerCase(), key = JSON.stringify([row.task, label]);
      if (labelled.has(key)) continue;
      labelled.add(key); const { labels } = of(row.project); labels[label] = (labels[label] ?? 0) + 1;
    }
    return stats;
  }
}

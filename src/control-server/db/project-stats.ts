/** Per-project task counts for the interface's sidebar, dashboard and board headers, from one grouped query. */
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { ProjectStats } from '../types.js';

/** Statuses a task leaves the open count with (the sidebar's count of open tasks). */
const CLOSED = "('done', 'cancelled')";

export class ProjectStatsQuery {
  private readonly tasks: StatementSync;
  private readonly running: StatementSync;
  constructor(db: DatabaseSync) {
    this.tasks = db.prepare(`SELECT project_id AS project, status, archived_at IS NOT NULL AS archived, COALESCE(session_continuation, 0) = 0 AND archived_at IS NULL AND status NOT IN ${CLOSED} AS open, COUNT(*) AS count, MAX(updated_at) AS latest
      FROM tasks GROUP BY project_id, status, archived_at IS NOT NULL, COALESCE(session_continuation, 0) = 0`);
    this.running = db.prepare("SELECT tasks.project_id AS project, COUNT(*) AS count FROM runs JOIN tasks ON tasks.id = runs.task_id WHERE runs.status = 'running' GROUP BY tasks.project_id");
  }
  /** Every project that has tasks; a project without any is absent. */
  read(): Record<string, ProjectStats> {
    const stats: Record<string, ProjectStats> = {};
    const of = (project: string): ProjectStats => stats[project] ??= { open: 0, statuses: {}, archived: 0, latestUpdatedAt: null, runningAgents: 0 };
    for (const row of this.tasks.all() as Array<{ project: string; status: string; archived: number; open: number; count: number; latest: string | null }>) {
      const item = of(row.project);
      if (row.archived) item.archived += row.count; else item.statuses[row.status] = (item.statuses[row.status] ?? 0) + row.count;
      if (row.open) item.open += row.count;
      if (row.latest && (!item.latestUpdatedAt || row.latest > item.latestUpdatedAt)) item.latestUpdatedAt = row.latest;
    }
    for (const row of this.running.all() as Array<{ project: string; count: number }>) of(row.project).runningAgents = row.count;
    return stats;
  }
}

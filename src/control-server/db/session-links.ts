/** Provider sessions attached to a task or one of its runs. The owner of each link is the task, even for run links. */
export interface SessionLink { provider: string; sessionId: string; taskId: string }

/**
 * The legacy project list and the point lookup used for session cards and imports. A point lookup also returns
 * the source run id, so WorkRecords can replace a stored link with the pending edit in memory before a save.
 * Starting from the matching runs lets SQLite use the session indexes even in a project with a large history.
 */
export function sessionLinksSql(single: boolean): string {
  const link = (run: boolean, prefix: string, kind: number): string => {
    const table = run ? 'runs' : 'tasks', provider = `${table}.${prefix}provider`, id = `${table}.${prefix}session_id`;
    const from = run ? `runs ${single ? 'CROSS ' : ''}JOIN tasks ON tasks.id = runs.task_id` : 'tasks';
    return `SELECT ${provider} AS provider, ${id} AS sessionId, tasks.id AS taskId, ${run ? 'runs.id' : 'NULL'} AS runId,
      ${Number(run)} AS source, ${table}.position AS position, ${kind} AS kind FROM ${from}
      WHERE tasks.project_id = ?1 AND ${id} IS NOT NULL${single ? ` AND ${provider} = ?2 AND lower(${id}) = ?3` : ''}`;
  };
  const sources = [link(false, 'eh_', 0), link(false, 'hr_', 1), link(true, '', 0), link(true, 'hr_', 1)];
  return `SELECT ${single ? 'taskId, runId' : 'provider, sessionId, taskId'} FROM (${sources.join(' UNION ALL ')})${single ? '' : ' ORDER BY source, position, kind'}`;
}

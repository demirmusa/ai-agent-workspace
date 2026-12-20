/** Workspace dashboard aggregates. A single SQLite statement provides a consistent view across all panels. */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { validateTimezone, wall, zonedTime } from '../schedules.js';
import { ControlError } from '../types.js';
import { ACTIVE_RUN, TASK_RUNS } from './codecs/runs.js';
import { CONTINUATION_TASK, TASKS_UPDATED_INDEX, UNARCHIVED_TASK } from './codecs/tasks.js';

const DAY = 86_400_000;
export interface DashboardQuery { projectIds: readonly string[] | undefined; days: number; timeZone: string }
type Usage = { totalTokens: number; costUsd: number | null; costComplete: boolean } | null;
type Outcomes = { done: number; failed: number; running: number; other: number };
type Project = { projectId: string; live: number; done: number; total: number; usage: Usage; chartTotal: number; chartTokens: number };
export interface Dashboard {
  nextExpiry: number | null;
  days: (Outcomes & { start: number; total: number; usage: Usage })[];
  outcomes: Outcomes; total: number; chartUsage: Usage;
  previous: { total: number; usage: Usage }; recent: { done: number; usage: Usage };
  projects: Project[];
  agents: { name: string; provider: string; live: number; done: number; failed: number; total: number; usage: Usage }[];
  providers: { provider: string; total: number; usage: Usage }[];
  heatmap: number[][]; medianSeconds: number | null; failing: { name: string; provider: string; total: number } | null;
}
interface Metric {
  kind: string; label: string | number; provider: string;
  total: number; done: number; failed: number; live: number; tokens: number | null; cost: number | null; complete: number;
}

const outcomes = (): Outcomes => ({ done: 0, failed: 0, running: 0, other: 0 });
function addOutcome(value: Outcomes, row: Metric): void {
  value.done += row.done; value.failed += row.failed; value.running += row.live;
  value.other += row.total - row.done - row.failed - row.live;
}
function usage(row: Metric): Usage {
  return row.tokens === null ? null : { totalTokens: row.tokens, costUsd: row.cost, costComplete: Boolean(row.complete) };
}
function addUsage(sum: Usage, row: Metric): Usage {
  if (row.tokens === null) return sum;
  if (!sum) return usage(row);
  sum.totalTokens += row.tokens;
  if (row.cost !== null) sum.costUsd = (sum.costUsd ?? 0) + row.cost;
  sum.costComplete &&= Boolean(row.complete);
  return sum;
}

/** Sum measured runs only. An unpriced run contributes tokens and marks a partial cost. */
const totals = `CASE WHEN COUNT(tokens) THEN TOTAL(tokens) END AS tokens,
  SUM(cost) AS cost, COUNT(tokens) = COUNT(cost) AS complete`;
const instant = (column: string) => `ROUND(unixepoch(${column}, 'subsec') * 1000)`;
function group(kind: string, label: string, clause: string) {
  const counts = kind === 'slot' || kind === 'agent' ? 'SUM(succeeded) AS done, SUM(failed) AS failed, SUM(active) AS live' : '0, 0, 0';
  const metric = kind === 'project' ? 'TOTAL(tokens), NULL, 0' : totals;
  return `SELECT '${kind}' AS kind, ${label} AS label, ${kind === 'agent' ? 'provider' : 'NULL'} AS provider,
    COUNT(*) AS total, ${counts}, ${metric} FROM sample ${clause}`;
}

/** Quarter hours anchored to the first local midnight also cover fixed offsets and half-hour
 * clock changes. The browser's local day and hour are derived once per occupied slot. */
const SLOT = 15 * 60_000;
export function dashboard(db: DatabaseSync, query: DashboardQuery, labels: readonly { id: string; name: string }[], now = Date.now()): Dashboard {
  const { days, projectIds } = query;
  if (![7, 14, 30].includes(days)) throw new ControlError('Dashboard days must be 7, 14 or 30.');
  const zone = validateTimezone(query.timeZone), today = wall(now, zone);
  const start = (index: number) => zonedTime(today.year, today.month, today.day + index - days + 1, 0, 0, zone);
  const first = Date.UTC(today.year, today.month - 1, today.day - days + 1);
  const result: Dashboard = {
    days: Array.from({ length: days }, (_, index) => ({ start: start(index), ...outcomes(), total: 0, usage: null })),
    outcomes: outcomes(), total: 0, chartUsage: null, nextExpiry: null, previous: { total: 0, usage: null }, recent: { done: 0, usage: null },
    projects: [], agents: [], providers: [], heatmap: Array.from({ length: 7 }, () => Array<number>(24).fill(0)), medianSeconds: null, failing: null,
  };
  if (projectIds && !projectIds.length) return result;
  const previous = start(-days), week = now - 7 * DAY, chart = result.days[0]!.start;
  // ISO timestamps can contain UTC offsets. Use the indexed text ranges as a first pass,
  // then compare exact instants. The second run seek supplies older sessions still live.
  const params: Record<string, SQLInputValue> = {
    $range: new Date(Math.min(chart, week) - DAY).toISOString(), $through: new Date(now + DAY).toISOString(),
    $previous: previous, $chart: chart,
    $priorFrom: new Date(previous - DAY).toISOString(), $priorTo: new Date(chart + DAY).toISOString(),
    $taskRange: new Date(week - DAY).toISOString(), $week: week, $day: now - DAY, $now: now,
  };
  const bind = (key: string, value: string) => { params[key] = value; return key; };
  const visible = projectIds ? ` AND t.project_id IN (${projectIds.map((id, i) => bind('$project' + i, id)).join(',')})` : '';
  const names = labels.map(({ id, name }, i) => `WHEN ${bind('$id' + i, id)} THEN ${bind('$name' + i, name)}`).join(' ');
  const label = names ? `CASE r.provider ${names} ELSE r.provider END` : 'r.provider';
  const candidates = (where: string) => `SELECT r.position, r.provider, r.status = 'completed' AS succeeded,
    r.status = 'failed' AS failed, r.${ACTIVE_RUN} AS active, COALESCE(NULLIF(s.agent_name, ''), ${label}) AS agent,
    ${instant('r.started_at')} AS started, ${instant('r.finished_at')} AS finished,
    r.u_total_tokens AS tokens, r.u_cost_usd AS cost, t.project_id AS project
    FROM runs r CROSS JOIN tasks t ON t.id = r.task_id LEFT JOIN run_snapshots s ON s.run_id = r.id
    WHERE r.${TASK_RUNS} AND ${where}${visible}`;
  // Prior-period totals need no snapshots or agent groups. Read just their counters in a
  // separate index range, keeping older runs out of the temporary chart rows. The rolling
  // week can start before the first chart day, and a live run can be older than both.
  const sql = `WITH prior AS (
      SELECT r.u_total_tokens AS tokens, r.u_cost_usd AS cost, ${instant('r.started_at')} AS started
      FROM runs r CROSS JOIN tasks t ON t.id = r.task_id
      WHERE r.${TASK_RUNS} AND r.started_at BETWEEN $priorFrom AND $priorTo${visible}
    ), candidates AS MATERIALIZED (
      ${candidates('r.started_at BETWEEN $range AND $through')}
      UNION ALL ${candidates(`r.started_at < $range AND r.${ACTIVE_RUN}`)}
    ), sample AS NOT MATERIALIZED (
      SELECT * FROM candidates WHERE started <= $now
    ), durations AS (
      SELECT CAST((finished - started + 500) / 1000 AS INTEGER) AS duration FROM sample
      WHERE started >= $chart AND finished >= started
    ), completed AS MATERIALIZED (
      SELECT project_id, ${instant('updated_at')} AS updated,
        ${UNARCHIVED_TASK} AND NOT (${CONTINUATION_TASK}) AS board
      FROM tasks t INDEXED BY ${TASKS_UPDATED_INDEX}
      WHERE status = 'done' AND updated_at BETWEEN $taskRange AND $through${visible}
    )
    ${group('slot', `CAST((started - $chart) / ${SLOT} AS INTEGER) * ${SLOT} + $chart`, 'WHERE started >= $chart GROUP BY label')}
    UNION ALL SELECT 'previous', NULL, NULL, COUNT(*), 0, 0, 0, ${totals} FROM prior WHERE started >= $previous AND started < $chart
    UNION ALL ${group('recent', 'NULL', 'WHERE started >= $day')}
    UNION ALL ${group('provider', 'provider', 'WHERE started >= $chart GROUP BY provider')}
    UNION ALL ${group('project', 'project', 'WHERE started >= $chart GROUP BY project')}
    UNION ALL ${group('week', 'project', 'WHERE started >= $week GROUP BY project')}
    UNION ALL SELECT 'live', project, NULL, COUNT(*), 0, 0, 0, NULL, NULL, 0 FROM sample WHERE active GROUP BY project
    UNION ALL SELECT 'tasks', project_id, NULL, SUM(updated >= $day), SUM(board), 0, 0, NULL, NULL, 0
      FROM completed WHERE updated BETWEEN $week AND $now GROUP BY project_id
    UNION ALL SELECT 'expiry', MIN(deadline) + 1, NULL, 0, 0, 0, 0, NULL, NULL, 0 FROM (
      SELECT MIN(started - CASE WHEN started >= $day THEN $day ELSE $week END + $now) AS deadline
        FROM sample WHERE started >= $week
      UNION ALL SELECT MIN(updated - CASE WHEN updated >= $day THEN $day ELSE $week END + $now)
        FROM completed WHERE updated BETWEEN $week AND $now AND (board OR updated >= $day)
    )
    UNION ALL SELECT * FROM (
      ${group('agent', 'agent', 'WHERE started >= $week OR active GROUP BY agent')}
      ORDER BY live DESC, total DESC, agent, MIN(position) LIMIT 6
    )
    UNION ALL SELECT * FROM (
      SELECT 'failing', agent, provider, COUNT(*), 0, 0, 0, NULL, NULL, 0 FROM sample
      WHERE started >= $chart AND failed GROUP BY agent ORDER BY COUNT(*) DESC, MIN(position) LIMIT 1
    )
    UNION ALL SELECT * FROM (
      SELECT 'duration', duration, NULL, 0, 0, 0, 0, NULL, NULL, 0 FROM durations
      ORDER BY duration LIMIT 1 OFFSET (SELECT COUNT(*) / 2 FROM durations)
    )`;
  const projects = new Map<string, Project>();
  const project = (projectId: string) => {
    let item = projects.get(projectId);
    if (!item) projects.set(projectId, item = { projectId, live: 0, done: 0, total: 0, usage: null, chartTotal: 0, chartTokens: 0 });
    return item;
  };
  for (const row of db.prepare(sql).iterate(params) as unknown as Iterable<Metric>) {
    const { total, done, failed, live, provider } = row, label = String(row.label);
    switch (row.kind) {
      case 'expiry': result.nextExpiry = row.label === null ? null : Number(row.label); break;
      case 'slot': {
        const local = wall(Number(row.label), zone);
        const index = (Date.UTC(local.year, local.month - 1, local.day) - first) / DAY;
        const day = result.days[Math.max(0, Math.min(days - 1, index))]!;
        const hours = result.heatmap[(local.weekday + 6) % 7]!;
        hours[local.hour] = hours[local.hour]! + total;
        addOutcome(day, row); addOutcome(result.outcomes, row); day.total += total; result.total += total;
        day.usage = addUsage(day.usage, row); result.chartUsage = addUsage(result.chartUsage, row);
        break;
      }
      case 'previous': result.previous = { total, usage: usage(row) }; break;
      case 'recent': result.recent.usage = usage(row); break;
      case 'provider': result.providers.push({ provider: label, total, usage: usage(row) }); break;
      case 'project': Object.assign(project(label), { chartTotal: total, chartTokens: row.tokens ?? 0 }); break;
      case 'week': Object.assign(project(label), { total, usage: usage(row) }); break;
      case 'live': project(label).live = total; break;
      case 'tasks': project(label).done = done; result.recent.done += total; break;
      case 'agent': result.agents.push({ name: label, provider, live, done, failed, total, usage: usage(row) }); break;
      case 'failing': result.failing = { name: label, provider, total }; break;
      case 'duration': result.medianSeconds = Number(row.label); break;
    }
  }
  result.projects = [...projects.values()];
  return result;
}

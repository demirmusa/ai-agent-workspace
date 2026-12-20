/**
 * The query parameters of the paged lists (`GET /api/tasks`, `/api/runs`, `/api/questions`; db/record-pages.ts). Lists
 * take comma-separated values (`status=done,failed`) or the parameter repeated. A caller who may not see every project
 * gets only the records of the projects it sees.
 */
import { ControlError } from '../types.js';
import type { QuestionPageQuery, RunPageQuery, TaskPageQuery } from '../db/record-pages.js';
import type { RouteContext } from './routes/context.js';

/** The parameters that ask `GET /api/tasks` for a page; without any of them it answers the whole list, as before paging. */
export const TASK_PAGE_PARAMETERS = ['status', 'archived', 'q', 'milestoneId', 'sessionContinuation', 'updatedSince', 'order', 'id', 'cursor', 'limit'] as const;

const list = (query: URLSearchParams, name: string): string[] | undefined => query.has(name) ? query.getAll(name).flatMap((value) => value.split(',')).map((value) => value.trim()).filter(Boolean) : undefined;
const text = (query: URLSearchParams, name: string): string | undefined => query.get(name) ?? undefined;
function flag(query: URLSearchParams, name: string): boolean | undefined {
  const value = query.get(name);
  if (value === null) return undefined;
  if (value === '1' || value === 'true') return true;
  if (value === '0' || value === 'false') return false;
  throw new ControlError(`${name} must be true or false.`);
}
function limit(query: URLSearchParams): number | undefined {
  const value = query.get('limit');
  return value === null ? undefined : /^\d{1,4}$/.test(value) ? Number(value) : Number.NaN;
}
function time(query: URLSearchParams, name: string): string | undefined {
  const value = query.get(name);
  if (value === null) return undefined;
  if (Number.isNaN(Date.parse(value))) throw new ControlError(`${name} must be a date and time (ISO 8601).`);
  return new Date(value).toISOString();
}

/** The projects a page may hold records of: the visible ones, narrowed to `projectId` when given; undefined for all. */
function projects(c: RouteContext): string[] | undefined {
  const asked = list(c.query, 'projectId');
  if (c.access.unrestricted) return asked;
  const state = c.service.store.state, visible = [...state.projects, ...(state.generalWorkspace ? [state.generalWorkspace] : [])].map((project) => project.id).filter((id) => c.access.sees(id));
  return asked ? asked.filter((id) => visible.includes(id)) : visible;
}

export function taskPageQuery(c: RouteContext): TaskPageQuery {
  const query = c.query, archived = query.get('archived');
  return {
    projectIds: projects(c), ids: list(query, 'id'), statuses: list(query, 'status'),
    archived: archived === 'all' ? 'all' : flag(query, 'archived') ?? false,
    q: text(query, 'q'), milestoneId: text(query, 'milestoneId'), sessionContinuation: flag(query, 'sessionContinuation'), updatedSince: time(query, 'updatedSince'), order: text(query, 'order') as TaskPageQuery['order'],
    cursor: text(query, 'cursor'), limit: limit(query),
  };
}
export function runPageQuery(c: RouteContext): RunPageQuery {
  const query = c.query;
  return { projectIds: projects(c), ids: list(query, 'id'), taskIds: list(query, 'taskId'), statuses: list(query, 'status'), finishedSince: time(query, 'finishedSince'), startedSince: time(query, 'startedSince'), cursor: text(query, 'cursor'), limit: limit(query) };
}
export function questionPageQuery(c: RouteContext): QuestionPageQuery {
  const query = c.query;
  return { projectIds: projects(c), ids: list(query, 'id'), taskIds: list(query, 'taskId'), runIds: list(query, 'runId'), statuses: list(query, 'status'), cursor: text(query, 'cursor'), limit: limit(query) };
}

import { ControlError } from '../../types.js';
import type { JournalPage, JournalQuery } from '../../db/journal.js';
import { JOURNAL_READ_LIMIT } from '../../store-journal.js';
import { route, type Route, type RouteContext } from './context.js';

/** The most entries one page of the journal API holds, and a page's size when the request names none. */
const PAGE_LIMIT = 1000, PAGE_DEFAULT = 200;

/**
 * Answers a journal request. With `limit` or `cursor`, one page: the newest entries (older than `cursor`, the previous
 * page's `nextCursor`), oldest first, as `{ items, nextCursor? }`. Without them, the list itself as it always was:
 * every entry, oldest first, up to the newest JOURNAL_READ_LIMIT of the kind.
 */
function journalReply<T>(c: RouteContext, read: (query: Omit<JournalQuery, 'taskId' | 'runId' | 'projectId' | 'types'>) => JournalPage<T>, whole: number): true {
  const query = c.query;
  const beforeId = c.args.task ? query.get('beforeId') : null;
  if (!query.has('limit') && !query.has('cursor') && beforeId === null) return c.send(200, read({ limit: whole }).items);
  const cursor = query.get('cursor'), limit = query.has('limit') ? Number(query.get('limit')) : PAGE_DEFAULT;
  if (beforeId !== null && (!beforeId || cursor !== null)) throw new ControlError('Supply an entry id or a cursor.');
  if (cursor !== null && !/^\d+$/.test(cursor)) throw new ControlError('cursor must be the nextCursor of the previous page.');
  if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_LIMIT) throw new ControlError(`limit must be a whole number from 1 to ${PAGE_LIMIT}.`);
  const page = read({ limit, ...(cursor !== null ? { before: Number(cursor) } : {}), ...(beforeId !== null ? { beforeId } : {}) });
  return c.send(200, { items: page.items, ...(page.nextCursor !== null ? { nextCursor: String(page.nextCursor) } : {}) });
}

const eventTypes = (c: RouteContext) => (c.query.get('type') ?? '').split(',').map((type) => type.trim()).filter(Boolean);

/** The event journal and task messages of a task, a run or a project, read from the database (store-journal.ts). */
export const journalRoutes: Route[] = [
  route('GET', 'tasks/:task/messages', (c) => {
    const taskId = c.service.task(c.args.task!).id, runId = c.query.get('runId'), authorType = c.query.get('authorType'), completionId = c.query.get('completionId');
    if (authorType !== null && authorType !== 'agent' && authorType !== 'user' && authorType !== 'system') throw new ControlError('Invalid authorType.');
    return journalReply(c, (query) => c.service.store.journal.messages({
      ...query, taskId, ...(runId ? { runId } : {}), ...(authorType ? { authorType } : {}), ...(completionId ? { completionId } : {}),
    }), JOURNAL_READ_LIMIT.messages);
  }),
  route('GET', 'tasks/:task/events', (c) => {
    const taskId = c.service.task(c.args.task!).id, types = eventTypes(c);
    return journalReply(c, (query) => c.service.store.journal.events({ ...query, taskId, types }), JOURNAL_READ_LIMIT.events);
  }),
  route('GET', 'runs/:run/events', (c) => { const runId = c.service.run(c.args.run!).id; return journalReply(c, (query) => c.service.store.journal.events({ ...query, runId }), JOURNAL_READ_LIMIT.events); }),
  // A project's own events, such as its code host's syncs (`type=github.sync,github.error`): those whose data names the project.
  route('GET', 'projects/:project/events', (c) => {
    const projectId = c.service.project(c.args.project!).id, types = eventTypes(c);
    return journalReply(c, (query) => c.service.store.journal.events({ ...query, projectId, ...(types.length ? { types } : {}) }), JOURNAL_READ_LIMIT.events);
  }),
];

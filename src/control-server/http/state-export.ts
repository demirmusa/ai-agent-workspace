import { setImmediate } from 'node:timers/promises';
import type { RouteContext } from './routes/context.js';
import { visibleProjects } from './page-query.js';
import { JSON_HEADERS, sendStream } from './request.js';

/** Keep the existing JSON envelope. Take the snapshot and serialize the shared live objects before the first await. */
export async function sendState(c: RouteContext) {
  const all = c.query.get('all'), complete = all === '1' || all === 'true';
  const { service, response } = c;
  if (complete) service.store.pages();
  const view = c.app.permissions.visibleState(service.publicState(c.query.get('journal') !== '0'), c.access);
  const revision = service.stateRevision();
  if (!complete) return c.send(200, { ...view, revision });
  const { tasks: _tasks, runs: _runs, questions: _questions, ...rest } = view;
  const prefix = JSON.stringify({ ...rest, revision }).slice(0, -1);
  const pages = service.store.exportRecords(visibleProjects(c));
  async function* chunks(first: string) {
    let separator = '';
    yield prefix + `,"${first}":[`;
    for (const part of pages) {
      if (part.name) { yield `],"${part.name}":[`; separator = ''; }
      else if (part.items) {
        yield separator + JSON.stringify(part.items).slice(1, -1);
        separator = ',';
        await setImmediate();
      }
    }
    yield ']}';
  }
  try {
    const first = pages.next().value;
    if (!first?.name) throw new Error('Missing state collection.');
    response.writeHead(200, JSON_HEADERS);
    await sendStream(response, chunks(first.name), service.runTransfer.limits.timeoutMs);
  } finally { pages.return(); }
}

import { route, type Route, type RouteContext } from './context.js';

/** Library API: workflows, schedules, agents, skills and skill discovery. */
type Crud = { list(c: RouteContext): unknown; create(input: unknown): unknown; get(id: string): unknown; update(id: string, input: unknown): unknown; remove(id: string): void };
/** The shared list/create/read/update/delete routes of a catalog resource, such as `workflows` and `workflows/:workflow`. */
function crud(resource: string, item: string, items: (c: RouteContext) => Crud): Route[] {
  const id = (c: RouteContext): string => c.args[item]!;
  return [
    route('GET', resource, (c) => c.send(200, items(c).list(c))),
    route('POST', resource, async (c) => c.send(201, items(c).create(await c.body()))),
    route('GET', `${resource}/:${item}`, (c) => c.send(200, items(c).get(id(c)))),
    route('PATCH', `${resource}/:${item}`, async (c) => c.send(200, items(c).update(id(c), await c.body()))),
    route('DELETE', `${resource}/:${item}`, (c) => { items(c).remove(id(c)); return c.ok(); }),
  ];
}

export const catalogRoutes: readonly Route[] = [
  ...crud('workflows', 'workflow', ({ service }) => ({ list: (c) => c.access.inProjects(service.publicState(false).workflows), create: (input) => service.workflows.create(input), get: (id) => service.workflows.workflow(id), update: (id, input) => service.workflows.update(id, input), remove: (id) => service.workflows.delete(id) })),
  route('POST', 'schedules/preview', async (c) => c.send(200, c.service.schedules.preview(await c.body(), Number(c.query.get('count') ?? '5')))),
  route('POST', 'schedules/:schedule/run', async (c) => { await c.body(); return c.send(201, c.service.schedules.runNow(c.args.schedule!)); }),
  ...crud('schedules', 'schedule', ({ service: { schedules } }) => ({ list: (c) => c.access.inProjects(schedules.list(c.query.get('projectId') ?? undefined)), create: (input) => schedules.create(input), get: (id) => schedules.schedule(id), update: (id, input) => schedules.update(id, input), remove: (id) => schedules.delete(id) })),
  ...crud('agents', 'agent', ({ service }) => ({ list: () => service.publicState(false).agents, create: (input) => service.catalog.createAgent(input), get: (id) => service.catalog.agent(id), update: (id, input) => service.catalog.updateAgent(id, input), remove: (id) => service.catalog.deleteAgent(id) })),
  route('GET', 'skill-discovery', async (c) => {
    // A closed request cancels the scan instead of letting it walk every root for nobody.
    const aborted = new AbortController(), cancel = (): void => { if (!c.response.writableEnded) aborted.abort(); };
    c.response.once('close', cancel);
    try { return c.send(200, await c.service.skillDiscovery.discover(c.service.store.state.projects, { refresh: c.query.get('refresh') === '1', signal: aborted.signal })); } finally { c.response.off('close', cancel); }
  }),
  route('POST', 'skill-discovery/share', async (c) => c.send(200, await c.service.skillDiscovery.share(c.service.store.state.projects, await c.body()))),
  route('POST', 'skill-discovery/remove', async (c) => c.send(200, await c.service.skillDiscovery.remove(c.service.store.state.projects, await c.body()))),
  route('POST', 'skill-discovery/import', async (c) => c.send(201, await c.service.importDiscoveredSkill(await c.body()))),
  route('POST', 'skills/import', async (c) => c.send(201, await c.service.catalog.importSkill(await c.body()))),
  ...crud('skills', 'skill', ({ service }) => ({ list: () => service.publicState(false).skills, create: (input) => service.catalog.createSkill(input), get: (id) => service.catalog.skill(id), update: (id, input) => service.catalog.updateSkill(id, input), remove: (id) => service.catalog.deleteSkill(id) })),
];

import type { CodeHostChange, CodeHostChangePoll, CodeHostChangeQuery } from '../../control-server/code-hosts.js';
import type { Project } from '../../control-server/types.js';
import { azureConnection, parseRepository, sameName } from './api.js';
import { wiqlDate, wiqlText, type AzureBoards } from './boards.js';

/**
 * Organization-level change detection: one WIQL query per organization and interval finds the work items changed since
 * the cursor in the team projects of its connected repositories (a comment, a state or a board move changes its work
 * item), and one batch read tells their team project and area path, so only the connected projects whose board holds
 * them synchronize. Pull requests and deletions are left to the core's periodic full sync, as on GitHub.
 */

/** Work items one poll reads at most; a busier window reports every repository of the scope. */
const MAX_CHANGED = 1_000;
/** Each query reaches this far back before the previous poll, for clocks that differ a little from Azure DevOps's. */
export const POLL_OVERLAP_MS = 2 * 60_000;
const MAX_SEEN = 1_000;

/** `since`: where the next query starts; `seen`: `<id>@<changed date>` of work items already reported in the overlap. */
interface Cursor { since: string; seen: string[] }
const time = (value: number): string => new Date(value).toISOString().replace(/\.\d{3}Z$/, 'Z');
function readCursor(value: string | null): Cursor | null {
  try {
    const cursor = JSON.parse(value ?? 'null') as Partial<Cursor> | null;
    if (!cursor || typeof cursor.since !== 'string' || Number.isNaN(Date.parse(cursor.since))) return null;
    return { since: time(Date.parse(cursor.since)), seen: Array.isArray(cursor.seen) ? cursor.seen.filter((entry) => typeof entry === 'string') : [] };
  } catch { return null; }
}

/** The organization a project's changes are polled with. */
export function changeScope(project: Project): string | null {
  const connection = azureConnection(project), repository = connection ? parseRepository(connection.repository) : null;
  return repository ? repository.organization.toLowerCase() : null;
}
/** Whether an area path is the board's area or under it. */
export const underArea = (path: unknown, area: string): boolean => typeof path === 'string' && (sameName(path, area) || path.toLowerCase().startsWith(`${area.toLowerCase()}\\`));

/** What changed in the organization's connected boards since `query.cursor`. */
export async function pollChanges(boards: AzureBoards, query: CodeHostChangeQuery, current = Date.now()): Promise<CodeHostChangePoll> {
  const previous = readCursor(query.cursor), boardsOf: Array<{ repository: string; project: string; area: string }> = [];
  let organization: string | undefined;
  for (const project of query.projects) {
    const connection = azureConnection(project), repository = connection ? parseRepository(connection.repository) : null;
    if (!connection || !repository || typeof connection.areaPath !== 'string') continue;
    organization ??= repository.organization;
    boardsOf.push({ repository: connection.repository, project: repository.project, area: connection.areaPath });
  }
  const since = previous?.since ?? time(current - POLL_OVERLAP_MS), nextSince = time(current - POLL_OVERLAP_MS);
  if (!organization || !boardsOf.length) return { changes: [], cursor: JSON.stringify({ since: nextSince, seen: [] }) };
  boards.api.seen(organization);
  const projects = [...new Map(boardsOf.map((board) => [board.project.toLowerCase(), board.project])).values()];
  const ids = await boards.query(organization, null, `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] IN (${projects.map(wiqlText).join(', ')}) AND [System.ChangedDate] >= ${wiqlDate(since)} ORDER BY [System.ChangedDate]`, MAX_CHANGED + 1);
  const changes = new Map<string, CodeHostChange>();
  const changed = (repository: string, workItem?: number): void => { const key = workItem === undefined ? repository : `${repository}#${workItem}`; if (!changes.has(key)) changes.set(key, { kind: 'workItem', repository, ...(workItem === undefined ? {} : { workItem }) }); };
  const seen = new Set(previous?.seen ?? []), nextSeen: string[] = [];
  if (ids.length > MAX_CHANGED) for (const board of boardsOf) changed(board.repository);
  else for (const item of await boards.items(organization, ids, ['System.Id', 'System.TeamProject', 'System.AreaPath', 'System.ChangedDate'])) {
    const changedAt = Date.parse(String(item.fields['System.ChangedDate'] ?? '')), key = `${item.id}@${Number.isFinite(changedAt) ? time(changedAt) : ''}`;
    if (Number.isFinite(changedAt) && changedAt >= Date.parse(nextSince)) nextSeen.push(key);
    if (seen.has(key)) continue;
    for (const board of boardsOf) if (sameName(item.fields['System.TeamProject'], board.project) && underArea(item.fields['System.AreaPath'], board.area)) changed(board.repository, item.id);
  }
  return { changes: [...changes.values()], cursor: JSON.stringify({ since: nextSince, seen: nextSeen.slice(-MAX_SEEN) }), budget: boards.api.rateBudget(organization) };
}

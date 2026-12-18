import { githubConnection, isRepositorySlug, ownerOf, type GitHubApi } from './api.js';
import { CodeHostRateLimited, type CodeHostChange, type CodeHostChangePoll, type CodeHostChangeQuery } from '../../control-server/code-hosts.js';
import { ControlError, type ControlProject } from '../../control-server/types.js';

/**
 * Organization-level change detection: one poll per account that owns connected repositories (an organization or a
 * user) instead of one query per project. A poll is one GraphQL query: an issue search for the account's issues updated
 * since the cursor (a new issue or comment updates its issue) plus the update time of every Projects board those
 * projects use. When several projects share a board that changed, its cards are read to find whose cards moved.
 * Issues the search index lists late, deleted issues and milestones are left to the core's periodic full sync.
 */

/** GitHub's search refuses longer queries; registered repositories are named one by one (`repo:`) while they fit, else the whole account is searched. */
const MAX_SEARCH_QUERY = 256;
/** Search results are read 100 at a time, at most this many pages; a busier window reports every repository of the scope. */
const MAX_SEARCH_PAGES = 10;
/** Card pages read from a shared board that changed; a larger board reports every repository on it. */
const MAX_BOARD_PAGES = 20;
/** Issues remembered from the overlap window, so they are not reported twice. */
const MAX_SEEN = 1_000;
/**
 * Each search reaches this far back before the previous poll, so issues GitHub's search index lists a little late, and a
 * clock that differs a little from GitHub's, are still covered; issues already reported (same update time) are not
 * reported again.
 */
export const SEARCH_OVERLAP_MS = 2 * 60_000;

/** `since`: where the next search starts; `seen`: `<repository>#<number>@<updatedAt>` of issues already reported in the overlap; `boards`: the last update time per board. */
interface Cursor { since: string; seen: string[]; boards: Record<string, string> }
interface Board { key: string; owner: string; ownerType: 'organization' | 'user'; number: number; status: string; repositories: Set<string> }

/** The account a project's changes are polled with: the owner of its repository. */
export function changeScope(project: ControlProject): string | null {
  const connection = githubConnection(project);
  return connection && isRepositorySlug(connection.repository) ? ownerOf(connection.repository).toLowerCase() : null;
}
/** A time as GitHub's search and timestamps write it, to the second. */
const searchTime = (time: number): string => new Date(time).toISOString().replace(/\.\d{3}Z$/, 'Z');
function readCursor(value: string | null): Cursor | null {
  try {
    const cursor = JSON.parse(value ?? 'null') as Partial<Cursor> | null;
    if (!cursor || typeof cursor.since !== 'string' || Number.isNaN(Date.parse(cursor.since))) return null;
    const boards = cursor.boards && typeof cursor.boards === 'object' ? Object.fromEntries(Object.entries(cursor.boards).filter(([, time]) => typeof time === 'string')) : {};
    return { since: searchTime(Date.parse(cursor.since)), seen: Array.isArray(cursor.seen) ? cursor.seen.filter((entry) => typeof entry === 'string') : [], boards };
  } catch { return null; }
}
const message = (errors: Array<{ message?: string }>): string => errors.map((error) => error?.message).filter(Boolean).join('; ') || 'no answer';
/** A rate limit stops the poll; any other failure of an optional read gives `fallback`. */
const orElse = <T>(fallback: T) => (error: unknown): T => { if (error instanceof CodeHostRateLimited) throw error; return fallback; };

/** What changed in the scope's connected repositories and boards since `query.cursor`. */
export async function pollChanges(github: GitHubApi, query: CodeHostChangeQuery, current = Date.now()): Promise<CodeHostChangePoll> {
  const previous = readCursor(query.cursor), repositories = new Map<string, string>(), boards = new Map<string, Board>();
  for (const project of query.projects) {
    const connection = githubConnection(project);
    if (!connection || !isRepositorySlug(connection.repository)) continue;
    repositories.set(connection.repository.toLowerCase(), connection.repository);
    if (typeof connection.owner !== 'string' || !/^[\w-]+$/.test(connection.owner) || !Number.isSafeInteger(connection.number) || connection.number < 1) continue;
    const ownerType = connection.ownerType === 'organization' ? 'organization' : 'user', key = `${ownerType}:${connection.owner.toLowerCase()}/${connection.number}`;
    const board = boards.get(key) ?? { key, owner: connection.owner, ownerType, number: connection.number, status: connection.statusField ?? 'Status', repositories: new Set<string>() };
    board.repositories.add(connection.repository); boards.set(key, board);
  }
  const changes = new Map<string, CodeHostChange>(), changed = (repository: string, workItem?: number) => {
    const key = workItem === undefined ? repository : `${repository}#${workItem}`;
    if (!changes.has(key)) changes.set(key, { kind: 'workItem', repository, ...(workItem === undefined ? {} : { workItem }) });
  };
  const since = previous?.since ?? searchTime(current - SEARCH_OVERLAP_MS), nextSince = searchTime(current - SEARCH_OVERLAP_MS);
  const named = [...repositories.values()].map((repository) => `repo:${repository}`).join(' '), terms = `is:issue updated:>=${since} sort:updated-asc`;
  const search = `${named} ${terms}`.length <= MAX_SEARCH_QUERY ? `${named} ${terms}` : `user:${query.scope} ${terms}`;
  // Boards of the scope's own account ride along with the first search page; boards of other accounts are asked with their account's credentials.
  const own = [...boards.values()].filter((board) => board.owner.toLowerCase() === query.scope.toLowerCase());
  const boardFields = (list: Board[], variables: Record<string, unknown>): { declarations: string; fields: string } => ({
    declarations: list.map((_, index) => `,$o${index}:String!,$n${index}:Int!`).join(''),
    fields: list.map((board, index) => { variables[`o${index}`] = board.owner; variables[`n${index}`] = board.number; return ` b${index}:${board.ownerType}(login:$o${index}){projectV2(number:$n${index}){id updatedAt}}`; }).join(''),
  });
  const boardTimes = new Map<string, { id: string; updatedAt: string }>();
  const readBoards = (list: Board[], data: any): void => list.forEach((board, index) => {
    const value = data?.[`b${index}`]?.projectV2;
    if (typeof value?.id === 'string' && typeof value.updatedAt === 'string') boardTimes.set(board.key, { id: value.id, updatedAt: value.updatedAt });
  });
  const seen = new Set(previous?.seen ?? []), nextSeen: string[] = [];
  let after: string | null = null, overflow = true;
  for (let page = 0; page < MAX_SEARCH_PAGES; page++) {
    const variables: Record<string, unknown> = { q: search, after }, extra = page === 0 ? boardFields(own, variables) : { declarations: '', fields: '' };
    const { data, errors } = await github.graphqlResult(`query($q:String!,$after:String${extra.declarations}){search(query:$q,type:ISSUE,first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{... on Issue{number updatedAt repository{nameWithOwner}}}}${extra.fields}}`, variables, query.scope);
    const result = data?.search;
    if (!result) throw new ControlError(`GitHub search failed: ${message(errors)}`, 502);
    if (page === 0) readBoards(own, data);
    for (const node of Array.isArray(result.nodes) ? result.nodes : []) {
      const name = String(node?.repository?.nameWithOwner ?? '').toLowerCase(), repository = repositories.get(name);
      if (!repository || !Number.isSafeInteger(node.number) || typeof node.updatedAt !== 'string') continue;
      const key = `${name}#${node.number}@${node.updatedAt}`;
      if (node.updatedAt >= nextSince) nextSeen.push(key);
      if (!seen.has(key)) changed(repository, node.number);
    }
    if (!result.pageInfo?.hasNextPage || typeof result.pageInfo.endCursor !== 'string') { overflow = false; break; }
    after = result.pageInfo.endCursor;
  }
  if (overflow) for (const repository of repositories.values()) changed(repository);
  const others = new Map<string, Board[]>();
  for (const board of boards.values()) if (!own.includes(board)) others.set(board.owner.toLowerCase(), [...others.get(board.owner.toLowerCase()) ?? [], board]);
  for (const [owner, list] of others) {
    const variables: Record<string, unknown> = {}, extra = boardFields(list, variables);
    const { data } = await github.graphqlResult(`query(${extra.declarations.slice(1)}){${extra.fields.trim()}}`, variables, owner).catch(orElse({ data: null, errors: [] }));
    readBoards(list, data);
  }
  const nextBoards: Record<string, string> = {};
  for (const board of boards.values()) {
    const time = boardTimes.get(board.key), before = previous?.boards[board.key];
    // A board that could not be read keeps its last time; the projects' own syncs report why.
    if (!time) { if (before) nextBoards[board.key] = before; continue; }
    nextBoards[board.key] = time.updatedAt;
    if (!previous || before === time.updatedAt) continue;
    if (board.repositories.size === 1 || !before) { for (const repository of board.repositories) changed(repository); continue; }
    for (const repository of await movedOnBoard(github, board, time.id, before).catch(orElse([...board.repositories]))) changed(repository);
  }
  return { changes: [...changes.values()], cursor: JSON.stringify({ since: nextSince, seen: nextSeen.slice(-MAX_SEEN), boards: nextBoards }), budget: github.rateBudget(query.scope) };
}

/** The repositories of a shared board whose cards changed after `before`; all of them when that cannot be told. */
async function movedOnBoard(github: GitHubApi, board: Board, id: string, before: string): Promise<string[]> {
  const byName = new Map([...board.repositories].map((repository) => [repository.toLowerCase(), repository])), moved = new Set<string>();
  let after: string | null = null;
  for (let page = 0; page < MAX_BOARD_PAGES; page++) {
    const data = await github.graphql('query($id:ID!,$after:String,$status:String!){node(id:$id){... on ProjectV2{items(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{updatedAt fieldValueByName(name:$status){... on ProjectV2ItemFieldSingleSelectValue{updatedAt}} content{... on Issue{repository{nameWithOwner}}}}}}}}', { id, after, status: board.status }, board.owner);
    const items = data?.node?.items;
    if (!items) break;
    for (const item of Array.isArray(items.nodes) ? items.nodes : []) {
      const repository = byName.get(String(item?.content?.repository?.nameWithOwner ?? '').toLowerCase());
      const updated = [item?.updatedAt, item?.fieldValueByName?.updatedAt].filter((time): time is string => typeof time === 'string');
      if (repository && updated.some((time) => time > before)) moved.add(repository);
    }
    if (!items.pageInfo?.hasNextPage) return moved.size ? [...moved] : [...board.repositories];
    after = items.pageInfo.endCursor;
  }
  return [...board.repositories];
}

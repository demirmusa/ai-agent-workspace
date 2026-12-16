import { createServer, type IncomingMessage, type Server } from 'node:http';

/**
 * A loopback stand-in for api.github.com that keeps a few organizations' repositories, issues, comments, milestones and
 * Projects boards in memory and answers the REST and GraphQL calls the GitHub plugin makes for sync and change polling.
 * It counts every request per rate limit resource, answers conditional GETs with 304 and sends GitHub's rate limit
 * headers, so tests can measure what polling costs; webhook tests read boards by node id. Repository variables hold
 * repository claims (AIWS_CONTROLLER). Its clock is Date.now(), which tests may fake.
 */
export interface FakeIssue { repository: string; number: number; title: string; body: string; state: 'open' | 'closed'; association: string; createdAt: string; updatedAt: string }
export interface FakeComment { id: number; repository: string; issue: number; body: string; author: string; association: string; createdAt: string }
export interface FakeBoardItem { id: string; repository: string; issue: number; status: string | null; updatedAt: string }
export interface FakeBoard { owner: string; ownerType: 'organization' | 'user'; number: number; id: string; updatedAt: string; items: FakeBoardItem[] }
export interface FakeRequest { method: string; path: string; resource: string; status: number; body: any }

const STATUSES = ['Backlog', 'Ready', 'In progress', 'Waiting', 'Paused', 'In review', 'Completing', 'Done', 'Failed', 'Cancelled'];
const iso = (time = Date.now()): string => new Date(time).toISOString().replace(/\.\d{3}Z$/, 'Z');

export class FakeGitHubApi {
  issues: FakeIssue[] = []; comments: FakeComment[] = []; boards: FakeBoard[] = []; requests: FakeRequest[] = [];
  /** Repository variables by `<owner/name>\n<variable>`, with a version for their ETag. */
  variables = new Map<string, { value: string; version: number }>();
  /** Remaining budget per resource; a resource at 0 answers 403 with `x-ratelimit-remaining: 0`. */
  remaining: Record<string, number> = { core: 5_000, graphql: 5_000, search: 30 };
  /** Seconds a 429 answer asks to wait, once, for the next request (secondary rate limit). */
  retryAfterOnce: number | undefined;
  /** Set to make search lag: issues updated within this many milliseconds are not found yet. */
  searchLagMs = 0;
  inFlight = 0;
  url = '';
  private server: Server | undefined;
  private nextComment = 1_000;
  private nextItem = 1;
  private milestoneVersion = 1;

  async start(): Promise<this> {
    this.server = createServer((request, response) => { void this.handle(request, response); });
    await new Promise<void>((done) => this.server!.listen(0, '127.0.0.1', () => done()));
    this.url = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
    return this;
  }
  close(): Promise<void> { return new Promise((done) => { if (!this.server) done(); else this.server.close(() => done()); }); }
  /** fetch that sends what the client addresses to api.github.com to this server instead. */
  readonly request = ((input: string | URL | Request, init?: RequestInit) => fetch(String(input).replace('https://api.github.com', this.url), init)) as typeof fetch;

  board(owner: string, number: number, ownerType: 'organization' | 'user' = 'organization'): FakeBoard {
    let board = this.boards.find((entry) => entry.owner === owner && entry.number === number);
    if (!board) this.boards.push(board = { owner, ownerType, number, id: `PVT_${owner}_${number}`, updatedAt: iso(), items: [] });
    return board;
  }
  /** An issue opened on GitHub (by an owner unless `association` says otherwise), optionally added to a board. */
  openIssue(repository: string, title: string, options: { body?: string; association?: string; board?: FakeBoard; status?: string } = {}): FakeIssue {
    const number = 1 + Math.max(0, ...this.issues.filter((issue) => issue.repository === repository).map((issue) => issue.number));
    const issue: FakeIssue = { repository, number, title, body: options.body ?? '', state: 'open', association: options.association ?? 'OWNER', createdAt: iso(), updatedAt: iso() };
    this.issues.push(issue);
    if (options.board) this.addItem(options.board, issue, options.status ?? null);
    return issue;
  }
  comment(issue: FakeIssue, body: string, association = 'OWNER'): FakeComment {
    const comment = { id: this.nextComment++, repository: issue.repository, issue: issue.number, body, author: 'musa', association, createdAt: iso() };
    this.comments.push(comment); issue.updatedAt = iso();
    return comment;
  }
  move(board: FakeBoard, issue: FakeIssue, status: string): void {
    const item = board.items.find((entry) => entry.repository === issue.repository && entry.issue === issue.number)!;
    item.status = status; item.updatedAt = iso(); board.updatedAt = iso();
  }
  /** Requests per resource since `from` (an index into `requests`); 304 answers are counted apart, GitHub does not charge them. */
  count(from = 0): { core: number; graphql: number; search: number; notModified: number; total: number } {
    const counts = { core: 0, graphql: 0, search: 0, notModified: 0, total: 0 };
    for (const request of this.requests.slice(from)) { if (request.status === 304) counts.notModified++; else { counts[request.resource as 'core']++; counts.total++; } }
    return counts;
  }

  private addItem(board: FakeBoard, issue: FakeIssue, status: string | null): FakeBoardItem {
    const item = { id: `PVTI_${this.nextItem++}`, repository: issue.repository, issue: issue.number, status, updatedAt: iso() };
    board.items.push(item); board.updatedAt = iso();
    return item;
  }
  private issueOf(nodeId: string): FakeIssue | undefined { return this.issues.find((issue) => `I_${issue.repository}#${issue.number}` === nodeId); }
  private restIssue(issue: FakeIssue) {
    return { number: issue.number, node_id: `I_${issue.repository}#${issue.number}`, title: issue.title, body: issue.body, html_url: `https://github.com/${issue.repository}/issues/${issue.number}`, state: issue.state, author_association: issue.association, created_at: issue.createdAt, updated_at: issue.updatedAt, labels: [], milestone: null };
  }
  private item(board: FakeBoard, item: FakeBoardItem) {
    const issue = this.issues.find((entry) => entry.repository === item.repository && entry.number === item.issue)!;
    return { id: item.id, updatedAt: item.updatedAt, fieldValueByName: item.status ? { name: item.status, updatedAt: item.updatedAt } : null,
      content: { id: `I_${issue.repository}#${issue.number}`, number: issue.number, title: issue.title, body: issue.body, url: `https://github.com/${issue.repository}/issues/${issue.number}`, state: issue.state.toUpperCase(), createdAt: issue.createdAt, authorAssociation: issue.association, repository: { nameWithOwner: issue.repository }, labels: { nodes: [] }, milestone: null } };
  }

  private async handle(request: IncomingMessage, response: import('node:http').ServerResponse): Promise<void> {
    this.inFlight++;
    let raw = ''; for await (const chunk of request) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined, path = request.url!.replace(/^\//, ''), method = request.method!;
    const resource = path === 'graphql' ? 'graphql' : path.startsWith('search/') ? 'search' : 'core';
    const reset = Math.floor(Date.now() / 1_000) + 3_600;
    const send = (status: number, value?: unknown, headers: Record<string, string> = {}) => {
      this.requests.push({ method, path, resource, status, body });
      if (status !== 304) this.remaining[resource] = Math.max(0, (this.remaining[resource] ?? 0) - 1);
      response.writeHead(status, { 'content-type': 'application/json', 'x-ratelimit-limit': resource === 'search' ? '30' : '5000', 'x-ratelimit-remaining': String(this.remaining[resource] ?? 0), 'x-ratelimit-reset': String(reset), 'x-ratelimit-resource': resource, ...headers });
      response.end(value === undefined ? undefined : JSON.stringify(value)); this.inFlight--;
    };
    if (this.retryAfterOnce !== undefined) { const seconds = this.retryAfterOnce; this.retryAfterOnce = undefined; send(429, { message: 'You have exceeded a secondary rate limit.' }, { 'retry-after': String(seconds) }); return; }
    if ((this.remaining[resource] ?? 0) <= 0) { send(403, { message: 'API rate limit exceeded.' }); return; }
    if (path === 'graphql') { send(200, this.graphql(String(body.query), body.variables ?? {})); return; }
    const url = new URL(path, 'http://fake/'), parts = url.pathname.split('/').filter(Boolean);
    const repository = parts[0] === 'repos' ? `${parts[1]}/${parts[2]}` : '', rest = parts.slice(3).join('/');
    if (method === 'GET' && rest === 'milestones') {
      const etag = `"milestones-${repository}-${this.milestoneVersion}"`;
      if (request.headers['if-none-match'] === etag) { send(304); return; }
      send(200, [], { etag }); return;
    }
    if (method === 'GET' && rest === 'issues') {
      const since = url.searchParams.get('since') ?? '', state = url.searchParams.get('state') ?? 'open';
      send(200, this.issues.filter((issue) => issue.repository === repository && issue.updatedAt >= since && (state === 'all' || issue.state === state)).map((issue) => this.restIssue(issue))); return;
    }
    if (method === 'GET' && rest === 'issues/comments') {
      const since = url.searchParams.get('since') ?? '';
      send(200, this.comments.filter((comment) => comment.repository === repository && comment.createdAt >= since).map((comment) => ({ id: comment.id, issue_url: `https://api.github.com/repos/${repository}/issues/${comment.issue}`, body: comment.body, user: { login: comment.author }, author_association: comment.association, created_at: comment.createdAt, html_url: `https://github.com/${repository}/issues/${comment.issue}#issuecomment-${comment.id}` }))); return;
    }
    const issueMatch = /^issues\/(\d+)$/.exec(rest), issue = issueMatch ? this.issues.find((entry) => entry.repository === repository && entry.number === Number(issueMatch[1])) : undefined;
    if (issue && method === 'PATCH') {
      if (typeof body.title === 'string') issue.title = body.title;
      if (typeof body.body === 'string') issue.body = body.body;
      if (body.state === 'open' || body.state === 'closed') issue.state = body.state;
      issue.updatedAt = iso(); send(200, this.restIssue(issue)); return;
    }
    if (issue && method === 'GET') { send(200, this.restIssue(issue)); return; }
    const commentsMatch = /^issues\/(\d+)\/comments$/.exec(rest);
    if (commentsMatch && method === 'POST') {
      const target = this.issues.find((entry) => entry.repository === repository && entry.number === Number(commentsMatch[1]))!;
      const comment = { id: this.nextComment++, repository, issue: target.number, body: body.body, author: 'aiws-bot', association: 'OWNER', createdAt: iso() };
      this.comments.push(comment); target.updatedAt = iso();
      send(201, { id: comment.id, html_url: `https://github.com/${repository}/issues/${target.number}#issuecomment-${comment.id}` }); return;
    }
    if (/^issues\/comments\/\d+\/reactions$/.test(rest) && method === 'POST') { send(201, { id: 1 }); return; }
    if (rest === 'actions/variables' && method === 'POST') {
      const key = `${repository}\n${body.name}`;
      if (this.variables.has(key)) { send(409, { message: 'Already exists - Variable already exists' }); return; }
      this.variables.set(key, { value: String(body.value), version: 1 }); send(201, {}); return;
    }
    const variableMatch = /^actions\/variables\/([\w]+)$/.exec(rest);
    if (variableMatch) {
      const key = `${repository}\n${variableMatch[1]}`, variable = this.variables.get(key);
      if (!variable) { send(404, { message: 'Not Found' }); return; }
      const etag = `"variable-${variable.version}-${variable.value}"`;
      if (method === 'GET') { if (request.headers['if-none-match'] === etag) send(304); else send(200, { name: variableMatch[1], value: variable.value }, { etag }); return; }
      if (method === 'PATCH') { this.variables.set(key, { value: String(body.value), version: variable.version + 1 }); send(204); return; }
      if (method === 'DELETE') { this.variables.delete(key); send(204); return; }
    }
    send(404, { message: 'Not Found' });
  }

  private graphql(query: string, variables: Record<string, any>): unknown {
    if (query.includes('search(query:')) {
      const q = String(variables.q), since = /updated:>=(\S+)/.exec(q)?.[1] ?? '', repositories = [...q.matchAll(/repo:(\S+)/g)].map((match) => match[1]!.toLowerCase()), owner = /user:(\S+)/.exec(q)?.[1]?.toLowerCase();
      const visible = iso(Date.now() - this.searchLagMs);
      const found = this.issues.filter((issue) => issue.updatedAt >= since && issue.updatedAt <= visible && (repositories.length ? repositories.includes(issue.repository.toLowerCase()) : issue.repository.toLowerCase().startsWith(`${owner}/`)))
        .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
      const start = variables.after ? Number(variables.after) : 0, page = found.slice(start, start + 100);
      const data: Record<string, unknown> = { search: { issueCount: found.length, pageInfo: { hasNextPage: start + 100 < found.length, endCursor: String(start + 100) }, nodes: page.map((issue) => ({ number: issue.number, updatedAt: issue.updatedAt, repository: { nameWithOwner: issue.repository } })) } };
      for (const match of query.matchAll(/b(\d+):(organization|user)\(login:\$o\d+\)/g)) {
        const board = this.boards.find((entry) => entry.owner === variables[`o${match[1]}`] && entry.number === variables[`n${match[1]}`]);
        data[`b${match[1]}`] = { projectV2: board ? { id: board.id, updatedAt: board.updatedAt } : null };
      }
      return { data };
    }
    if (/^query\(\$o0/.test(query)) {
      const data: Record<string, unknown> = {};
      for (const match of query.matchAll(/b(\d+):(organization|user)\(login:\$o\d+\)/g)) {
        const board = this.boards.find((entry) => entry.owner === variables[`o${match[1]}`] && entry.number === variables[`n${match[1]}`]);
        data[`b${match[1]}`] = { projectV2: board ? { id: board.id, updatedAt: board.updatedAt } : null };
      }
      return { data };
    }
    // The per-project change mark of earlier AIWS versions (repository's latest issue and milestone, board update time).
    if (query.includes('issues(first:1,orderBy')) {
      const repository = `${variables.repositoryOwner}/${variables.repositoryName}`, board = this.boards.find((entry) => entry.owner === variables.owner && entry.number === variables.number);
      const latest = this.issues.filter((issue) => issue.repository === repository).map((issue) => issue.updatedAt).sort().pop();
      const root = query.includes('organization(login:$owner)') ? 'organization' : 'user';
      return { data: { repository: { issues: { nodes: latest ? [{ updatedAt: latest }] : [] }, milestones: { nodes: [] } }, [root]: { projectV2: board ? { updatedAt: board.updatedAt } : null } } };
    }
    if (query.includes('fields(first:100')) {
      const board = this.boards.find((entry) => entry.owner === variables.owner && entry.number === variables.number);
      const root = query.includes('organization(login:$owner)') ? 'organization' : 'user';
      return { data: { [root]: { projectV2: board ? { id: board.id, fields: { nodes: [{ id: 'F_status', name: 'Status', options: STATUSES.map((name) => ({ id: `O_${name}`, name })) }], pageInfo: { hasNextPage: false, endCursor: null } } } : null } } };
    }
    // A board by its node id, as webhook board events name it.
    if (query.includes('... on ProjectV2{number owner')) {
      const board = this.boards.find((entry) => entry.id === variables.id);
      return { data: { node: board ? { number: board.number, owner: { login: board.owner } } : null } };
    }
    if (query.includes('items(first:100')) {
      const board = this.boards.find((entry) => entry.id === variables.id);
      const start = variables.after ? Number(variables.after) : 0, items = board?.items ?? [];
      return { data: { node: board ? { items: { nodes: items.slice(start, start + 100).map((item) => this.item(board, item)), pageInfo: { hasNextPage: start + 100 < items.length, endCursor: String(start + 100) } } } : null } };
    }
    if (query.includes('addProjectV2ItemById')) {
      const board = this.boards.find((entry) => entry.id === variables.project)!, issue = this.issueOf(variables.content)!;
      const existing = board.items.find((entry) => entry.repository === issue.repository && entry.issue === issue.number) ?? this.addItem(board, issue, null);
      return { data: { addProjectV2ItemById: { item: { id: existing.id } } } };
    }
    if (query.includes('updateProjectV2ItemFieldValue')) {
      const board = this.boards.find((entry) => entry.id === variables.project)!, item = board.items.find((entry) => entry.id === variables.item)!;
      item.status = String(variables.option).replace(/^O_/, ''); item.updatedAt = iso(); board.updatedAt = iso();
      return { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: item.id } } } };
    }
    return { errors: [{ message: `The fake GitHub does not answer this query: ${query.slice(0, 80)}` }] };
  }
}

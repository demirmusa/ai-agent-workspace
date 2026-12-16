import { randomUUID } from 'node:crypto';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

/**
 * A loopback stand-in for Azure DevOps (dev.azure.com, vssps.dev.azure.com and the Entra ID token endpoint in one
 * server) that keeps one organization's team projects, repositories, work items, comments, identities, pull requests and
 * branch policies in memory and answers the REST calls the Azure DevOps plugin makes. Git paths
 * (`/<org>/<project>/_git/<repo>/...`) are forwarded to a Git smart-HTTP server (git-http-server.ts), so pushes go
 * through AIWS's askpass. Requests need the PAT (Basic) or an access token the token endpoint issued (Bearer).
 */
export interface FakeIdentity { id: string; uniqueName: string; displayName: string; groups: string[] }
export interface FakeWorkItem { id: number; rev: number; fields: Record<string, any>; relations: Array<{ rel: string; url: string; attributes?: Record<string, unknown> }> }
export interface FakeComment { id: number; workItemId: number; text: string; format: 'markdown' | 'html'; createdBy: FakeIdentity; createdDate: string; reactions: string[] }
export interface FakePull { pullRequestId: number; repository: string; sourceRefName: string; targetRefName: string; title: string; description: string; status: 'active' | 'completed' | 'abandoned'; isDraft?: boolean; mergeStatus: string; forkSource?: unknown; workItems: number[]; lastMergeSourceCommit: string; lastMergeCommit?: string; autoCompleteSetBy?: string; completionOptions?: any }
export interface FakeRequest { method: string; path: string; status: number; body: any; authorization: string }

const STATES: Record<string, Array<{ name: string; category: string }>> = {
  'User Story': [{ name: 'New', category: 'Proposed' }, { name: 'Active', category: 'InProgress' }, { name: 'Resolved', category: 'Resolved' }, { name: 'Closed', category: 'Completed' }, { name: 'Removed', category: 'Removed' }],
  Issue: [{ name: 'To Do', category: 'Proposed' }, { name: 'Doing', category: 'InProgress' }, { name: 'Done', category: 'Completed' }],
  Bug: [{ name: 'New', category: 'Proposed' }, { name: 'Active', category: 'InProgress' }, { name: 'Resolved', category: 'Resolved' }, { name: 'Closed', category: 'Completed' }],
};
const iso = (time = Date.now()): string => new Date(time).toISOString();

export class FakeAzureDevOps {
  readonly organization = 'acme';
  readonly projects = [{ id: '11111111-1111-4111-8111-111111111111', name: 'Shop' }];
  readonly repositories = [{ id: '22222222-2222-4222-8222-222222222222', name: 'app', project: 'Shop', defaultBranch: 'refs/heads/main' }];
  readonly bot: FakeIdentity = { id: '99999999-9999-4999-8999-999999999999', uniqueName: 'aiws-bot@acme.test', displayName: 'AIWS bot', groups: ['[Shop]\\Contributors'] };
  identities: FakeIdentity[] = [this.bot];
  workItems: FakeWorkItem[] = []; comments: FakeComment[] = []; pulls: FakePull[] = []; requests: FakeRequest[] = [];
  /** Branch policy evaluations per pull request; a missing entry means no policy applies. */
  evaluations: Record<number, Array<{ status: string; isBlocking?: boolean }>> = {};
  /** The "Limit merge types" policy settings of main, when one is set. */
  mergeTypes: Record<string, boolean> | undefined;
  /** Branch heads the refs API reports. */
  refs: Record<string, string> = {};
  /** Commits a branch is ahead of main, for the diffs API; unset branches are 1 ahead. */
  ahead: Record<string, number> = {};
  /** Files on the default branch of acme/Shop/app, by path without the leading slash. */
  files: Record<string, string> = {};
  /** Answer the next request with 429 and this Retry-After. */
  retryAfterOnce: number | undefined;
  /** Entra ID: what the token endpoint accepts, and the access tokens it issued. */
  readonly clientSecret = 'sp-secret-0123456789abcdef';
  readonly federatedToken = 'federated-jwt-0123456789';
  issued: string[] = []; tokenRequests: Array<Record<string, string>> = [];
  pat = 'azure-pat-0123456789abcdefTOKEN';
  url = '';
  gitUrl: string | undefined;
  private server: Server | undefined;
  private nextId = 100; private nextComment = 5_000; private nextPull = 40;

  async start(): Promise<this> {
    this.server = createServer((request, response) => { void this.handle(request, response).catch((error) => { response.writeHead(500, { 'content-type': 'application/json' }); response.end(JSON.stringify({ message: String(error?.message ?? error) })); }); });
    await new Promise<void>((done) => this.server!.listen(0, '127.0.0.1', () => done()));
    this.url = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
    return this;
  }
  close(): Promise<void> { return new Promise((done) => { if (!this.server) done(); else { this.server.closeAllConnections?.(); this.server.close(() => done()); } }); }

  /** A person in the organization; `groups` are group names such as `[Shop]\Contributors`. */
  person(uniqueName: string, groups: string[] = ['[Shop]\\Contributors']): FakeIdentity {
    const identity = { id: randomUUID(), uniqueName, displayName: uniqueName.split('@')[0]!, groups };
    this.identities.push(identity); return identity;
  }
  /** A work item opened on Azure DevOps by `author`. */
  open(title: string, options: { author?: FakeIdentity; type?: string; area?: string; state?: string; description?: string; tags?: string[]; createdDate?: string } = {}): FakeWorkItem {
    const type = options.type ?? 'User Story';
    const item: FakeWorkItem = { id: this.nextId++, rev: 1, relations: [], fields: {
      'System.TeamProject': 'Shop', 'System.WorkItemType': type, 'System.AreaPath': options.area ?? 'Shop', 'System.Title': title, 'System.Description': options.description ?? '',
      'System.State': options.state ?? STATES[type]![0]!.name, 'System.Tags': (options.tags ?? []).join('; '), 'System.CreatedBy': this.ref(options.author ?? this.identities[1] ?? this.bot),
      'System.CreatedDate': options.createdDate ?? iso(), 'System.ChangedDate': options.createdDate ?? iso(), 'System.CommentCount': 0 } };
    this.workItems.push(item); return item;
  }
  comment(item: FakeWorkItem, text: string, author: FakeIdentity, format: 'markdown' | 'html' = 'markdown'): FakeComment {
    const comment: FakeComment = { id: this.nextComment++, workItemId: item.id, text, format, createdBy: author, createdDate: iso(), reactions: [] };
    this.comments.push(comment); item.fields['System.CommentCount'] = (item.fields['System.CommentCount'] ?? 0) + 1; this.touch(item);
    return comment;
  }
  pull(input: Partial<FakePull> & { sourceRefName: string }): FakePull {
    const pull: FakePull = { pullRequestId: this.nextPull++, repository: this.repositories[0]!.id, targetRefName: 'refs/heads/main', title: 'PR', description: '', status: 'active', mergeStatus: 'succeeded', workItems: [], lastMergeSourceCommit: 'a'.repeat(40), ...input };
    this.pulls.push(pull); return pull;
  }
  item(id: number): FakeWorkItem | undefined { return this.workItems.find((item) => item.id === id); }
  touch(item: FakeWorkItem): void { item.rev++; item.fields['System.ChangedDate'] = iso(); }
  /** Requests to a path, by method. */
  calls(method: string, pattern: RegExp): FakeRequest[] { return this.requests.filter((entry) => entry.method === method && pattern.test(entry.path)); }
  private ref(identity: FakeIdentity) { return { id: identity.id, uniqueName: identity.uniqueName, displayName: identity.displayName, descriptor: `aad.${identity.id}` }; }
  private descriptor(group: string): string { return `Microsoft.TeamFoundation.Identity;S-1-9-${Buffer.from(group.toLowerCase()).toString('hex').slice(0, 24)}`; }

  private authorized(header: string): boolean {
    if (header === `Basic ${Buffer.from(`:${this.pat}`).toString('base64')}`) return true;
    return header.startsWith('Bearer ') && this.issued.includes(header.slice(7));
  }
  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1'), method = request.method ?? 'GET';
    if (/^\/[^/]+\/[^/]+\/_git\//.test(url.pathname) && this.gitUrl) { this.forwardGit(request, response, url); return; }
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const send = (status: number, value: unknown, headers: Record<string, string> = {}) => {
      this.requests.push({ method, path: `${url.pathname}${url.search}`, status, body: raw && !raw.startsWith('client_id') && !/^[a-z_]+=/.test(raw) ? JSON.parse(raw) : raw, authorization: String(request.headers.authorization ?? '') });
      response.writeHead(status, { 'content-type': 'application/json', ...headers }); response.end(value === undefined ? '' : JSON.stringify(value));
    };
    // Microsoft Entra ID's token endpoint.
    const token = /^\/([^/]+)\/oauth2\/v2\.0\/token$/.exec(url.pathname);
    if (token && method === 'POST') {
      const form = Object.fromEntries(new URLSearchParams(raw)); this.tokenRequests.push(form);
      const ok = form.scope === '499b84ac-1321-427f-aa17-267ca6975798/.default' && form.grant_type === 'client_credentials' && (form.client_secret === this.clientSecret || (form.client_assertion === this.federatedToken && form.client_assertion_type === 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'));
      if (!ok) { send(401, { error: 'invalid_client', error_description: `secret ${form.client_secret ?? ''} rejected` }); return; }
      const issued = `entra-token-${randomUUID()}`; this.issued.push(issued);
      send(200, { access_token: issued, expires_in: 3599, token_type: 'Bearer' }); return;
    }
    if (!this.authorized(String(request.headers.authorization ?? ''))) { send(401, { message: 'TF400813: not authorized' }); return; }
    if (this.retryAfterOnce !== undefined) { const seconds = this.retryAfterOnce; this.retryAfterOnce = undefined; send(429, { message: 'throttled' }, { 'retry-after': String(seconds), 'x-ratelimit-resource': 'ATCPU', 'x-ratelimit-limit': '200', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.ceil(Date.now() / 1000) + seconds) }); return; }
    const body = raw ? JSON.parse(raw) : undefined, path = decodeURIComponent(url.pathname), q = url.searchParams;
    const project = this.projects[0]!, repository = this.repositories[0]!;
    let match: RegExpExecArray | null;
    const route = (pattern: RegExp) => (match = pattern.exec(path)) !== null;
    if (method === 'GET' && route(/^\/acme\/_apis\/connectionData$/)) { send(200, { authenticatedUser: { id: this.bot.id, providerDisplayName: this.bot.displayName, properties: { Account: { $value: this.bot.uniqueName } } } }); return; }
    if (method === 'GET' && route(/^\/acme\/_apis\/identities$/)) {
      const ids = q.get('identityIds'), filter = q.get('filterValue');
      if (ids) { const identity = this.identities.find((entry) => entry.id === ids.toLowerCase()); send(200, { value: identity ? [{ id: identity.id, providerDisplayName: identity.displayName, isContainer: false, properties: { Account: { $value: identity.uniqueName }, Mail: { $value: identity.uniqueName } }, memberOf: identity.groups.map((group) => this.descriptor(group)) }] : [] }); return; }
      if (filter && /^\[[^\]]+\]\\/.test(filter)) { const known = ['[Shop]\\Contributors', '[Shop]\\Project Administrators', '[Shop]\\Readers'].find((group) => group.toLowerCase() === filter.toLowerCase()); send(200, { value: known ? [{ id: randomUUID(), isContainer: true, descriptor: this.descriptor(known), providerDisplayName: known }] : [] }); return; }
      const identity = this.identities.find((entry) => entry.uniqueName.toLowerCase() === filter?.toLowerCase());
      send(200, { value: identity ? [{ id: identity.id, providerDisplayName: identity.displayName, isContainer: false, properties: { Account: { $value: identity.uniqueName }, Mail: { $value: identity.uniqueName } } }] : [] }); return;
    }
    if (method === 'GET' && route(/^\/acme\/_apis\/git\/repositories$/)) { send(200, { value: this.repositories.map((entry) => ({ id: entry.id, name: entry.name, project: { id: project.id, name: entry.project, visibility: 'private' } })) }); return; }
    if (method === 'GET' && route(/^\/acme\/Shop\/_apis\/wit\/workitemtypes\/([^/]+)\/states$/)) { const states = STATES[match![1]!]; send(states ? 200 : 404, states ? { value: states } : { message: 'no type' }); return; }
    if (method === 'GET' && route(/^\/acme\/Shop\/_apis\/wit\/workitemtypecategories\/Microsoft\.RequirementCategory$/)) { send(200, { referenceName: 'Microsoft.RequirementCategory', defaultWorkItemType: { name: 'User Story' }, workItemTypes: [{ name: 'User Story' }] }); return; }
    if (method === 'GET' && route(/^\/acme\/Shop\/_apis\/wit\/workitemtypecategories$/)) { send(200, { value: [{ referenceName: 'Microsoft.RequirementCategory', defaultWorkItemType: { name: 'User Story' }, workItemTypes: [{ name: 'User Story' }] }, { referenceName: 'Microsoft.BugCategory', workItemTypes: [{ name: 'Bug' }] }] }); return; }
    if (method === 'GET' && route(/^\/acme\/Shop\/_apis\/wit\/classificationnodes\/Areas$/)) { send(200, { name: 'Shop', children: [{ name: 'Web', children: [{ name: 'Checkout' }] }] }); return; }
    if (method === 'GET' && route(/^\/acme\/Shop\/_apis\/wit\/tags$/)) { send(200, { value: [...new Set(this.workItems.flatMap((item) => String(item.fields['System.Tags'] ?? '').split(';').map((tag) => tag.trim()).filter(Boolean)))].map((name) => ({ id: randomUUID(), name })) }); return; }
    if (method === 'POST' && route(/^\/acme\/(?:Shop\/)?_apis\/wit\/wiql$/)) { const ids = this.wiql(String(body.query), path.includes('/Shop/')); send(200, { workItems: ids.slice(0, Number(q.get('$top') ?? 20_000)).map((id) => ({ id })) }); return; }
    if (method === 'POST' && route(/^\/acme\/_apis\/wit\/workitemsbatch$/)) {
      const items = (body.ids as number[]).map((id) => this.item(id)).filter((item): item is FakeWorkItem => !!item);
      send(200, { value: items.map((item) => ({ id: item.id, rev: item.rev, fields: body.fields ? Object.fromEntries(body.fields.map((name: string) => [name, item.fields[name]])) : { ...item.fields }, ...(body.$expand === 'Relations' ? { relations: item.relations } : {}) })) }); return;
    }
    if (route(/^\/acme\/(?:Shop\/)?_apis\/wit\/workitems\/(\d+)$/)) {
      const item = this.item(Number(match![1]));
      if (!item) { send(404, { message: `TF401232: Work item ${match![1]} does not exist.` }); return; }
      if (method === 'GET') { send(200, { id: item.id, rev: item.rev, fields: item.fields, ...(q.get('$expand') === 'relations' ? { relations: item.relations } : {}) }); return; }
      if (method === 'DELETE') { this.workItems = this.workItems.filter((entry) => entry !== item); send(200, { id: item.id }); return; }
      if (method === 'PATCH') { const error = this.apply(item, body); if (error) { send(400, { message: error }); return; } this.touch(item); send(200, { id: item.id, rev: item.rev, fields: item.fields, relations: item.relations }); return; }
    }
    if (method === 'POST' && route(/^\/acme\/Shop\/_apis\/wit\/workitems\/\$(.+)$/)) {
      const type = match![1]!, states = STATES[type];
      if (!states) { send(404, { message: 'unknown type' }); return; }
      const item: FakeWorkItem = { id: this.nextId++, rev: 1, relations: [], fields: { 'System.TeamProject': 'Shop', 'System.WorkItemType': type, 'System.State': states[0]!.name, 'System.CreatedBy': this.ref(this.bot), 'System.CreatedDate': iso(), 'System.ChangedDate': iso(), 'System.CommentCount': 0, 'System.Tags': '' } };
      const error = this.apply(item, body); if (error) { send(400, { message: error }); return; }
      this.workItems.push(item); send(200, { id: item.id, rev: item.rev, fields: item.fields, relations: item.relations }); return;
    }
    if (route(/^\/acme\/Shop\/_apis\/wit\/workItems\/(\d+)\/comments$/)) {
      const item = this.item(Number(match![1])); if (!item) { send(404, { message: 'no item' }); return; }
      if (method === 'GET') { const list = this.comments.filter((comment) => comment.workItemId === item.id).sort((a, b) => a.id - b.id); send(200, { comments: list.map((comment) => ({ id: comment.id, workItemId: comment.workItemId, text: comment.text, format: comment.format, createdBy: this.ref(comment.createdBy), createdDate: comment.createdDate })), count: list.length }); return; }
      if (method === 'POST') { const comment = this.comment(item, String(body.text), this.bot, q.get('format') === 'markdown' ? 'markdown' : 'html'); send(200, { id: comment.id, workItemId: item.id, text: comment.text }); return; }
    }
    if (method === 'PUT' && route(/^\/acme\/Shop\/_apis\/wit\/workItems\/(\d+)\/comments\/(\d+)\/reactions\/(\w+)$/)) {
      const comment = this.comments.find((entry) => entry.workItemId === Number(match![1]) && entry.id === Number(match![2]));
      if (!comment) { send(404, { message: 'no comment' }); return; }
      comment.reactions.push(match![3]!); send(200, { type: match![3] }); return;
    }
    const repo = `/acme/Shop/_apis/git/repositories/app`;
    if (method === 'GET' && path === '/acme/_apis/git/repositories') { send(200, { value: [...this.repositories.map((entry) => ({ id: entry.id, name: entry.name, project: { id: project.id, name: entry.project, visibility: 'private' } })), { id: '33333333-3333-4333-8333-333333333333', name: 'old', isDisabled: true, project: { id: project.id, name: 'Shop' } }] }); return; }
    if (method === 'GET' && path === `${repo}/items`) {
      const file = (q.get('path') ?? '').replace(/^\//, '');
      if (file === 'docs') { send(200, { path: '/docs', isFolder: true, gitObjectType: 'tree' }); return; }
      if (this.files[file] === undefined) { send(404, { message: `TF401174: The item '/${file}' could not be found.` }); return; }
      send(200, { path: `/${file}`, gitObjectType: 'blob', content: this.files[file], contentMetadata: { isBinary: false } }); return;
    }
    if (method === 'GET' && path === repo) { send(200, { id: repository.id, name: repository.name, project: { id: project.id, name: project.name }, defaultBranch: repository.defaultBranch, webUrl: `${this.url}/acme/Shop/_git/app` }); return; }
    if (method === 'GET' && path === `${repo}/refs`) { const name = `refs/${q.get('filter')}`; send(200, { value: this.refs[name] ? [{ name, objectId: this.refs[name] }] : [] }); return; }
    if (method === 'POST' && path === `${repo}/refs`) { const results = (body as any[]).map((update) => { const ok = this.refs[update.name] === update.oldObjectId; if (ok) delete this.refs[update.name]; return { name: update.name, success: ok }; }); send(200, { value: results }); return; }
    if (method === 'GET' && path === `${repo}/diffs/commits`) { send(200, { aheadCount: this.ahead[q.get('targetVersion') ?? ''] ?? 1, behindCount: 0, changes: [] }); return; }
    if (method === 'GET' && path === `${repo}/pullrequests`) {
      const list = this.pulls.filter((pull) => pull.sourceRefName === q.get('searchCriteria.sourceRefName') && pull.targetRefName === q.get('searchCriteria.targetRefName'));
      send(200, { value: list.map((pull) => this.pullJson(pull)) }); return;
    }
    if (method === 'POST' && path === `${repo}/pullrequests`) {
      if (this.pulls.some((pull) => pull.status === 'active' && pull.sourceRefName === body.sourceRefName && pull.targetRefName === body.targetRefName)) { send(409, { message: 'TF401179: An active pull request for the source and target branch already exists.' }); return; }
      const pull = this.pull({ sourceRefName: body.sourceRefName, targetRefName: body.targetRefName, title: body.title, description: body.description, workItems: (body.workItemRefs ?? []).map((ref: any) => Number(ref.id)) });
      for (const id of pull.workItems) this.item(id)?.relations.push({ rel: 'ArtifactLink', url: `vstfs:///Git/PullRequestId/${project.id}%2F${repository.id}%2F${pull.pullRequestId}`, attributes: { name: 'Pull Request' } });
      send(201, this.pullJson(pull)); return;
    }
    if (route(/^\/acme\/Shop\/_apis\/git\/repositories\/app\/pull[Rr]equests\/(\d+)(\/.*)?$/)) {
      const pull = this.pulls.find((entry) => entry.pullRequestId === Number(match![1])), rest = match![2] ?? '';
      if (!pull) { send(404, { message: 'no pull request' }); return; }
      if (method === 'GET' && !rest) { send(200, this.pullJson(pull)); return; }
      if (method === 'GET' && rest === '/workitems') { send(200, { value: pull.workItems.map((id) => ({ id: String(id) })) }); return; }
      if (method === 'GET' && rest === '/iterations') { send(200, { value: [{ id: 1 }, { id: 2 }] }); return; }
      if (method === 'GET' && rest === '/iterations/2/changes') { send(200, { changeEntries: [{ item: { path: '/src/a.ts' }, changeType: 'edit' }, { item: { path: '/src' , isFolder: true }, changeType: 'edit' }, { item: { path: '/src/new.ts' }, changeType: 'add' }, { item: { path: '/src/b.ts' }, originalPath: '/src/old.ts', changeType: 'edit, rename' }, { item: { path: '/gone.txt' }, changeType: 'delete' }] }); return; }
      if (method === 'PATCH' && !rest) {
        if (body.description !== undefined) pull.description = body.description;
        if (body.autoCompleteSetBy) { pull.autoCompleteSetBy = body.autoCompleteSetBy.id; pull.completionOptions = body.completionOptions; }
        if (body.status === 'completed') {
          if (body.lastMergeSourceCommit?.commitId !== pull.lastMergeSourceCommit) { send(409, { message: 'TF401192: The source branch changed.' }); return; }
          pull.status = 'completed'; pull.completionOptions = body.completionOptions; pull.lastMergeCommit = 'c'.repeat(40);
        }
        send(200, this.pullJson(pull)); return;
      }
    }
    if (method === 'GET' && route(/^\/acme\/Shop\/_apis\/policy\/configurations$/)) { send(200, { value: this.mergeTypes ? [{ isEnabled: true, isBlocking: true, type: { id: 'fa4e907d-c16b-4a4c-9dfa-4916e5d171ab' }, settings: this.mergeTypes }] : [] }); return; }
    if (method === 'GET' && route(/^\/acme\/Shop\/_apis\/policy\/evaluations$/)) { const id = Number(/\/(\d+)$/.exec(q.get('artifactId') ?? '')?.[1]); send(200, { value: (this.evaluations[id] ?? []).map((evaluation) => ({ status: evaluation.status, configuration: { isBlocking: evaluation.isBlocking ?? true, isEnabled: true } })) }); return; }
    if (method === 'POST' && route(/^\/acme\/_apis\/security\/permissionevaluationbatch$/)) { const evaluation = body.evaluations[0]; send(200, { evaluations: [{ ...evaluation, value: evaluation.token === `repoV2/${project.id}/${repository.id}` && evaluation.permissions === 4 }] }); return; }
    send(404, { message: `Fake Azure DevOps has no ${method} ${path}` });
  }
  private pullJson(pull: FakePull) {
    return { pullRequestId: pull.pullRequestId, repository: { id: pull.repository, name: 'app', project: { name: 'Shop' } }, sourceRefName: pull.sourceRefName, targetRefName: pull.targetRefName, title: pull.title, description: pull.description, status: pull.status, isDraft: !!pull.isDraft,
      mergeStatus: pull.mergeStatus, ...(pull.forkSource ? { forkSource: pull.forkSource } : {}), lastMergeSourceCommit: { commitId: pull.lastMergeSourceCommit }, ...(pull.lastMergeCommit ? { lastMergeCommit: { commitId: pull.lastMergeCommit } } : {}), ...(pull.autoCompleteSetBy ? { autoCompleteSetBy: { id: pull.autoCompleteSetBy } } : {}) };
  }
  /** Applies a JSON Patch; returns an error message for what Azure DevOps refuses. */
  private apply(item: FakeWorkItem, operations: any[]): string | undefined {
    for (const operation of operations) {
      if (operation.path === '/relations/-') { item.relations.push(operation.value); continue; }
      const field = /^\/fields\/(.+)$/.exec(operation.path)?.[1];
      if (!field) return `Unsupported path ${operation.path}`;
      if (field === 'System.State' && !STATES[item.fields['System.WorkItemType']]?.some((state) => state.name === operation.value)) return `TF401320: State ${operation.value} is not valid.`;
      item.fields[field] = operation.value;
    }
    return undefined;
  }
  /** Evaluates the WIQL shapes the plugin writes. */
  private wiql(query: string, projectScoped: boolean): number[] {
    const where = /WHERE (.*?)(?: ORDER BY (.*))?$/s.exec(query);
    if (!where) throw new Error(`Bad WIQL: ${query}`);
    const conditions = where[1]!.split(' AND ');
    const literal = (text: string) => text.trim().replace(/^'|'$/g, '').replace(/''/g, "'");
    const list = (text: string) => [...text.matchAll(/'((?:[^']|'')*)'/g)].map((entry) => entry[1]!.replace(/''/g, "'"));
    const tests = conditions.map((condition) => {
      let m: RegExpExecArray | null;
      if ((m = /^\[([\w.]+)\] = @project$/.exec(condition))) return (item: FakeWorkItem) => item.fields['System.TeamProject'] === 'Shop' && projectScoped;
      if ((m = /^\[([\w.]+)\] IN GROUP '([^']+)'$/.exec(condition))) return (item: FakeWorkItem) => ['User Story'].includes(item.fields[m![1]!]);
      if ((m = /^\[([\w.]+)\] NOT IN \((.*)\)$/.exec(condition))) { const values = list(m[2]!); return (item: FakeWorkItem) => !values.includes(item.fields[m![1]!]); }
      if ((m = /^\[([\w.]+)\] IN \((.*)\)$/.exec(condition))) { const values = list(m[2]!).map((value) => value.toLowerCase()); return (item: FakeWorkItem) => values.includes(String(item.fields[m![1]!]).toLowerCase()); }
      if ((m = /^\[([\w.]+)\] UNDER (.*)$/.exec(condition))) { const area = literal(m[2]!).toLowerCase(); return (item: FakeWorkItem) => { const value = String(item.fields[m![1]!]).toLowerCase(); return value === area || value.startsWith(`${area}\\`); }; }
      if ((m = /^\[([\w.]+)\] >= @today - (\d+)$/.exec(condition))) { const since = Date.now() - Number(m[2]) * 86_400_000; return (item: FakeWorkItem) => Date.parse(item.fields[m![1]!]) >= since; }
      if ((m = /^\[([\w.]+)\] >= (.*)$/.exec(condition))) { const since = Date.parse(literal(m[2]!)); return (item: FakeWorkItem) => Date.parse(item.fields[m![1]!]) >= since; }
      if ((m = /^\[([\w.]+)\] > (\d+)$/.exec(condition))) { const value = Number(m[2]); return (item: FakeWorkItem) => Number(item.fields[m![1]!]) > value; }
      if ((m = /^\[([\w.]+)\] = (.*)$/.exec(condition))) { const value = literal(m[2]!); return (item: FakeWorkItem) => item.fields[m![1]!] === value; }
      throw new Error(`Unsupported WIQL condition: ${condition}`);
    });
    const found = this.workItems.filter((item) => tests.every((test) => test(item)));
    const order = where[2] ?? '[System.Id]';
    found.sort((a, b) => order.includes('ChangedDate') ? Date.parse(a.fields['System.ChangedDate']) - Date.parse(b.fields['System.ChangedDate']) : order.includes('DESC') ? b.id - a.id : a.id - b.id);
    return found.map((item) => item.id);
  }
  private forwardGit(request: IncomingMessage, response: ServerResponse, url: URL): void {
    const target = new URL(this.gitUrl!);
    const forwarded = httpRequest({ host: target.hostname, port: target.port, method: request.method, path: `${url.pathname}${url.search}`, headers: request.headers }, (answer) => { response.writeHead(answer.statusCode ?? 502, answer.headers); answer.pipe(response); });
    forwarded.on('error', () => { if (!response.headersSent) response.writeHead(502); response.end(); });
    request.pipe(forwarded);
  }
}

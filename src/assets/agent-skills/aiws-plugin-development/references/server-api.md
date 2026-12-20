# Server code, HTTP API and CLI

## server.js (optional)

For an ES module in `server.js`, include `{"type":"module","private":true}` in a `package.json` at the plugin root
to avoid Node's `MODULE_TYPELESS_PACKAGE_JSON` warning. Alternatively, use a `.mjs` file and set the manifest's
`server` path accordingly.

When the manifest has `"server": "server.js"` and the plugin is enabled, the control server imports the file as an
ES module inside its own Node.js (≥22) process and calls `activate(context)`. It runs with the same rights as AIWS:
file system, network, child processes. Use it for things the browser cannot do: call external APIs (the browser page's
CSP blocks cross-origin requests), read files, react to task events while no window is open, add agent prompt context.

```js
export async function activate(context) {
  const { routes, aiws, log, settings, storage, events, prompt, plugin } = context;
  routes.get('/ping', () => ({ ok: true, version: plugin.version }));
  return () => { /* cleanup on disable */ };
}
export function deactivate() {} // optional
```

- Turning the plugin off (or uninstalling/updating it) calls the returned cleanup function, `deactivate()` and every
  `context.onDispose` callback, and removes its routes, listeners, prompt contributors and code hosts.
- Each activation imports the file with a new URL, so disable → enable reloads edited server code. Node caches imported
  dependencies by URL; restart AIWS after changing helper modules imported by `server.js`.
- An exception in `activate` marks the server code `error` (see `aiws control plugins show <id>` → `server.error` and
  `aiws control plugins logs <id>`); the browser part still loads.
- Plain dependencies: put them next to `server.js` (relative imports) or bundle them. A `node_modules` folder is copied
  with the plugin but counts against the 50 MiB / 1000 file limit.

### `context`

| Member | Description |
|---|---|
| `apiVersion` | `1` |
| `plugin` | `{ id, version, directory, manifest }` — `directory` is the installed (or linked) folder. |
| `log.info/warn/error(...parts)` | Keeps the last 200 lines; shown by `aiws control plugins logs <id>` and the plugin card. |
| `settings.get(key?)`, `settings.onChange(fn(values))` | Values of the manifest settings (with defaults). |
| `storage.get(key?)`, `storage.set(key, value)`, `storage.delete(key)` | The same JSON storage the browser sees through `aiws.storage` (Promise-based). |
| `routes.get/post/put/patch/delete(pattern, handler)` | Adds an HTTP route (below). |
| `events.on(name, fn)` | Server-side events (below); returns a disposer. |
| `prompt.contribute(fn(task, run))` | Text added to the agent prompt when a task run starts (below); returns a disposer. |
| `codeHosts.register(provider)` | Adds a code host: repositories, work items, comments, pull requests (below); returns a disposer. |
| `aiws.state()` | Snapshot of the live state: projects, settings, catalogs, `projectStats`, and the live tasks, runs and questions (active work, not every record). |
| `aiws.tasks.query(filter?)`, `aiws.runs.query(filter?)` | A page read from the database, newest first (tasks by creation, runs by start): `{ items, nextCursor, total }`. Tasks: `projectId`, `status`, `id` (a value or an array), `archived` (`false` default, `true`, `'all'`), `q`, `milestoneId`, `sessionContinuation`, `updatedSince`, `order` (`'updated'`: by last update instead of creation; a loop over pages in that order can miss a task updated meanwhile). Runs: `projectId`, `taskId`, `status`, `id`, `startedSince`, `finishedSince`. Both: `cursor` (the previous page's `nextCursor`), `limit` (1-200, default 50). |
| `aiws.tasks()`, `aiws.runs()` | Deprecated: every task or run, read from the database at each call; the plugin log warns once per activation. Use `query()`. |
| `aiws.task(id)` | A copy of the task; throws a 404 error for unknown ids. |
| `aiws.createTask(input)`, `aiws.updateTask(id, input)` | Same validation as `POST/PATCH /api/tasks`. Returns the saved task. |
| `aiws.setTaskData(id, values)` | Replaces this plugin's `pluginData` on the task (`null` deletes). |
| `aiws.sendMessage(id, text)` | Sends a chat message to the task's agent. |
| `response(status, body, headers?)` | Return from a route for a custom status, headers or a non-JSON body. |
| `onDispose(fn)` | Extra cleanup. |

### Routes

```js
routes.get('/items', ({ query }) => list(query.filter));
routes.get('/items/:id', ({ params }) => find(params.id));
routes.post('/items', async ({ body }) => { if (!body?.name) return context.response(400, { error: 'name is required' }); return create(body); });
routes.get('/files/*', ({ params }) => read(params['*']));            // '*' captures the rest of the path
routes.get('/report.csv', () => context.response(200, 'a,b\n1,2\n', { 'Content-Type': 'text/csv; charset=utf-8' }));
```

- Served at `/api/plugins/<plugin id>/routes/<pattern>` with the same authentication as the AIWS API (the browser helper
  `aiws.http.route('items/42')` adds the token; external callers send `Authorization: Bearer $AIWS_CONTROL_TOKEN` when the
  server has a token). A run token, which agents in Docker workers hold instead of the control token, does not reach
  plugin routes (403). On a multi-user service (sign-in) the handler does not know who calls, so plugin routes and storage
  writes are for system administrators (others get 403), and an API token reaches them only with the `admin` scope;
  everyone signed in may read the plugin list and storage. Do not return data of projects from a route on the assumption
  that the caller may see them.
- Pattern segments: literal, `:name` (one segment) and a final `*`. Methods: GET, POST, PUT, PATCH, DELETE.
- Handler request: `{ method, path, params, query, body, headers }`. Bodies must be JSON (`Content-Type: application/json`).
  `headers` never contains `Authorization` or `Cookie`.
- Response headers may set `Content-Type` and similar, but not the security headers (CSP, `X-Content-Type-Options`,
  `X-Frame-Options`, cross-origin policies), `Set-Cookie` or CORS headers; those are dropped.
- Return a JSON-serializable value (200), `undefined` (204) or `context.response(...)`. A thrown error becomes a
  500 `{ "error": "Plugin route failed: <message>" }` and is logged.
- Disabled plugins have no routes (404 "This plugin has no running server code").

### Events

| Event | Payload |
|---|---|
| `task.created` | `{ task }` |
| `task.updated` | `{ task }` (any field change, including other plugins' data) |
| `task.statusChanged` | `{ task, from, to }` |
| `task.deleted` | `{ taskId }` |
| `run.started` | `{ run }` |
| `run.finished` | `{ run }` with `run.status` `completed`, `failed`, `cancelled` or `interrupted` |
| `state` | `{}` after every state change (avoid heavy work here) |

Listeners run synchronously after each state broadcast (at most every 40 ms), once per record its database commits
changed: a task created and edited before the broadcast gives one `task.created`, and `task.updated` fires when the
task's `updatedAt` moved. Do slow work asynchronously and catch your own errors (uncaught ones are logged). Updating a task inside `task.updated` triggers another `task.updated` — guard against loops.

### Agent prompt context

```js
prompt.contribute((task, run) => {
  const data = task.pluginData?.[context.plugin.id];
  return data?.criteria?.length ? `Acceptance criteria:\n${data.criteria.map(c => `- ${c.text}`).join('\n')}` : null;
});
```

Non-empty results of all plugins are added to the task prompt under `Plugin context:` as `[<plugin id>] <text>` (max
20 000 characters per contribution). The function must be synchronous and fast; it runs when a run starts.

### Code hosts

A code host is where a project's repository lives and its work is tracked (GitHub is the built-in one, in
`src/plugins/github`). The AIWS core talks only to this interface (`src/control-server/code-hosts.ts`), so a plugin can
add another host. Register one provider per host; `id` is 2–41 lowercase letters, digits or `-` and must be unique.

```js
context.codeHosts.register({
  id: 'acme', name: 'Acme Code',
  identity: { status: async () => ({ authenticated: true, source: 'token', login: 'bot', scopes: [], missing: [] }) },
  repositories: { fromRemote: url => /^https:\/\/code\.acme\.test\/(.+?)(?:\.git)?$/.exec(url)?.[1] ?? null, detect: async path => ({ repository: 'team/app' }) },
  connections: { validate: input => ({ host: 'acme', repository: String(input.repository) }), connect: async (project, options) => ({ host: 'acme', repository: 'team/app' }) },
  workItems: { noun: 'ticket', sync, download, lookup },
  comments: { list, post, react },
  pullRequests: { create, changes, merge, deleteBranch },
});
```

Every capability is optional; AIWS uses the ones present (`GET /api/code-hosts` lists them). All methods may be async.

| Capability | Members | AIWS uses it for |
|---|---|---|
| `identity` | `status()`, `authorize?()`, `credentialEnv?` (env names whose values are redacted), `secrets?()` (secret values held in memory, such as short-lived tokens, also redacted), `gitCredentials?(repository)` → `{ username, password, expiresAt? }` or undefined | Settings and `aiws control code-hosts status/authorize`; `gitCredentials` authenticates the server's own Git over HTTPS (fetch, pull, push, clone) to the host's remotes |
| `repositories` | `fromRemote(url)` → `owner/name` or null, `detect(path)` (throw `MissingRemote` when the folder has no remote of the host), `cloneUrl?(repository)` (not called yet), `list?()` → `[{ repository, url, private?, topics?, pushedAt?, archived? }]` with HTTPS clone URLs (others are dropped; `pushedAt` is the last push as an ISO time), `file?(repository, path)` → the file's text on the default branch or `null` (throw over 64 KiB, `MAX_REPOSITORY_FILE`) | Detect, connect, choosing the host of a folder and its pull requests; `list` fills the repository picker of "clone from URL", bulk onboarding and discovery (`GET /api/code-hosts/:host/repositories`, `listsRepositories` in `GET /api/code-hosts`); `file` lets opt-in discovery read `.aiws.yml` before cloning and is read again only when `pushedAt` changes (`readsFiles`); `fromRemote` picks the host whose `gitCredentials` authenticate the clone |
| `connections` | `validate(input)` → connection with `host`, `connect(project, options, repositoryCreated?)` | `POST /api/projects/:id/connect`, project edits |
| `workItems` | `noun`, `sync(project, tasks, { defaultProvider, intakeSince, connectedAt, ignored, images })` → `{ tasks, labels, milestones?, untrusted?, opened?, openedBy? }`, `download(project, tasks, options)`, `lookup(project, number)`, `delete?(project, link)` | Sync (intake, status, labels, milestones), work item download, Blocked by `#n`, task deletion |
| `labels` | `list(project)`, `export(project, labels)` | Label import and export |
| `comments` | `list(project, since)` → `[{ id, workItem, body, author, authorId?, trusted, createdAt, url, own? }]`, `post(project, workItem, body, images?)`, `react?(project, id, 'seen'\|'failed', workItem)` (`workItem`: the work item the comment is on) | Questions and answers, run replies, requests with the trigger word |
| `pullRequests` | `create(project, task)`, `changes(project, task)`, `merge(project, task)` → `{ number, url, merged, message, headSha, headRef?, mergeSha?, alreadyMerged? }` (set `alreadyMerged: true` when the host reports the pull request merged before the call, so the service does not audit that merge as its own), `deleteBranch(project, branch)` | Task delivery when the merge mode is pull request |
| `changes` | `scope(project)` → the account one poll covers (such as the organization) or null; `poll({ scope, projects, cursor })` → `{ changes: [{ kind, repository, workItem? }], cursor, budget?: [{ resource, limit, remaining, resetAt }] }`; or per project `mark(project)` → a string that changes when the project changes on the host | Automatic sync: one poll per scope every interval, a full sync only of projects whose repository changed (plus one per project every 15 minutes); `mark` is asked per project when there is no `poll` |
| `images` | `allows(url)`, `headers?(url)` | Downloading images in work item bodies |
| `signIn` | `authorizationUrl({ redirectUri, state, codeChallenge })` → URL string; `complete({ redirectUri, code, codeVerifier })` → `{ subject, login, name?, email?, emailVerified?, groups? }` (`subject` = the host's stable user id, `groups` = organizations/teams). AIWS owns state, PKCE (S256), sessions and the allow list; register it only while your OAuth app is configured, and never keep or log the user's token | The sign-in dialog of a multi-user service whose `AIWS_AUTH_CODE_HOST` names your host |
| `webhooks` | `verify(request)` → boolean (signature over the raw body, constant-time, never throws); `parse(request, projects)` → `{ id, changes: [{ kind, repository, workItem? }] }` (or a promise); `error?` (a configuration problem: every delivery is refused and settings show it). `request` is `{ headers, body: Buffer }` | `POST /api/code-hosts/<id>/webhook` (no session or token): AIWS checks `verify` first, drops a delivery whose `id` it has seen, and hands the changes to the same place as `changes.poll`. Offered while the change detection mode is `webhook` or `both` and automatic sync is on |
| `claims` | `read(project)` → controller id or null, `claim(project, controller)` → the owner afterwards (atomic on the host), `takeOver(project, controller)`, `release(project, controller)` (only its own claim) | Making sure one control center works on each repository: connect, sync, polling, webhooks, run start. A project starts no run and posts no comment until the core has seen this control center hold the claim; it checks saved connections, and at plugin start or registration unchecked ones, in the background |
| `users` | `lookup(login)` → `{ id, login, name?, email?, url? }` or null; accept the login or the stable id, return `id` as the host's stable account id (a string) | A system administrator links a person's account (`PUT /api/users/:user/accounts/:host`, `aiws control users link`) |

`sync` returns the project's tasks updated plus new ones (`workItem: { number, url, ... }` links a task to its work
item; give new tasks an id such as `task_<uuid>`); AIWS keeps local edits made meanwhile and applies the rest. Never
import a work item opened by someone without write access (list its number in `untrusted`). Import new work items in
the status they have on the host (Backlog when they have none) and list the ones opened at or after `connectedAt` in
`opened`: AIWS makes them Ready when they contain the trigger word or when the project starts new work items
automatically (`autoStartWorkItems`, optionally only with `autoStartLabel`); the next sync gets the task's new status
to write back. Leave out work items from before the connection, so they never start by themselves. Report who opened
each `opened` item in `openedBy` (`{ [number]: { id, login } }`) and the author of each comment in `authorId`, with the
host's stable account id (not the login, which can be renamed): AIWS maps it to the AIWS user the account is linked to,
records that person as the one who asked, and in a project with `linkedUsersOnly` refuses accounts nobody linked or
whose person lacks the role. Without an id such an item or comment never runs in such a project. Trusted
comments that contain the trigger word (`settings.agentTrigger`, `/ai` by default) become requests; `own: true` marks a
comment AIWS posted. A host's sync work runs only while its plugin is on, and its journal events start with its id
(`acme.sync`, `acme.error`, `acme.merge`, ...).

Change detection: AIWS groups connected projects by `changes.scope(project)` and calls `changes.poll` once per scope
every `autoSyncSeconds` with the scope's projects and the `cursor` the previous poll returned (`null` the first time,
when every project of the scope synchronizes once). Name each change's `repository` exactly as the project's connection
does; only projects of this service connected to a changed repository synchronize, other repositories are ignored. AIWS
stores the cursor, so put no secret in it. Throw an error with a numeric `retryAt` (ms, when to try again) when the
host asks to wait, and return `budget` from the poll so settings show the requests left. Each project still
runs a full sync every 15 minutes for what a poll cannot see.

Webhooks: keep the secret in your plugin (from an environment variable or a secret file, never from settings, logs or
storage) and include `webhooks` only while one is configured; with a broken configuration include it with `error` so
the problem shows. `verify` gets the raw body before anything parses it: compare the signature in constant time
(`crypto.timingSafeEqual`) and return false for anything wrong. `parse` runs only after `verify` accepted; `id` is the
host's delivery id (the same on a redelivery), `changes` name repositories as the given `projects`' connections do
(drop the rest), and events you do not use give no changes. AIWS reads at most 1 MiB, answers 401 alike for every
refused delivery, and in mode `webhook` still polls each scope every 5 minutes as a fallback. A delivery only makes
projects synchronize sooner: never put its content into tasks yourself, the sync reads the host.

Repository claims: when several control centers watch the same organization, `claims` records on the host which one
owns a repository. `claim` must be atomic (when two claim at once, exactly one wins; GitHub creates a repository
variable, which fails when it exists) and return the owner afterwards; `read` runs before every sync, so keep it cheap;
`release` deletes only a claim that names the given controller. AIWS decides when to claim, release and take over, and
ignores repositories another control center owns. Claims are opt-in per control center (`controllerClaims`,
`AIWS_CONTROLLER_CLAIMS`); while they are off AIWS calls none of the methods.

The app draws the host-neutral parts of the interface itself (a subtab per host, the connection status card, the sync
settings); the host's connection form, status rows and texts come from the plugin's browser module with
`aiws.codeHosts.register` (client-api.md, "`aiws.codeHosts`"). A host without one gets the neutral parts only.

`gitCredentials(repository)` is asked before every network Git command the server runs against a remote the host
recognises (`fromRemote`): fetching a task's base branch, Git panel fetch/pull/push, pushing and deleting task branches,
cloning. AIWS hands the answer to that one Git command through an askpass helper (`GIT_ASKPASS`): it never goes to
`.git/config`, the remote URL, the command line, the journal or an error message, and it goes only to HTTPS URLs (plain
HTTP only to this computer) of the remote's own server. Define `gitCredentials` only while the host has credentials
for Git, and return `expiresAt` (ISO time) for short-lived tokens so they are asked for again in time; list the
tokens you hold in `identity.secrets()` (also replaced ones until they expire) so the journal, task messages and
posted comments redact them. Where the user configured a Git credential helper for the URL in their system or global
Git configuration (a desktop with a credential manager or `gh auth setup-git`), Git keeps using it and `gitCredentials`
is not asked; a helper in the repository's own `.git/config` is ignored.

## HTTP API (control server)

All paths are under the AIWS server (default `http://127.0.0.1:4317`); send `Authorization: Bearer <token>` when
`AIWS_CONTROL_TOKEN` is set. Bodies are JSON.

| Method & path | Description |
|---|---|
| `GET /api/plugins` | `{ apiVersion, directory, plugins: PluginInfo[] }` — re-scans the plugin folder. |
| `POST /api/plugins` | Install: `{ "path": "<absolute folder>", "mode": "copy" \| "link" }` or `{ "archive": "<base64 zip>", "fileName": "x.zip" }`. Same id replaces the installed version (settings/storage kept). |
| `GET /api/plugins/:id` | One `PluginInfo`. |
| `PATCH /api/plugins/:id` | `{ "enabled": true \| false, "settings": { "key": value \| null } }` (null resets to default). |
| `DELETE /api/plugins/:id` | Uninstall (a linked folder is only unlinked). Task `pluginData` is kept. |
| `GET /api/plugins/:id/logs` | `{ logs: [{ at, level, message }] }` |
| `GET /api/plugins/:id/storage[/:key]` | `{ values }` or `{ value }` |
| `PUT /api/plugins/:id/storage/:key` | `{ "value": any }` |
| `DELETE /api/plugins/:id/storage/:key` | |
| `* /api/plugins/:id/routes/...` | The plugin's own routes. |
| `GET /plugins/:id/:stamp/<file>` | Static plugin files (the browser uses `PluginInfo.assetBase`). |
| `GET/POST /api/plugin-skill` | Status / install of this skill (`{ "force": true }` overwrites local edits). |
| `GET /api/code-hosts` | Registered code hosts: `[{ id, name, pluginId, enabled, capabilities, workItemNoun? }]`. |
| `GET /api/code-hosts/:host/auth`, `POST /api/code-hosts/:host/authorize` | A host's account state; start its sign-in. |
| `PATCH /api/tasks/:id` | `{ "pluginData": { "<id>": {...} \| null } }` changes only the named plugins' data. |

`PluginInfo`: `{ id, directory, mode: 'copy'|'link', enabled, installedAt, updatedAt, error?, manifest?, settings,
assetBase, server: { declared, status: 'inactive'|'active'|'error', error?, routes: ['GET /ping', ...] } }`.

Installed plugins live in `<AIWS data>/plugins/<id>/` (default `~/.aiws/control/plugins`); enabled state, settings and
storage in `<AIWS data>/plugins.json`. Changes are pushed to open windows, which load or unload plugins live.

## CLI

```text
aiws control plugins list
aiws control plugins show <id>
aiws control plugins install <folder|file.zip> [--link]   # --link: development mode, no copy
aiws control plugins enable <id> | disable <id>
aiws control plugins settings <id> ['{"key":"value"}']
aiws control plugins logs <id>
aiws control plugins remove <id>
aiws control plugins pack <folder> [--out file.zip]        # validates plugin.json, writes <id>-<version>.zip
aiws control plugins skill [--force]                       # installs this skill for Codex and Claude Code
aiws agent-skills install --skill aiws-plugin-development  # same, with --provider/--scope options
```

`aiws control --url <url>` targets another server. Commands print JSON and exit non-zero on errors.

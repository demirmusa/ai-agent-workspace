AI Agent Workspace can be extended with plugins. A plugin is a folder with a `plugin.json`, an optional browser module, CSS, color themes and optional Node.js code that runs in the control server.

This page is an overview. The full API reference is in the plugin development skill, [src/assets/agent-skills/aiws-plugin-development](https://github.com/demirmusa/ai-agent-workspace/tree/main/src/assets/agent-skills/aiws-plugin-development) (`references/client-api.md`, `server-api.md`, `manifest.md`, `theme-tokens.md`, `recipes.md`), and working examples are in [examples/plugins](https://github.com/demirmusa/ai-agent-workspace/tree/main/examples/plugins).

## What a plugin can do

| Capability | Where it appears | API |
|---|---|---|
| Change colors and fonts | The whole UI, dark and light | `themes` in plugin.json, `aiws.themes`, `aiws.styles` |
| Add a sidebar item | Sidebar | `aiws.sidebar.addItem` |
| Add a top bar button | Header, left of **Prepare with AI** / **New task** | `aiws.topbar.addButton` |
| Add a full page | Main area | `aiws.pages.register` |
| Add a project tab | Next to Board, Terminal, Scheduled tasks, Sessions, Project settings | `aiws.projectTabs.add` |
| Add fields to the task window | Below the description or as a tab | `aiws.taskForm.addSection` |
| Add sections, tabs and actions to the task panel | Information tab, a new tab, the "⋯" menu | `aiws.taskDetail.*` |
| Add badges to task cards | Board and list | `aiws.taskCard.addBadge` |
| Customize tool calls in the chat | Task chat rows and cards | `aiws.conversation.addToolView` |
| Add a panel above the chat | Task chat | `aiws.conversation.addPanel` |
| Commands and keyboard shortcuts | Everywhere | `aiws.commands.register` |
| Store its own data on a task | `task.pluginData[<plugin id>]` | `ctx.saveData`, `aiws.tasks.setData` |
| A settings form | Settings → Plugins → the plugin's card | `settings` in plugin.json, `aiws.settings` |
| React to events | Task created, status changed, run finished | `aiws.events.on`, `events.on` on the server |
| Server routes and calls to outside services | `/api/plugins/<id>/routes/...` | `server.js` → `routes.get/post...` |
| Add context to the agent prompt | When a task run starts | `server.js` → `prompt.contribute` |
| Connect projects to a code host (repositories, work items, comments, pull requests) | Project connection, sync, task links, delivery | `server.js` → `codeHosts.register`, `aiws.codeHosts` |
| The code host's own interface: its connection form, connection status rows and texts | New project dialog, Project settings → Git, Settings → Git | `aiws.codeHosts.register` |

Everything a plugin registers belongs to it. Disable, reload or remove the plugin and its menus, pages, tabs, badges, styles, listeners, routes and code hosts are removed. A failing plugin does not break the app; the error is listed on its card.

`aiws.state()` is the page's live state: the [live](HTTP-API#live-state) tasks, runs and questions (active work), plus the ones the page's views loaded (a board's done column, an opened task's runs). It is not every task. `aiws.tasks.query(filter)` reads a page of any tasks from the server (`{ items, nextCursor, total }`, the filters of `GET /api/tasks`) and adds them to what the page holds; `aiws.tasks.list()` and `get()` see what the page holds. `task:deleted` fires only for a task the server deleted, and `task:created` only for one the server reports as just created, never for a task the page reads for the first time. Counts over every task come from `projectStats` (open tasks, tasks by status, per milestone and per label). Its `events` and `messages` are only the newest entries of the journal (200 when the page loaded, then every new one), and each task's `journal` is its message count and newest three events. A plugin that needs a task's, a run's or a project's whole journal reads it page by page through the [journal endpoints](HTTP-API#journal).

When a user loses access to projects or system data, the browser removes restricted records before notifying plugins. It unmounts plugin views so a subsequent render uses the new scope. Release cached data in `unmount` and handle `AbortError` for pending reads. Losing visibility of a task does not emit `task:deleted`.

On the server, `context.aiws.state()` is the live state too. `context.aiws.tasks()` and `context.aiws.runs()` read every task and run from the database at each call; they are deprecated (the plugin log says so once per activation) and will be removed. Read a page instead with `context.aiws.tasks.query({ projectId?, status?, archived?, q?, milestoneId?, updatedSince?, order?, id?, cursor?, limit? })` or `context.aiws.runs.query({ projectId?, taskId?, status?, startedSince?, finishedSince?, id?, cursor?, limit? })`; a list filter takes a value or an array. Task and run events (`task.created`, `run.finished`, ...) keep coming for every record, live or not.

## Built-in plugins

These plugins ship with AIWS. The technology plugins are on without installation and make the task chat understand the commands of a technology; the GitHub and Azure DevOps plugins are off until you turn them on, so AIWS works only locally by default.

| Plugin | In the chat |
|---|---|
| `aiws.dotnet` | `dotnet test`, `build`, `publish`, `run`, EF Core: test projects, failures with stack traces, build errors |
| `aiws.react-native` | Expo, EAS, Metro, Gradle, CocoaPods, Xcode, adb, Detox, Maestro |
| `aiws.electron` | electron-builder, Forge, rebuild: packaging steps and outputs, warnings about weakened security settings |
| `aiws.angular` | `ng` and `nx`: bundle sizes, budget warnings, build errors, Karma and Jest results |
| `aiws.github` | Off by default. The GitHub [code host](#code-hosts) (server code in `src/plugins/github`, its connection form in `client.js`): project connection, board and issue sync, issue download, answers and requests from issue comments, run outcomes posted to issues. While it is off these controls are hidden; git work, pushes and pull requests keep working |
| `aiws.azure-devops` | Off by default. The Azure DevOps [code host](#code-hosts) (server code and its API mapping, `DESIGN.md`, in `src/plugins/azure-devops`; its connection form in `client.js`): Azure Repos repositories and pull requests, Azure Boards work items and states, work item comments, change polling and service hooks. See [Azure DevOps Integration](Azure-DevOps-Integration) |

They can be turned on or off under **Settings → Plugins** but not removed. Installing a plugin with the same `id` replaces the built-in one until you remove it.

## Install a plugin

Open **Settings → Plugins** and use the **Install a plugin** card.

| Way | How |
|---|---|
| Folder | Enter the full folder path (or **Choose folder…** in the desktop app) and click **Install from folder**. The folder is copied. |
| ZIP | **Upload ZIP file** |
| CLI | `aiws control plugins install <folder or file.zip>` |

An installed plugin is active immediately in every open window, without a restart. Reinstalling the same `id` replaces the version and keeps its settings and stored data. **Scan again** picks up plugins you copied into the install folder by hand.

Try it with the bundled example:

```text
aiws control plugins install examples/plugins/aiws-example-plugin
```

Each card under **Installed plugins** has an on/off switch, **Details** (id, folder, routes, contributions, errors), the generated settings form, **Show server logs**, **Reload** and remove.

```text
aiws control plugins list
aiws control plugins show <id>
aiws control plugins enable <id>
aiws control plugins disable <id>
aiws control plugins settings <id> '{"key":"value"}'
aiws control plugins logs <id>
aiws control plugins remove <id>
```

Installed plugins live in `<data directory>/plugins/<id>/` (default `~/.aiws/control/plugins`). Enabled state, settings and plugin storage are in `<data directory>/plugins.json`.

## Themes

The **Theme** card on the same page lists the default theme and every theme that plugins bring. The choice is stored on this device. The light/dark switch in the sidebar changes the mode of the selected theme.

A theme redefines the design tokens of the app for dark mode, light mode or both. A plugin can consist of nothing but themes, with no code:

```json
{
  "id": "acme.midnight",
  "name": "Midnight",
  "version": "1.0.0",
  "themes": [{
    "id": "midnight",
    "name": { "tr": "Gece Yarısı", "en": "Midnight" },
    "dark":  { "ground": "#0f1222", "surface": "#151935", "ink": "#dfe3f5", "accent": "#8b7bff" },
    "light": { "ground": "#f6f7fc", "surface": "#ffffff", "ink": "#1b1f3a", "accent": "#5b47e0" }
  }]
}
```

- A mode the theme does not define keeps the built-in values.
- An optional `css` file is loaded only while the theme is selected, for things tokens cannot express, such as fonts. Ship fonts inside the plugin; external addresses are blocked.
- Keep text-to-background contrast at 4.5:1 or better.

`examples/plugins/aiws-theme-sunset` is a complete theme-only plugin.

## Write a plugin

### Folder layout

```text
acme.task-timer/
  plugin.json        required manifest
  plugin.js          browser ES module ("main")
  style.css          styles loaded while the plugin is on ("styles")
  server.js          optional Node.js module ("server")
  package.json       for server.js: { "type": "module", "private": true }
  icon.svg           card icon ("icon")
  themes/x.css       optional theme stylesheet
```

### plugin.json

```json
{
  "id": "acme.task-timer",
  "name": { "tr": "Görev Zamanlayıcı", "en": "Task Timer" },
  "version": "1.0.0",
  "apiVersion": 1,
  "description": "Tracks time spent on tasks.",
  "main": "plugin.js",
  "styles": ["style.css"],
  "server": "server.js",
  "settings": [
    { "key": "roundTo", "type": "number", "label": "Round to (min)", "min": 1, "max": 60, "default": 5 }
  ]
}
```

`id`, `name` and `version` are required. The `id` (3 to 64 characters: lowercase letters, digits, `.`, `-`, `_`) is permanent; task data, storage, settings and URLs depend on it. Text fields accept a plain string or `{ "tr": "...", "en": "..." }`. Setting types are `text`, `textarea`, `password`, `number`, `boolean`, `select` and `color`. `"enabledByDefault": false` keeps a plugin off until the user turns it on.

### Browser module

```js
export function activate(aiws) {
  aiws.sidebar.addItem({ id: 'hello', label: 'Hello', icon: 'spark', page: 'hello' });
  aiws.pages.register({
    id: 'hello',
    title: 'Hello',
    render(container) { container.innerHTML = '<p>Hello world</p>'; },
  });
}
```

Task text is user and agent content. Build HTML with ``aiws.ui.html`...` ``, which escapes every value.

### Server module

```js
export async function activate(context) {
  const { routes, events, prompt, log, plugin } = context;
  routes.get('/ping', () => ({ ok: true, version: plugin.version }));
  events.on('task.statusChanged', ({ task, from, to }) => log.info(`${task.title}: ${from} -> ${to}`));
  prompt.contribute(task => task.pluginData?.[plugin.id]?.note ?? null);
}
```

Routes are served under `/api/plugins/<id>/routes/` with the same authentication as the rest of the API; an agent in a Docker worker holds a [run token](Security#run-tokens), which does not reach them. Route handlers do not learn who calls them, so on a multi-user service only system administrators reach plugin routes and change plugin storage (with an [API token](Security#api-tokens), only one with the `admin` scope); everyone signed in may read the plugin list and storage (see [Permissions](Security#permissions)). Text returned by `prompt.contribute` is added to the agent prompt under `Plugin context:` when a run starts.

### Code hosts

A code host is where a project's repository lives and where its work is tracked: GitHub today, other hosts such as Azure DevOps through plugins. The core (sync, task links, delivery, comments and triggers, settings, CLI and UI) talks only to the code host interface in `src/control-server/code-hosts.ts`; nothing in the core knows GitHub. A plugin's server code registers a provider:

```js
export function activate(context) {
  context.codeHosts.register({
    id: 'fakehost', name: 'Fake Host',
    repositories: { fromRemote: url => /^https:\/\/fake\.test\/([^/]+\/[^/.]+)/.exec(url)?.[1] ?? null, detect: async path => ({ repository: 'acme/app' }) },
    connections: { validate: input => ({ host: 'fakehost', repository: String(input.repository) }), connect: async project => ({ host: 'fakehost', repository: 'acme/app' }) },
    workItems: { noun: 'ticket', sync: async (project, tasks, options) => ({ tasks, labels: [] }), download: async () => ({ repository: 'acme/app', tasks: [], labels: [], untrusted: 0 }), lookup: async (project, number) => ({ number, title: '', body: '', url: '', state: 'open' }) },
    comments: { list: async (project, since) => [], post: async (project, workItem, body) => ({ id: 1, url: '' }) },
    pullRequests: { create: async (project, task) => ({ number: 1 }), changes: async () => ({ root: null, branch: null, base: null, files: [] }), merge: async () => ({ number: 1, url: '', merged: false, message: 'Waiting', headSha: '' }), deleteBranch: async () => true },
  });
}
```

Every capability is optional; the core uses the ones a provider has, and `GET /api/code-hosts` lists them.

| Capability | What it does | Used by |
|---|---|---|
| `identity` | Account status, sign-in, environment variables that hold credentials and secrets held in memory such as short-lived tokens (`secrets()`; both kept out of logs), Git credentials | Settings, `aiws control code-hosts status/authorize`; `gitCredentials` authenticates the service's Git over HTTPS (fetch, pull, push, clone) to the host's remotes |
| `repositories` | Recognize a remote URL, detect a folder's repository, clone URL, list repositories | Project form, connect, delivery; `list()` → `[{ repository, url, private?, topics?, pushedAt?, archived? }]` (HTTPS clone URLs) fills the repository picker of **Clone from URL**, bulk onboarding and discovery, and `GET /api/code-hosts/:host/repositories`; `GET /api/code-hosts` flags such a host `listsRepositories`. `file(repository, path)` → the file's text on the default branch or `null` (at most 64 KiB) lets [opt-in discovery](Core-Concepts#opt-in-discovery) look for `.aiws.yml` before cloning, and flags the host `readsFiles`. `cloneUrl` is not called yet |
| `connections` | Validate and create `Project.connection` | Project connect and edit |
| `workItems` | Two-way sync (intake, status, labels, milestones), download, lookup, delete. The sync reports the work items it imported that were opened since the connection (`opened`) and who opened each (`openedBy`: `{ [number]: { id, login } }`); the core decides which of them start | Sync, automatic start of new work items, Blocked by references, task deletion |
| `labels` | Import and export the repository's labels | Project labels |
| `comments` | List comments (with the author's stable account id, `authorId`), post questions/answers/results, react (`react(project, commentId, reaction, workItem)`: the comment's work item is passed for hosts whose reaction API needs it) | Questions, run replies, trigger requests |
| `pullRequests` | Create, read changes, merge, delete the branch. `merge` returns `alreadyMerged: true` when the host reports the pull request merged before the call (by a person or the host's auto-merge), so the service does not audit that merge as its own | Task delivery |
| `changes` | Change detection for automatic sync: `scope(project)` names the account (such as the organization) one poll covers and `poll({ scope, projects, cursor })` returns `{ changes: [{ kind, repository, workItem? }], cursor, budget? }`; or, without scopes, `mark(project)`, a string that changes when the project changes on the host | Automatic sync: one poll per scope every interval; only projects connected to a changed repository synchronize. See [Change detection](#change-detection) |
| `images` | Which image URLs tasks may download, with which headers | Task images |
| `signIn` | People sign in to a multi-user service with their account on the host: `authorizationUrl({ redirectUri, state, codeChallenge })` and `complete({ redirectUri, code, codeVerifier })` returning `{ subject, login, name?, email?, emailVerified?, groups? }`. The service owns state, PKCE, sessions and who may sign in; include it only while the host's OAuth app is configured | The sign-in dialog when `AIWS_AUTH_CODE_HOST` names the host, see [Security](Security#sign-in-multi-user-mode) |
| `webhooks` | `verify(request)` checks the signature of a delivery over its raw body (`{ headers, body: Buffer }`); `parse(request, projects)` returns `{ id, changes }`, the same changes `changes.poll` reports; `error` names a configuration problem. Include it only while the host has a webhook secret (from its own environment or secret file) | `POST /api/code-hosts/<id>/webhook`, see [Webhooks](#webhooks) |
| `claims` | Record on the host which control center owns a repository: `read(project)` → controller id or null, `claim(project, controller)` → the owner after the attempt (atomic: when two claim at once exactly one wins), `takeOver(project, controller)`, `release(project, controller)` (deletes only its own claim) | Connect, sync, polling, webhooks and run start; see [Repository claims](#repository-claims) |
| `users` | `lookup(login)` → `{ id, login, name?, email?, url? }` or null: an account by its login (or id); `id` is the host's stable account id, which stays when the account is renamed | A system administrator links someone's account to their AIWS user, see [Security](Security#linked-code-host-accounts) |

#### Change detection

The core decides when connected projects synchronize (`src/control-server/service/code-host-changes.ts`), the same way
for every host. A host with `changes.scope` and `changes.poll` is polled once per scope every `autoSyncSeconds`:

- `poll` gets the scope, the connected projects of this service in it and the `cursor` the previous poll of the scope
  returned (`null` the first time; every project of a new scope then synchronizes once). It returns the changes since
  then, each naming the `repository` as the project's connection names it, and the next `cursor`. AIWS stores the
  cursor (keep secrets out of it), so a restarted service continues there; changes it found but has not synchronized
  yet are stored too.
- Only projects of this service whose connection names a changed repository run the full sync (`workItems.sync`);
  other repositories are ignored. Every project also runs a full sync once in 15 minutes, at its own moment of the
  period, for what a poll cannot see. At most 4 automatic syncs run at once.
- Throw an error with a numeric `retryAt` (ms; `CodeHostRateLimited` in built-in code) from any call when the host asks to wait: the scope's polls
  and automatic syncs pause until then. Return `budget: [{ resource, limit, remaining, resetAt }]` with the poll: Settings
  and `GET /api/code-hosts/polling` show it, and below 10 % left the scope polls four times less often and skips the
  periodic full syncs until `resetAt`.
- A host without `poll` is asked per project: `mark(project)` every interval, and a full sync when the mark or local
  tasks changed, or after 5 minutes; without `mark`, a full sync every interval.

#### Webhooks

A host that can call AIWS when something changes offers `webhooks`; the core owns the endpoint
(`src/control-server/service/code-host-webhooks.ts`), the plugin owns the secret and the format:

- `POST /api/code-hosts/<id>/webhook` needs no session, token or CSRF header (it is the only `public` route that changes
  something). It answers 404 unless the host's plugin is on, the host offers `webhooks` without `error`, automatic sync
  is on and the change detection mode (`changeDetection` setting) is `webhook` or `both`.
- AIWS reads at most 1 MiB of raw body and calls `verify(request)` first; a false answer or an exception gets `401
  Unauthorized.`, the same for every reason. Only then `parse(request, projects)` reads the delivery: `id` is the
  host's delivery id and `changes` (`CodeHostWebhookEvent` is `CodeHostChange`) name repositories as the given
  connected projects do.
- A delivery id seen before (the last 10,000 are kept) is acknowledged with `duplicate: true` and changes nothing.
  Otherwise the changes go to the same entry as polling (`CodeHostChangeFeed.received`): projects of other
  repositories are ignored, and the flagged ones synchronize on the next tick.
- In mode `webhook` a scope of such a host is polled every 5 minutes (or every interval, when longer) instead of every
  interval, to catch lost deliveries; `both` keeps polling at full speed. The 15-minute full sync runs in every mode.
- `GET /api/code-hosts/polling` lists each host's endpoint (`path`, `url` with `AIWS_CONTROL_PUBLIC_URL`), whether it
  is `active`, its `error` and the deliveries `accepted`, `duplicates` and `refused` since the service started.

#### Repository claims

Several control centers can watch the same organization; `claims` makes sure exactly one works on each repository
(`src/control-server/service/code-host-claims.ts` owns the rest). Claims are opt-in per control center (the
`controllerClaims` setting, `AIWS_CONTROLLER_CLAIMS`): while they are off the core calls none of these methods. The
core decides when to claim; the plugin only stores the claim on the host:

- `claim` must be atomic on the host (GitHub: creating a repository variable, which fails when it exists) and return
  whoever owns the repository afterwards, so two control centers claiming at once agree on one owner.
- `read` is called before every sync and work item download, so make it cheap (GitHub: a conditional GET with the
  ETag, free when unchanged).
- `release` deletes the claim only while it still names the given controller.
- Throw a `ControlError` that names the missing permission when the host refuses; it shows on the project.

A project whose repository another control center owns is left out of `changes.poll`, `CodeHostChangeFeed.received`,
syncs, comments and run start. Until the core has seen this control center hold the claim (a connection just saved, a
project connected before the host offered `claims`, a failed check), the project starts no run and posts no comment;
the core checks such projects in the background when a connection is saved, when claims are turned on, when the
plugins start and when a code host registers or its plugin is turned on. A host without `claims` is not protected.

`identity.gitCredentials(repository)` returns `{ username, password, expiresAt? }` for the host's HTTPS remotes. The core asks it before each network Git command and gives the answer to that command only, through an askpass helper (`src/control-server/git.ts`): never to Git's config, a remote URL, a command line or a log, and only for the remote's own URL. Where the user configured a Git credential helper for the URL (system or global configuration; a repository's own is ignored), Git keeps using it. See [Git credentials](GitHub-Integration#git-credentials). A host that mints short-lived tokens (the GitHub host as a [GitHub App](GitHub-Integration#github-app)) returns `expiresAt` and lists the tokens it holds in `identity.secrets()` (replaced ones until they expire), so the journal, task messages and posted comments redact them.

Projects store the provider-neutral `connection` (`{ host, repository, ...host fields }`), tasks `workItem` (`{ number, url, remoteId, boardItemId, baseline }`), milestones `remote`. Journal events of a host carry its id as their prefix, such as `github.sync`. Whether a new work item starts is decided once, in the core, for every host: a work item the sync lists in `opened` becomes Ready when its title or body contains the trigger word, or when the project's **Start new work items automatically** option (`autoStartWorkItems`, with the optional `autoStartLabel` filter) is on; a host only imports work items opened by people with write access and reports nothing from before the connection, so nobody else can start an agent. Who asked is mapped to an AIWS user in the core as well: a comment's `authorId` and a work item's `openedBy` entry name the host's stable account id, never the renamable login, and the core finds the person that account is linked to (`auth/permissions.ts` `codeHostTrigger`; a project with **Only linked users** refuses accounts nobody linked and people without the role). A host only reports ids; it never decides who an account is in AIWS. A host's sync work runs only while its plugin is on; turning the plugin off removes a host an installed plugin registered. The built-in GitHub host lives in `src/plugins/github`; its `migrate` moved the older `github` fields once, when the database was [upgraded to the relational storage](Configuration#upgrading-to-the-relational-storage). In the browser, `aiws.codeHosts.list()`, `get(id)`, `auth(id)` and `authorize(id)` read the registered hosts. The full contract is in `references/server-api.md` of the plugin development skill.

#### The code host's interface

The app draws the host-neutral frame from `state.codeHosts`: one subtab per enabled host that connects projects (named after the host) in the new project dialog and in **Project settings → Git**, the connection status card (repository, sync state, **Sync** and **Download all** buttons), the **Start new work items automatically** option under the form of the connected host when it syncs work items, and the sync interval and AI trigger under **Settings → Git**. Texts name the host (`{host} sync complete`, `Also delete the {host} {noun}`). What only the host knows comes from its plugin's browser module:

```js
export function activate(aiws) {
  aiws.codeHosts.register({
    id: 'fakehost', // the server code host id
    texts: { connection: { en: 'Repository and board.', tr: 'Depo ve pano.' }, wizard: '…', settings: '…', trigger: '…' },
    statusRows: project => [{ label: 'Board', value: project.connection?.board || '—' }],
    connectionForm: {
      render(container, ctx) {
        container.innerHTML = aiws.ui.html`<input id="${ctx.prefix}fake-repository" value="${ctx.project?.connection?.repository || ''}">`;
        const repository = () => container.querySelector(`#${ctx.prefix}fake-repository`).value.trim();
        return {
          validate: () => repository() && !repository().includes('/') ? 'Enter owner/repository.' : null,
          collect: () => repository() ? { repository: repository() } : null, // the app adds host and saves it as project.connection
          saved: async project => { /* connect flows that need the saved project, e.g. POST /api/projects/:id/connect */ },
          summary: () => [{ label: 'Fake Host', value: repository() || 'Local project' }],
        };
      },
    },
  });
}
```

`render(container, ctx)` gets `ctx.host` (the server's host info), `ctx.project` (null in the new project dialog), `ctx.mode` (`create` or `edit`), `ctx.prefix` (put it in front of element ids), `ctx.alive()`, `ctx.repositoryPath()`, `ctx.onRepositoryPathChange(fn)`, `ctx.projectName()` and `ctx.taskStatuses`. Before saving the app calls `validate()` (a message stops the save) and `collect()`: `undefined` keeps the saved connection, `null` disconnects (only a connection of this host), an object connects. `saved(project)` runs after the project is created or saved, and `summary()` fills the last step of the new project dialog. The built-in GitHub plugin's browser module (`src/assets/plugins/aiws-github/client.js`) is the full example.

### Development loop

1. Create the folder outside the AIWS sources.
2. Link it instead of copying: `aiws control plugins install <folder> --link`, or tick **Developer mode: link the folder without copying** before **Install from folder**. Files are served straight from your folder.
3. After changing browser code, click **Reload** on the card. After changing `server.js`, disable and enable the plugin.
4. Read errors under **Details** and **Show server logs**, and in the browser console (prefixed `[plugin <id>]`).
5. Package with `aiws control plugins pack <folder>`, which writes `<id>-<version>.zip`. Raise `version` for each release.

### Let an agent write it

**Install skill** on the **Plugin development skill** card copies the `aiws-plugin-development` skill into your Codex (`~/.agents/skills`) and Claude Code (`~/.claude/skills`) user skills. It is not installed by default. After that, asking an agent to "build this plugin for AIWS" is enough: the skill contains the plugin system, the whole API, the theme tokens, examples and verification steps.

```text
aiws control plugins skill [--force]
aiws agent-skills install --skill aiws-plugin-development [--provider codex|claude|all] [--scope user|project]
```

## Limits and security

| Limit | Value |
|---|---|
| Files per plugin | 1000 |
| File size | 10 MiB |
| Total size | 50 MiB |
| Plugin data per task, all plugins | 64 KiB |
| Plugin storage | 1 MiB JSON per plugin |
| Themes, style files | 20 each |
| Settings fields | 50 |

- **Plugin code runs with your permissions.** Browser code runs in the app page; `server.js` runs inside the control server's Node.js process with file system, network and process access. Install only plugins you trust. Plugins with server code are marked on their card.
- The page's content security policy allows only same-origin scripts, styles, images and connections. A plugin cannot call outside addresses from the browser; do that in a `server.js` route.
- Folders and ZIPs are validated on install: relative paths only, no `..`, no symbolic links, size and file limits.
- `password` settings are stored as plain text. Keep real secrets in environment variables or the operating system's store.

## Troubleshooting

| Symptom | Fix |
|---|---|
| "plugin.json was not found" / "is not valid JSON" | A valid `plugin.json` must be in the root folder. A ZIP may contain one top-level folder. |
| "plugin.json names X, but the file is missing" | Check the `main`, `server`, `styles`, `icon` and theme `css` paths. |
| "needs plugin API 2" | Update AIWS or set `apiVersion` to 1. |
| Menu or page does not appear | Is the plugin enabled? Check **Details** and the browser console. |
| Server route returns 404 | The plugin is off or `server.js` failed: `aiws control plugins show <id>`, then `logs`. |
| Change is not visible | Linked install: **Reload**. Copied install: install again. For `server.js`: disable and enable. |

## Related pages

- [Configuration](Configuration)
- [HTTP API](HTTP-API)
- [Security](Security)
- [Agents, Skills and Workflows](Agents-Skills-and-Workflows)
- [Development](Development)

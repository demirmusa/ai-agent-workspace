The control service exposes one JSON-over-HTTP API. The desktop app, the browser UI and the `aiws control` CLI are all clients of it, and third-party tools can use the same endpoints.

```text
Electron or browser / aiws control CLI
                 │  HTTP JSON + SSE (+ WebSocket for voice)
                 ▼
     ControlServer → ControlService → ControlStore
                         │               └─ control.db (SQLite) + settings.json
                         ├─ native process / Docker worker
                         └─ code host plugins (built-in GitHub: REST + Projects GraphQL)
```

The default address is `http://127.0.0.1:4317` for `aiws control serve`. The desktop app starts its own service on a free loopback port; `aiws control` discovers it automatically.

## Authentication and request rules

| Rule | Detail |
|---|---|
| Token | When `AIWS_CONTROL_TOKEN` is set, every `/api/*` request except `/api/health` needs `Authorization: Bearer <token>` |
| Non-loopback bind | Listening on anything other than `127.0.0.1`, `localhost` or `::1` requires a token or sign-in; the server refuses to start without one |
| Session (multi-user mode) | With [sign-in](Security#sign-in-multi-user-mode) configured, a browser sends its HttpOnly session cookie instead of a token; every request but GET and HEAD then needs the session's CSRF token in `X-AIWS-CSRF` (403 otherwise). The control token and [API tokens](#api-tokens) work as bearers; any other bearer is 401. A request with a bearer is judged by the bearer alone (no cookie, no CSRF token). Requests without either are 401 |
| API token | A bearer starting with `aiws_pat_` (personal) or `aiws_svc_` (service) acts as its owner or with its team role, narrowed by its scopes: 403 with "does not have the `<scope>` scope" otherwise, 401 once it is unknown, expired or revoked. See [API tokens](Security#api-tokens) |
| Query token | `?token=` is accepted only on `/api/events` and `/api/voice`. Do not log or share those URLs |
| Wrong tokens | A wrong control token or API token (as a bearer or `?token=`) counts against the client's address; after too many the address gets 429 with `Retry-After` (seconds) before its token is compared. The limits, which requests share a counter and which are never refused: [Guessing a token](Security#control-center) and `AIWS_CONTROL_TRUSTED_PROXIES` |
| Run token | A bearer value starting with `aiws_run_` is a run token: 403 outside its own run's requests, 401 once its process or run has ended. Docker workers hold one instead of the control token; see [Run tokens](Security#run-tokens) |
| Permissions | Every route declares who may call it; see [Permissions](Security#permissions). On a multi-user service a record of a project the person does not see is 404, an action their team role does not allow is 403. Without sign-in nothing changes |
| Host check | On loopback, the `Host` header must be a loopback name, the listen address, the host of `AIWS_CONTROL_PUBLIC_URL` or `AIWS_CONTROL_AGENT_URL`, or listed in `AIWS_CONTROL_ALLOWED_HOSTS` (403 otherwise). A request with the [separate UI's](Configuration#separate-ui) proxy secret is checked by the UI server instead |
| Origin check | `Origin`, when present, must match the host; `Sec-Fetch-Site` must be `same-origin` or `none` |
| Body | Writes need `Content-Type: application/json` (415 otherwise); the body limit is 2 MiB (413 beyond it) |
| Errors | `{ "error": "..." }` with the matching status code; JSON responses carry `Cache-Control: no-store` |

The token grants local file and command execution on the service host and acts as a system administrator; signed-in people act with their team roles, and workers outside the service's account get per-run tokens. See [Security](Security).

```bash
curl http://127.0.0.1:4317/api/health

curl -H "Authorization: Bearer $AIWS_CONTROL_TOKEN" http://127.0.0.1:4317/api/projects

curl -X POST http://127.0.0.1:4317/api/tasks \
  -H "Authorization: Bearer $AIWS_CONTROL_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"projectId":"project_ID","title":"Fix the login redirect","description":"Add a regression test.","status":"ready"}'

curl -X POST http://127.0.0.1:4317/api/questions/question_ID/answer \
  -H "Content-Type: application/json" -d '{"answer":"Keep v1 clients working."}'
```

## Sign-in

| Path | Method | Purpose |
|---|---|---|
| `/api/auth/config` | GET | Public. `{ mode: 'local' \| 'token' \| 'sign-in', methods: [{ id, name, available }], bootstrap, breakGlass }` |
| `/api/auth/session` | GET | Public. The same, plus `user` (`{ id, name, email, login, admin, method, teams, accounts }` or `null`; `accounts` are the person's [linked code host accounts](Security#linked-code-host-accounts), `[{ method, login, linkedBy? }]`, `linkedBy` for one an administrator linked, which does not sign in), `csrfToken` and `expiresAt` of the request's session. With an API token as bearer: `user` is the token's owner (`method: 'api-token'`; `null` for a service token) and `token` is `{ id, kind, name, scopes, teamId?, role?, expiresAt? }`, without a CSRF token |
| `/api/auth/token` | POST | Public. `{ token, method? }`: the first-run bootstrap token answers `{ redirect }` (the provider's sign-in address for `method`) and sets the login cookie; the break-glass token sets a session cookie and answers `{ signedIn: true }`. 401 for a wrong token, 429 with `Retry-After` while the client's address is refused after too many wrong tokens ([Guessing a token](Security#control-center)) |
| `/api/auth/logout` | POST | Ends the session and clears its cookie (needs `X-AIWS-CSRF`) |
| `/auth/login/:method` | GET | Browser navigation, outside `/api`: starts a sign-in with `oidc` or a code host id and redirects to the provider |
| `/auth/callback/:method` | GET | The provider's redirect back (`code`, `state`); redirects to `/`, or to `/?sign-in-error=<expired\|denied\|invalid\|not-allowed\|unavailable>` (`not-allowed` also for a code host account an administrator linked to someone, which never signs in). Ending a link started with `/api/auth/link/:method`: `/?account-linked=<method>`, or `/?account-link-error=<expired\|denied\|invalid\|in-use\|unavailable>` (`in-use`: the account is linked to someone else) |
| `/api/auth/link/:method` | POST | A signed-in person (not an API token or the break-glass session) starts linking their own code host account: answers `{ redirect }` (the host's sign-in address) and sets the login cookie. The callback adds the account to the session's person without opening a new session. 400 for `oidc` |

## Users and teams

Only on a multi-user service (otherwise 404). People are named by id, email or login, teams by id or name. Who may call what: [Users, teams and roles](Security#users-teams-and-roles); the control token counts as a system administrator.

| Path | Method | Purpose |
|---|---|---|
| `/api/users` | GET | System administrators and team admins: `[{ id, name, email, login, admin, identities: [{ method, login, groups }], teams: [membership], createdAt, lastSignInAt }]`. A membership is `{ teamId, role, sources: [{ kind: 'manual' \| 'everyone' \| 'group', role, method?, group? }] }`. A team admin gets `email` only of people in the teams they manage, no `groups`, and only those teams' memberships |
| `/api/users/:user` | PATCH | `{ admin }`: make a person a system administrator or take it away (409 for the last one) |
| `/api/users/:user` | DELETE | Remove a person, their sessions and memberships added by hand (not yourself, not the last administrator) |
| `/api/users/:user/accounts/:host` | PUT | System administrators: `{ account }` (login or id) links the person's account on a code host with the `users` capability; the host looks it up and AIWS keeps its stable id. Such an account only names the person on code host triggers; it does not sign in. 404 for an unknown account, 409 when it is linked to someone else or the person already has one there. Answers the person |
| `/api/users/:user/accounts/:host` | DELETE | The person themselves or a system administrator unlinks the account (409 for the way the person signs in, which cannot be unlinked) |
| `/api/teams` | GET | The teams the caller administers: `[{ id, name, description, everyone, groups: [{ method, group, role }], members: [{ userId, role, sources }], maxConcurrent?, projectIds, isDefault }]` |
| `/api/teams` | POST | System administrators: `{ name, description?, everyone?, groups?, members?, maxConcurrent? }` creates a team |
| `/api/teams/:team` | GET, PATCH, DELETE | One team. PATCH changes `name`, `description`, `everyone` (a role or `null`; `admin` only by a system administrator), `groups`, `members` (`[{ userId, role }]`, the list of members added by hand) and `maxConcurrent` (the team's [agent limit](Configuration#concurrency-limits), `null` removes it; only a system administrator changes it); team admins may PATCH their team. DELETE (system administrators) refuses the default team and teams that own projects |
| `/api/teams/:team/members/:user` | PUT, DELETE | `{ role }` adds a person by hand or changes their role; DELETE removes that membership (group memberships stay) |
| `/api/teams/:team/projects/:project` | PUT | System administrators: the team becomes the project's owner (`project.teamId`; the default team clears it) |
| `/api/teams/:team/credentials` | GET, PATCH | Team admins: the team's [provider credentials](Security#team-provider-credentials), write-only: `{ teamId, teamName, installationCredentials, providers: [{ id, name, source: 'team' \| 'installation' \| 'none', variables: [{ name, set, hint?, updatedBy?, updatedAt? }] }] }`. Never a value. PATCH (system administrators) `{ installationCredentials: boolean }` allows or stops the use of the installation's keys |
| `/api/teams/:team/credentials/:variable` | PUT, DELETE | Team admins: `{ value }` sets or replaces one provider variable (one line, up to 4096 characters); DELETE removes it. Both return the view above |
| `/api/teams/:team/usage` | GET | Team admins: `?days=30` (1 to 366): `{ teamId, teamName, days, since, providers: [{ provider, source, runs, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens, costUsd }], total }`, the team's runs by provider and credential source |

`/api/auth/session` also returns the signed-in person's `teams` (`[{ id, name, role }]`).

## API tokens

Only on a multi-user service (otherwise 404). Who may see, create and revoke which token: [API tokens](Security#api-tokens).

| Path | Method | Purpose |
|---|---|---|
| `/api/tokens` | GET | The tokens the caller manages: their own personal tokens; for a team admin also the service tokens of their teams; for a system administrator every token. `[{ id, kind: 'personal' \| 'service', name, hint, scopes, userId?, userName?, teamId?, teamName?, role?, createdBy, createdAt, expiresAt?, lastUsedAt?, expired }]`; `hint` is the prefix and last four characters. Never a token or its digest |
| `/api/tokens` | POST | `{ name, scopes?, expiresInDays?, kind?: 'personal' \| 'service', team?, role? }` (201): `{ token, view }`. `token` is in this reply only. `scopes` from `read`, `write`, `terminal`, `admin` (`read` is always added); `expiresInDays` 1 to 3650, absent for no expiry. A personal token needs a signed-in person (a browser session); a service token (`team` by id or name, `role` `viewer`, `member` or `admin`, never the `admin` scope) needs an admin of that team, a system administrator or the control token. 403 when an API token sends the request |
| `/api/tokens/:token` | DELETE | Revokes a token the caller manages, or the calling token itself (needs the `write` scope); 404 for any other |

```bash
curl -H "Authorization: Bearer $AIWS_CONTROL_TOKEN" https://aiws.example.com/api/auth/session   # who the token is
```

## Audit log

System administrators only (single-user mode: the local user and the control token); see [Security](Security#audit-log). There is no route that changes or deletes a record.

| Path | Method | Purpose |
|---|---|---|
| `/api/audit` | GET | The newest records first: `{ items: [{ id, seq, at, category, type, source, actor: { kind, name, userId?, tokenId?, runId? }, message, projectId?, teamId?, taskId?, data? }], nextCursor? }`. Filters: `category` and `source` (comma-separated lists), `type` (a type or its prefix: `task` matches `task.started`), `actor` (a user, token or run id), `projectId`, `teamId`, `since` and `until` (ISO dates or times; `until` is exclusive, a date alone includes that day), `q` (text in the message or details), `limit` (1 to 500, default 100) and `cursor` (the previous page's `nextCursor`). Categories: `auth`, `token`, `role`, `project`, `settings`, `credential`, `task`, `answer`, `merge`, `plugin`, `catalog`, `system`. Sources: `ui`, `cli`, `api`, `agent`, `code-host`, `schedule`, `service` |
| `/api/audit/export` | GET | Every matching record (at most 100,000), newest first, as a download: `format=json` (default) or `format=csv` (columns `at,category,type,source,actor,userId,tokenId,runId,projectId,teamId,taskId,message,data`; a cell a spreadsheet would run as a formula starts with `'`). Same filters as `/api/audit` |

## Live updates (SSE)

`GET /api/events` is a Server-Sent Events stream. On connect it sends the full state, then patches. On a multi-user service each person receives only the projects of their teams and what belongs to them (see [Permissions](Security#permissions)); their state carries `access: { roles: { <projectId>: role }, actions: { <action>: lowest role } }`. The service closes a stream whose session ended or whose access changed; the browser reconnects and receives the state it now may see.

| `type` | Content |
|---|---|
| `state` | First message: full [live state](#live-state). A collection patch's `outside` lists the ids in `upsert` that are not live; a client may ignore those it does not hold. Later messages: a `patch` with changed values and per-collection `upsert` (changed records the listener may see) and `remove` (ids that are gone or no longer visible; ignore ids you do not hold), and the new journal entries as `delta: { events, messages }`. `upsert` also carries changed tasks, runs and questions that are not live (a task that was just done, a new backlog task), so a client that loaded them keeps them current. Full snapshots contain only live records. The accompanying `records: { [collection]: { remove?, created?, upsert? } }` lists removed and created ids and supplies changed non-live records for clients that hold them. A collection patch's `created` lists the ids in `upsert` that were created since the previous message, which tells a new record from one the client simply had not loaded. Keep records in arrival order and append new ones; only `projects`, `agents`, `skills`, `workflows` and `schedules` carry an `order` when a record of theirs moved. The state's `projectStats` maps each project id to `{ open, statuses, archived, latestUpdatedAt, runningAgents }`: `open` as the sidebar counts (not archived, done, cancelled or a session continuation), `statuses` the board's tasks by status (not archived, not a session continuation), `archived` the archived tasks, `milestones` each milestone's `{ open, closed }` tasks (done and cancelled are closed; archived ones count, session continuations do not), `labels` the tasks that are not archived of each label (lower case). Every task carries `runUsage` (`{ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens, costUsd, costComplete, runs }`) once a run of it reported usage: its runs' usage summed, since the state holds only some of its runs |
| `update` | Batched run output with its journal entries: `{ events, messages, runs, tasks }`; `tasks` holds the new `journal` summary of each task an entry belongs to |
| `terminal` | `{ runId, offset, data }` PTY output |
| `shells` | `{ projectId, running }` signals a change to that project's terminal list. `running` is true when any terminal runs, false when all have exited and null when none remain. |
| `draft`, `organize` | Progress of AI drafting and the backlog organizer |
| `plugins` | `{ id }`: a plugin was installed, updated or removed |

A keepalive comment is sent every 15 seconds. A client that falls more than 4 MB behind is dropped and receives the full state again when it reconnects.

The journal (events and task messages) is kept in the database, not in the state. A full state carries the newest 200 entries of each (`events`, `messages`, oldest first) and, on each task, `journal: { messages, events }`: the task's message count and its newest three events. Every message that carries journal entries has an SSE `id`, the journal cursor `<epoch>.<events>.<messages>` (`epoch` names the service process). A client that reconnects with the last `id` it received as `Last-Event-ID` gets a full state without `events` and `messages`, and as its `delta` the entries it missed; when more than 2000 of a kind followed, or the cursor is not one this service process gave (after a restart), it gets the newest entries as a new client does. An entry can arrive twice around a reconnect, so clients merge entries by `id`. Older entries are read page by page through the [journal endpoints](#journal).

## Live state

`projectTerminalStatus` maps each project with terminals to a boolean indicating whether any terminal runs. Only callers with terminal access to a project receive its entry or its `shells` events. The key disappears when the last terminal closes. Read `GET /api/projects/:id/terminals` for the actual list.

`GET /api/state` and the stream's full state hold the live work: tasks that are not archived and are `ready`, `running`, `waiting`, `paused`, `review` or `completing`, backlog tasks waiting for their scheduled start (`scheduledAt`), and the latest task of each schedule; runs that have not ended or still have a process, and the latest run (and latest agent run) of each live task; pending questions; and the tasks and runs those runs and questions belong to. Catalogs, settings, projects and `projectStats` are complete. Every other task, run and question is read a page at a time from the database:

| Path | Method | Purpose |
|---|---|---|
| `/api/tasks` | GET | Tasks newest first by `createdAt`, or by `updatedAt` with `order=updated` (see below). Filters: `projectId`, `status` and `id` (comma-separated lists, or the parameter repeated), `archived` (`false`, the default: not archived; `true`; `all`), `q` (the search the board uses: title, description, task key, work item number and labels, Turkish case folded), `milestoneId` (`none` for tasks without one), `sessionContinuation` (`false` leaves out tasks opened from a provider session, `true` keeps only those), `updatedSince` |
| `/api/runs` | GET | Runs newest first by `startedAt`. Filter by `projectId`, `taskId`, `status`, `id` (lists), `startedSince`, `startedThrough`, `finishedSince` (inclusive times). `latest=1` requires 1–200 task ids and selects each task’s newest run and newest agent run before applying the remaining filters. `recentTasks=N` (1–200) requires `finishedSince` and selects the last finished run of each of the N most recently finished tasks matching the filters. This list is ordered by `finishedAt` and paged within that cap. |
| `/api/questions` | GET | Questions newest first by `createdAt`. Filters: `taskId`, `runId`, `status`, `id` (lists) |
| `/api/projects/:id/session-tasks` | GET | `{ items: [{ provider, sessionId, taskId }] }`: the provider sessions the project's tasks and their runs hold, so a client can link history sessions to tasks it has not loaded |

A page is `{ items, nextCursor, total }`: at most `limit` items (1 to 200, default 50), `total` the number of records that match, and `nextCursor` (or `null` on the last page) to pass as `cursor` for the next page. Paging continues after the last record of the previous page in an order that never changes (a task's or question's creation, a run's start), so a loop that follows `nextCursor` reads every record that existed when it started exactly once, however records change meanwhile. `order=updated` pages tasks by their last update instead, as a board shows done tasks: a task updated while a loop pages moves ahead of its cursor and that loop does not read it, so use it only when the changes arrive another way (the event stream). A cursor works only in the order of the page that returned it. A caller who may not see every project gets only the records of the projects it sees. A page is read after the pending save, so it holds every change the service made.

`GET /api/state?all=1` holds every task, run and question as well, for clients written before the live state; `aiws control state --all` prints it. Prefer the pages: the full history grows with every task.

## System

| Path | Method | Purpose |
|---|---|---|
| `/api/health` | GET | Unauthenticated health check |
| `/api/state` | GET | The [live state](#live-state) with the newest 200 events and messages (see [Live updates](#live-updates-sse)); `?journal=0` leaves them out, `?all=1` adds every task, run and question. With sign-in, `projectTeams` holds each visible project's team: `{ [projectId]: { id, name, maxConcurrent? } }` |
| `/api/dashboard` | GET | Aggregates for visible projects, narrowed by comma-separated or repeated `projectId`. An empty `projectId=` selects none. Choose `days=7`, `14` (default) or `30` and an IANA `timeZone` (default UTC). Returns daily outcomes and token/cost usage, previous-period and rolling 24-hour totals, Monday-first hourly heatmap, median runtime in seconds, provider and weekly agent summaries, and per-project counts. Usage is null when no runs reported tokens. `costComplete` distinguishes partial costs. `nextExpiry` is the first rolling daily or weekly expiry in epoch milliseconds, or null when none is due. |
| `/api/system/metrics` | GET | Rolling one-minute service metrics: event-loop delay, broadcasts, saves, terminal output, live-session scans, their native discovery and helper starts, and running PTYs. See [Development](Development#service-metrics) |
| `/api/system/vacuum` | POST | Return the database's free space to the file system now (`aiws control maintenance vacuum`); answers the mode (`incremental` or, the first time on an older database, `full`), the duration and the file and free bytes before and after. 409 when the disk lacks space for a full `VACUUM`. See [Configuration](Configuration#database-size) |
| `/api/system/workers` | GET | The [workers](#workers) of the active execution mode, leftover Jobs included (system administrators; `aiws control workers`). 409 when the mode has no workers to show (`capabilities.workloads` of `executionBackends` in the state) |
| `/api/events` | GET | SSE stream |
| `/api/settings` | GET, PATCH | Global settings; `addedProviders` lists the [added providers](AI-Providers#adding-providers): built-in ids in registry order (at least one, always the default provider), then the ids of added custom providers. A new installation has only the default provider; a custom provider created in the same request is added, and one that is deleted leaves the list. Task, agent and handoff providers that are not added are refused with 400 or 409, and the voice relay refuses a provider that is not added with 409; `reviewSlot` (`keep` or `release`) decides whether a task waiting in review holds an execution slot; `dockerImage`, `worker` (`{ cpuRequest, cpuLimit, memoryRequest, memoryLimit, pidsLimit, timeoutMinutes }`, a PATCH changes the fields it gives) and `workerImages` (the images team admins may choose) are the [worker defaults](Configuration#worker-image-and-resources); `auditRetentionDays` (0 to 3650, default 365, `0` keeps every record) how long the [audit log](#audit-log) keeps a record; `changeDetection` (`polling`, `webhook` or `both`) how automatic sync learns about changes on hosts with [webhooks](GitHub-Integration#webhooks); `controllerClaims` (boolean, absent means off) turns [repository claims](GitHub-Integration#several-control-centers) on, and turning it on checks the connected projects' claims in the background |
| `/api/providers`, `/api/providers/detect` | GET | Registered providers and installed CLIs |
| `/api/providers/:id/models/refresh` | POST | Refresh and store the provider's model list |
| `/api/providers/:id/accounts` | GET | Provider accounts (Claude Code: claude-swap) |
| `/api/providers/:id/accounts/install`, `/api/providers/:id/accounts/uninstall` | POST | Install or uninstall the account manager |
| `/api/providers/:id/accounts/:account/switch` | POST | Make the account the default login (`cswap switch`) |
| `/api/token-usage` | GET | Quota usage of the added providers only; `?refresh=1` forces a scan, `?provider=<id>` scans one provider (an empty list when it is not added) |
| `/api/attachments`, `/api/attachments/:id` | POST / GET | Upload (base64 JSON) and download files |
| `/api/directories` | GET | Folder browser under the allowed roots |
| `/api/repository/detect`, `/api/repository/branches` | POST | Code host repository and board discovery from the Git remote (`{ path, host? }`); local branches |
| `/api/code-hosts` | GET | Code hosts registered by plugins, their capabilities and whether their plugin is on; `listsRepositories` when the host can list repositories to clone, `readsFiles` when it can read a repository file before cloning (opt-in discovery) |
| `/api/code-hosts/:host/auth`, `/api/code-hosts/:host/authorize` | GET / POST | A code host's account state; start its sign-in (GitHub: `gh` device login) |
| `/api/code-hosts/polling` | GET | How automatic sync watches the code hosts (system administrators): `{ autoSyncSeconds, changeDetection, reconcileMinutes, scopes: [{ host, scope, projects, lastPollAt?, nextPollAt?, waitingUntil?, error?, budget?: [{ resource, limit, remaining, resetAt }] }], probed, pending, webhooks: [{ host, path, url?, active, error?, accepted, duplicates, refused, lastDeliveryAt?, lastRefusedAt? }], controller }` (`controller`: this control center's id in repository claims). See [polling](GitHub-Integration#change-detection-polling) and [webhooks](GitHub-Integration#webhooks) |
| `/api/code-hosts/:host/webhook` | POST | Public. A code host's webhook delivery; needs no token, session or CSRF header: the host's signature over the raw body is checked before anything else (GitHub: `X-Hub-Signature-256`). `202 { ok, duplicate, projects }`; `401` unsigned or wrongly signed; `400` not a delivery; `404` while webhooks are off (`changeDetection` `polling`, automatic sync off, or no webhook secret); `413` over 1 MiB. See [Webhooks](GitHub-Integration#webhooks) |
| `/api/code-hosts/:host/repositories` | GET | Repositories the host's identity can reach (GitHub with an app: the repositories of its installations), `[{ repository, url, private?, topics?, pushedAt?, archived? }]`, for **Clone from URL** and bulk onboarding (409 when the host cannot list them) |
| `/api/workspace` | GET | The general workspace (`project_general`) |
| `/api/agent-templates` | GET | Bundled community agent templates |
| `/api/live-sessions[/:sessionId]` | GET | Provider sessions opened outside the app, read-only. `?scope=managed` returns only the provider session names of the app's own runs (`managedTitles`), without scanning the machine |
| `/api/questions` | GET | A page of questions (see [Live state](#live-state)) |
| `/api/questions/:id`, `/api/questions/:id/answer` | GET / POST | GET returns the question. Add `?poll=1` for `{ status, answer }` plus `runStatus` while pending. POST answers with `{ "answer": "..." }` |

## Library

`agents`, `skills`, `workflows` and `schedules` share the same shape: `GET` (list), `POST` (create), `GET`/`PATCH`/`DELETE` on `/:id`.

| Path | Method | Purpose |
|---|---|---|
| `/api/agents[/:id]` | CRUD | Agent profiles |
| `/api/skills[/:id]`, `/api/skills/import` | CRUD, POST | Skill packages; import a folder on the backend |
| `/api/workflows[/:id]` | CRUD | Ordered named-agent workflows |
| `/api/schedules[/:id]` | CRUD | Schedules; list takes `?projectId=` |
| `/api/schedules/preview` | POST | Next run times without saving (`?count=`) |
| `/api/schedules/:id/run` | POST | Create the schedule's task now |
| `/api/skill-discovery` | GET | Scan skills on disk |

## Projects

| Path | Method | Purpose |
|---|---|---|
| `/api/projects`, `/api/projects/:id` | GET, POST / GET, PATCH, DELETE | Projects; `reviewSlot` (`keep`, `release`, `null` to follow the global setting) overrides the global one; `autoStartWorkItems` (boolean) and `autoStartLabel` (label name, `null` for none) start new code host work items without the trigger word; `linkedUsersOnly` (boolean) lets only [linked](Security#linked-code-host-accounts) people with the member role or higher start work, send requests and answer from the code host; `worker` overrides the [worker image and resources](Configuration#worker-image-and-resources) (`image` and the fields of the global `worker`; a PATCH changes the fields it gives, `null` or `""` clears one, `worker: null` clears all; an image outside the allow-list needs a system administrator). A POST with `clone: { url, folder? }` instead of `repositoryPath` clones the URL into the projects root first and answers when the project exists ([Clone from a URL](Core-Concepts#clone-from-a-url)) |
| `/api/projects?workspace=` | GET | Only the projects of one [workspace](Core-Concepts#workspaces) (id or name). A POST of a project takes `workspaceId` (id or name; absent puts it in the default workspace); each project carries `workspaceId`, absent for the default workspace |
| `/api/workspaces` | GET, POST | The workspaces, the default one first, each `{ id, name, default?, createdAt, updatedAt, projectIds }` (`projectIds` lists only the projects the caller sees); create one with `{ name }` (1-60 characters, unique without regard to case). `/api/state` carries `workspaces` without `projectIds` |
| `/api/workspaces/:workspace` | PATCH, DELETE | Rename (`{ name }`; the default workspace too); delete, which moves its projects to the default workspace and answers `{ movedProjectIds }` (`409` for the default workspace). `:workspace` is an id or a name |
| `/api/workspaces/:workspace/projects` | POST | Move projects: `{ projectIds: [...] }`; answers the projects. The general workspace is in every workspace and cannot be moved (`409`). Changing workspaces needs a system administrator; reading them needs sign-in |
| `/api/onboarding` | POST | Bulk onboarding (system administrators): `{ host, repositories: ["owner/name" \| "https://…" \| { url, repository? }], defaults?, connect?: true \| {host options}, team?, concurrency?: 1-8 }`. Answers 202 with the job, `{ id, name, host, source, status: running\|done\|cancelled, counts, items: [{ repository, url, status: queued\|running\|created\|skipped\|failed\|cancelled, projectId?, projectName?, connected?, message?, warnings? }] }`. `defaults` takes `description`, `worker`, `maxConcurrent`, `autoStartWorkItems`, `autoStartLabel`, `labels`, `taskMergeMode`, `autoMerge`, checked before any clone; `team` (id or name) needs sign-in. See [Add many repositories at once](Core-Concepts#add-many-repositories-at-once) |
| `/api/onboarding` | GET | The last jobs (newest first) and opt-in discovery: `{ jobs, discovery: { settings, scanning, nextScanAt?, lastScan?: { at, listed, checked, matched, jobId?, error? } } }` |
| `/api/onboarding/:job`, `/api/onboarding/:job/cancel` | GET / POST | One job; stop it (queued repositories become `cancelled`, the ones being cloned finish) |
| `/api/onboarding/scan` | POST | Run opt-in discovery now: `{ scan, job }` (`job` is null when no new repository opted in; 409 while discovery is off) |
| `/api/projects/:id/connect`, `/sync` | POST | Connect to a code host (`host` optional, the rest is the host's options, such as a GitHub Projects board; `takeOver: true` takes the repository from another control center and needs a system administrator); sync |
| `/api/projects/:id/claim` | POST | Read the [repository claim](GitHub-Integration#several-control-centers) again and claim a free repository (`run`); `{ takeOver: true }` takes it over (system administrators). Answers `{ owner, own, checkedAt, error? }`, `409` when another control center owns it or repository claims are off (`controllerClaims`; `connect` with `takeOver` too). `/api/state` carries `controllerId` and `projectClaims` (by project id; empty while claims are off) |
| `/api/projects/:id/work-items/download` | POST | Download repository work items (GitHub issues) that have no task yet |
| `/api/projects/:id/labels`, `/labels/import`, `/labels/export` | PUT / POST | Project labels and code host label sync |
| `/api/projects/:id/milestones[/:milestoneId]`, `/milestones/current`, `/milestones/assign` | POST, PATCH, DELETE / PUT / POST | Milestones |
| `/api/projects/:id/draft`, `/plan`, `/organize` | POST | AI draft (creates nothing), planner, backlog organizer |
| `/api/projects/:id/git` | GET | Git panel: current branch, upstream state, branches, worktrees |
| `/api/projects/:id/git/fetch`, `/pull`, `/push`, `/commit`, `/merge` | POST | Git actions |
| `/api/projects/:id/files`, `/files/search`, `/files/content`, `/files/open` | GET / GET, PUT / POST | File tree, search, editor read/save, open in the OS |
| `/api/projects/:id/files/media` | GET | The bytes of a video or sound, with `Range` support, at the signed `url` that `/files/content` answers with for such a file. The address needs no credential, opens that file only and expires after about 12 hours |
| `/api/projects/:id/terminals[/:terminalId]` | GET, POST, PATCH, DELETE | Project terminals, plus `/input`, `/resize`, `/restart`, `/account` (continue an agent terminal's session as `{ account }`) |
| `/api/projects/:id/sessions[/:sessionId]` | GET | Provider session history of the project folder. The list accepts `links=1` to include a matching `linkedTask` summary (`id`, `title`, optional `sessionContinuation`) on each item of this page. Each item carries the provider's current title (a native `/rename` first, then the provider's own generated title, then the first message) and `subagentCount` when the session spawned subagents |
| `/api/projects/:id/sessions/:sessionId/agents` | GET | The session's subagent tree (`agentTree.agents` with `parentId`) |
| `/api/projects/:id/sessions/:sessionId/resume`, `/import` | POST | Continue the original session; convert it to a task |
| `/api/projects/:id/sessions/:sessionId/compact` | POST | Compact the session with `summaryModel` (and optional `summaryProvider`) and continue in a new task with `provider`, `model`, `message`, `terminalMode` |

## Tasks

| Path | Method | Purpose |
|---|---|---|
| `/api/tasks` | GET, POST | A page of tasks (see [Live state](#live-state)) and create |
| `/api/tasks/:id` | GET, PATCH, DELETE | Task |
| `/api/tasks/search` | GET | Blocked-by search (`projectId`, `q`) |
| `/api/tasks/archive` | POST | `{ "taskIds": [...], "archived": true }` |
| `/api/tasks/reorder` | POST | Ready column order: `{ "projectId": "...", "taskIds": [...] }` |
| `/api/tasks/:id/run`, `/restart`, `/fork` | POST | Start a run, restart, fork |
| `/api/tasks/:id/messages` | GET, POST | Task conversation (GET: see [Journal](#journal)); POST `continueSession: true` continues the verified session |
| `/api/tasks/:id/events` | GET | The task's events (see [Journal](#journal)) |
| `/api/tasks/:id/handoff`, `/transfer-session` | POST | Hand the work to another agent; move the history to another provider |
| `/api/tasks/:id/changes`, `/history` | GET | File changes; provider session history |

## Journal

The event journal and the task messages are read from the database, oldest first, through the `(task, seq)`, `(run, seq)` and `(project, type, seq)` indexes.

| Path | Method | Purpose |
|---|---|---|
| `/api/tasks/:id/events`, `/api/tasks/:id/messages` | GET | A task's events or messages |
| `/api/runs/:id/events` | GET | A run's events |
| `/api/projects/:id/events` | GET | A project's own events (those whose data names the project, such as code host syncs); `type` keeps only the given types (a comma-separated list, such as `github.sync,github.error`) |

Task journal pages accept `beforeId` in place of `cursor` when live updates have shifted the oldest entry held by the client. The id must belong to that task and journal. Task events can be filtered by `type` (comma-separated). Task messages accept `runId` and `authorType` (`agent`, `user`, `system`). `completionId` selects the system message that matches the completion event’s task, run and exact text.

Without `limit`, `cursor` or `beforeId` the answer is the list itself, at most the newest 20,000 events or 10,000 messages. With a paging parameter, the server returns one page in the form `{ items, nextCursor? }`, the newest `limit` entries (1 to 1000, default 200) older than `cursor`, oldest first. `nextCursor` is there while older entries remain; pass it as `cursor` to read the page before. The CLI's `aiws control tasks events|messages <id>` and `aiws control runs events <id>` take `--limit` and `--cursor` the same way.

## Runs

| Path | Method | Purpose |
|---|---|---|
| `/api/runs` | GET | A page of runs (see [Live state](#live-state)) |
| `/api/runs/:id`, `/events`, `/prompt`, `/context` | GET | Run record, events (see [Journal](#journal)), the prompt given to the agent, context window usage. A run a code host request or new work item started has `triggeredBy` (`{ host, hostName, account, userId?, name? }`: the account that asked and the AIWS user it is linked to) |
| `/api/runs/:id/agents[/:agentId/transcript]` | GET | Subagent tree and transcripts. With `tail=1`, a transcript starts at the newest page, in chronological order. Use the same option and pass `nextCursor` as `cursor` for the preceding page. The cursor is exclusive and opaque. A null cursor marks the oldest page. `limit` defaults to 100 with a maximum of 200. Without `tail=1`, the existing forward read is unchanged. |
| `/api/runs/:id/worker` | GET | The run's newest [worker](#workers): `{ runId, backend, namespace, generatedAt, worker, warnings }`, `worker` null when it has none (not created yet, or ended and removed). Needs the view right in the run's project. 409 when the run's execution mode has no workers (`aiws control runs worker <id>`) |
| `/api/runs/:id/terminal`, `/input`, `/resize` | GET / POST | Real PTY screen, raw input `{ "data": "..." }`, size. A console sends its answers to the program's terminal questions as `{ "data", "reply": <offset> }`, where `reply` is the output offset after the output it answered; only the first answer for that output reaches the PTY. Project terminal `/input` takes the same body |
| `/api/runs/:id/pause`, `/resume`, `/stop`, `/interrupt` | POST | Process control |
| `/api/runs/:id/command` | POST | Follow-up instruction `{ "message": "..." }` |
| `/api/runs/:id/questions` | POST | Agent question `{ "text": "..." }` |
| `/api/runs/:id/complete`, `/reply`, `/session` | POST | Explicit completion, final answer, provider session ID |
| `/api/runs/:id/workspace/input`, `/source` | GET | [Workspace transfer](#workspace-transfer): the run input as a ZIP; the task branch as a Git bundle |
| `/api/runs/:id/workspace/result?base=<commit>` | POST | [Workspace transfer](#workspace-transfer): the worker's new commits as a Git bundle |

### Workspace transfer

A worker that shares no disk with the service (a remote execution backend, such as Kubernetes) gets its workspace from these endpoints and returns its result through them. It authenticates with its [run token](Security#run-tokens) and never receives code host credentials; the service commits, pushes and opens the pull request itself. `aiws control transfer download` and `upload` of the native binary ([CLI Reference](CLI-Reference#commands-agents-call)) wrap them; the input archive's format is pinned by the shared vectors in `src/shared/contract/vectors/zip-archives.json`, which the service's writer and the binary's reader both run.

| Endpoint | What it does |
|---|---|
| `GET .../workspace/input` | `application/zip` with `input/` (`prompt.md`, `agents.json`, `images/`) and `skills/`. At most 5000 files, 32 MiB a file and 128 MiB in all |
| `GET .../workspace/source` | `application/x-git-bundle` of the task branch with its full history, streamed from a file. `X-AIWS-Branch` names the branch and `X-AIWS-Commit` the commit it is at: the base of the result. The bundle holds only commits, no Git configuration, remote URL or credential. 409 when the run's workspace on the server has uncommitted changes |
| `POST .../workspace/result?base=<commit>` | A Git bundle (`application/x-git-bundle` or `application/octet-stream`) holding only `refs/heads/<task branch>`, made with `git bundle create result.bundle <base>..refs/heads/<task branch>`. The service fast-forwards the task branch to it and answers `{ runId, branch, base, head, commits }` |

The result is checked before anything changes: it holds no other ref and no other branch (422), it is a valid bundle of this repository (422), `base` is where the task branch is now (409: download the source again), its commits build on `base` (422; a rewritten branch is refused), and it changes no [protected path](Security#workspace-transfer) (403). The commits are fetched with object checks on and Git hooks off, then the branch moves by fast-forward only. One upload of a run is received at a time (409).

Both bundles are limited to `AIWS_CONTROL_TRANSFER_MAX_MB` (413, default 2048) and must finish within `AIWS_CONTROL_TRANSFER_TIMEOUT_SECONDS` (408, default 900); see [Configuration](Configuration#environment-variables). Uploads go to a file under the run's data folder, never into memory, and the file is removed afterwards. A client that sends `Expect: 100-continue` (the native binary does) gets leave to send only once the upload is accepted, so a refused one (an unknown token, a declared length over the limit, a second upload of the run) is answered before its body goes out.

The endpoints work while the run is active. After the run completed or failed, only the result upload still works, and only until the worker's process ends: this lets the worker's finish step upload what came after its completion.

### Workers

An execution mode whose `capabilities.workloads` is true (Kubernetes) can list its workers: the Job of each provider turn and its pod. `GET /api/system/workers` lists every worker in the runs namespace for system administrators; `GET /api/runs/:id/worker` shows one run's newest worker to whoever may view the run. The types are `WorkersReport`, `RunWorkerReport` and `WorkerWorkload` in `src/control-server/execution-backends/types.ts`. The answer is read from the cluster and reused for about two seconds, so polling it is cheap.

```json
{
  "backend": "kubernetes",
  "generatedAt": "2026-12-17T10:15:02.000Z",
  "namespace": "aiws-runs",
  "warnings": [],
  "workers": [
    {
      "runId": "run_8c1f", "taskId": "task_42aa", "projectId": "project_7d0e",
      "namespace": "aiws-runs", "job": "aiws-run-8c1f-3fa9b2", "pod": "aiws-run-8c1f-3fa9b2-x7k2p",
      "state": "pending", "phase": "Pending", "reason": "Unschedulable",
      "message": "0/1 nodes are available: 1 Insufficient memory.",
      "createdAt": "2026-12-17T10:14:40.000Z", "restarts": 0,
      "containers": [
        { "name": "download", "init": true, "state": "waiting", "restarts": 0, "ready": false },
        { "name": "agent", "init": false, "state": "waiting", "restarts": 0, "ready": false }
      ],
      "events": [
        { "type": "Warning", "reason": "FailedScheduling", "message": "0/1 nodes are available: 1 Insufficient memory.",
          "object": "Pod/aiws-run-8c1f-3fa9b2-x7k2p", "count": 3, "lastSeen": "2026-12-17T10:15:00.000Z" }
      ],
      "followed": true
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `runId`, `taskId`, `projectId` | From the worker's labels; absent when a label is missing |
| `job`, `pod`, `namespace`, `node` | Where it runs; `pod` is absent while the Job has none, `node` until the pod is scheduled |
| `state` | `creating` (no pod yet), `pending` (waits for a node or its image), `starting` (the `download` init step runs, or the agent container is created), `running`, `succeeded`, `failed`, `stuck` (a container cannot start: `ImagePullBackOff`, `ErrImageNeverPull`, `InvalidImageName`, `CreateContainerConfigError`, `CreateContainerError`; the run fails on it), `terminating` or `unknown` (the node stopped reporting) |
| `phase`, `reason`, `message` | The pod phase, and what explains the state when something does (a stuck container's reason, `Unschedulable`, `DeadlineExceeded`, a failed Job's condition) |
| `createdAt`, `startedAt`, `restarts` | When the Job was created and the pod started on its node; container restarts together |
| `containers` | Init containers first: `{ name, init, state (waiting, running, terminated, unknown), reason?, message?, exitCode?, restarts, ready, startedAt?, finishedAt? }` |
| `events` | The latest five events of the pod (and of the Job while it has no pod or once it failed), newest first: `{ type, reason, message, object, count, lastSeen? }`. Read only for workers that are not `running`, `succeeded` or `terminating`, at most 20 objects a report and 50 events an object |
| `followed` | A run of this service follows the worker. `false` marks a leftover Job: its run ended and removing the Job failed, or another service started it. Leftovers are shown, not removed; Kubernetes deletes a finished Job after `AIWS_CONTROL_K8S_TTL_SECONDS` |
| `warnings` | What could not be read while the rest was reported, such as events when the service's Role lacks the rights for them, with the Kubernetes error; the service log (stderr) has it too. A run's report (`/api/runs/:id/worker`) gives its project's viewers one generic sentence instead |

Workers have no log endpoint of their own: the agent's output is the run's output (`/api/runs/:id/events`, the task's console), and a failed download step's log is added to it.

## Plugins

| Path | Method | Purpose |
|---|---|---|
| `/api/plugins` | GET, POST | List; install from a folder or ZIP |
| `/api/plugins/:id` | GET, PATCH, DELETE | Info, `enabled`/`settings`, uninstall |
| `/api/plugins/:id/logs`, `/storage[/:key]` | GET / GET, PUT, DELETE | Server log and plugin storage |
| `/api/plugins/:id/routes/...` | any | Routes registered by the plugin's `server.js` |

Plugin routes never receive the `Authorization` or `Cookie` headers. On a multi-user service, installing, changing and removing plugins, their logs, storage writes and plugin routes are for system administrators; the list and storage reads are open to everyone signed in. See [Plugins and Themes](Plugins-and-Themes).


## Related pages

- [CLI Reference](CLI-Reference)
- [Configuration](Configuration)
- [Security](Security)
- [Docker Deployment](Docker-Deployment)
- [Development](Development)

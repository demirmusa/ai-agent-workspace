AI Agent Workspace keeps all of its state in one data directory on the computer that runs the control service. This page covers that directory, the environment variables the service reads and the global settings.

## Data directory

The default is `~/.aiws/control` (`C:\Users\<you>\.aiws\control` on Windows). Change it with `aiws control serve --data-dir <path>` or the `AIWS_CONTROL_DATA_DIR` environment variable.

```text
<data dir>/
  control.db (+ -wal, -shm)     SQLite database: projects, tasks, runs, agents, skills,
                                workflows, schedules, questions, events, messages,
                                terminal replays, the audit log
  control.db.pre-v2             copy taken once before the database of an older version was
                                upgraded to the relational tables (see "Upgrading to the
                                relational storage" below); keep it until the app works
  settings.json.pre-v2          settings.json as it was before that upgrade
  control.db.pre-compaction     copy taken once before replays of an older version were
                                compacted (see "Database size" below); safe to delete
  settings.json                 global settings
  service.lock                  single-writer lock
  runs/<runId>/skills/...       skill snapshot of each run
  runs/<runId>/input/           prompt.md, agents.json, images/
  attachments/                  uploaded files that do not belong to a project
  wt/<project>/<task>           task worktrees (another root with AIWS_CONTROL_WORKTREES_ROOT)
  workspace/                    the general workspace folder
  plugins/<id>/, plugins.json   installed plugins, their state, settings and storage
  logs/errors.log               service errors with stack traces
  auth.json                     multi-user mode only: signed-in users, teams and session digests (0600)
  auth-bootstrap-token          multi-user mode only: the first-run token, until the first
                                administrator has signed in (0600)
```

Outside the data directory:

| Location | Content |
|---|---|
| `<repository>/.aiws/attachments/` | Attachments of that project (a `.aiws/.gitignore` keeps them out of Git) |
| `~/.aiws/token-usage-cache.json` | Cached quota data for the usage indicator |
| `~/.aiws/repositories/<hash>/` | Installation state of the [GitHub Actions Runner](GitHub-Actions-Runner) mode |

Only one service may open a data directory at a time. A second one fails with "Control data directory is already in use". Do not delete `service.lock` while a service is running; a stale lock left by a crashed process is reclaimed automatically.

### Backup

Stop the service (exit the desktop app from its tray menu), then copy the whole data directory. Include `runs/` if you want to keep skill snapshots. Runs that were active when the service stopped show up as interrupted after a restart.

### Database size

The terminal output of every run and project terminal is kept as a replay, so the Agent Console and the Terminal tab show it again later. A replay holds up to 1,000,000 characters (older output is dropped from the front). Programs ask the terminal questions in their output (the cursor position, the terminal type, its colors); the console answers them only in live output, so showing a replay again never types old answers such as `^[[?1;2c` into the shell (see [How it is built](Terminals-Files-and-Voice#how-it-is-built)).

- **While a run or terminal is live**, its output is appended to the database as small chunks, about one per second. A chunk holds at most the last 1,250,000 characters written since the previous one: when a program prints more than that within a second (a large `cat`), only the end is stored, because the replay would drop the rest anyway.
- **Once it has finished**, the service rewrites its replay as one compressed row (zlib deflate, about 14 times smaller for agent output) within a few minutes. A terminal or run that starts again appends new chunks after that row. The Agent Console and the Terminal tab read both forms.
- **Retention**: a task run that finished longer ago than `replayRetentionDays` (default 14) keeps only the last 200,000 characters of its replay. Project terminals always keep the full replay, because a restart reopens them from it. Trimmed output cannot be brought back. Deleting a task, run or terminal deletes its replay.
- **A cut replay** (a task run past its retention, or a replay over 1,000,000 characters) starts with the screen the dropped part left, followed by the newest output from an escape sequence or line start. The service draws that screen with the terminal emulator the Agent Console uses (xterm.js, without a window) and keeps both screens with their colors and hyperlinks, which one is active, the cursor, the scroll region, the terminal modes, and the text style and hyperlink the newest output goes on printing with. A full-screen agent CLI therefore still shows the frame, input box and status line it drew only once. Output that had already scrolled out of view before the cut is gone. A run's recorded terminal resizes stay where they belong: the cut moves past any resize that would fall inside the restored screen. Drawing the screen takes some tens of milliseconds per replay; the service does it in the background, one replay at a time, and stores the result only if the replay did not change in the meantime.
- **Free space** goes back to the file system: the database uses incremental vacuum, and the service returns free pages in small steps while it is idle, once more than 4 MB are free. `aiws control maintenance vacuum` does it at once.

This work runs in small steps while the service is idle, at most a few runs at a time, so it never holds up the app for long. A restart simply continues it.

**Upgrading from a version without compressed replays.** The first start of this version does two things once, before the app opens:

1. If the database holds replays an older version wrote, it copies the database (without its free space) to `control.db.pre-compaction` in the data directory. Replays are only rewritten after this copy exists. Once the app works as expected, delete the file. To go back, stop the service and replace `control.db` with it (delete `control.db-wal` and `control.db-shm` first).
2. If the file is larger than 100 MB and more than 20% of it is free space, it runs one full `VACUUM`, which turns on incremental vacuum. On a 900 MB database this took about 4 seconds. A smaller database gets it at a later start, once it qualifies, or from `aiws control maintenance vacuum`.

Both steps are skipped, and tried again at the next start, when the disk has too little free space: the copy needs the size of the database's data, the `VACUUM` twice that and at least the size of the file. Without the copy, old replays stay as they are. Progress and sizes are written to `logs/errors.log` (and to the console of `aiws control serve`). If the app is closed during either step, nothing is lost: the database stays as it was and the step runs again at the next start.

An older version of AIWS can still open the database, but it does not show the replays that were compressed.

### Upgrading to the relational storage

Versions before this one kept each project, task, run and other record as one JSON document in `control.db`. This version keeps every field in its own column and table, so the database can be read and changed with plain SQL. The first start of this version upgrades the database once, before the app opens:

1. **Backup.** It copies the database (without its free space) to `control.db.pre-v2` and `settings.json` to `settings.json.pre-v2`, both in the data directory. The full path is written to `logs/errors.log` and to the console of `aiws control serve`. The upgrade never starts without this copy: when the disk has too little free space (about the size of the database's data plus one and a half times the size of its records, events, messages and audit log) or the copy cannot be written, the service stops with a message saying how much space it needs, and the database stays as it was.
2. **Upgrade.** In one transaction it renames the old tables, creates the new ones, writes every record the way the older version showed it (legacy GitHub fields moved to their current names), copies the events, task messages, audit log and service data, checks that every record reads back the same and that the counts match, and drops the old tables. Terminal replays are not touched. A record whose project or task no longer exists (an older version could leave one behind) is left out and named in the log. Everything else is converted or the upgrade stops: a record, event, message, audit record or service value the new tables cannot hold, or a damaged one, stops it with a message naming it, and nothing is changed. If anything fails, or the app is closed during the upgrade, the transaction is rolled back: the database stays exactly as it was and the next start tries again.

The upgrade reads, normalizes and checks tasks, runs and questions in bounded batches. It preserves journal sequence numbers, including gaps left by retention. If another connection writes to the source after the backup starts, the upgrade stops. Close the other writer before retrying. If the database commit succeeds but updating `settings.json` is interrupted, the service finishes updating the file on its next start. The mandatory backup also covers legacy replays, avoiding another copy of the database before compaction.

Progress, counts and elapsed time appear in `logs/errors.log`. The space the old tables used becomes available for reuse. Incremental vacuum returns free pages to the file system while the service is idle.

**Restoring a pre-upgrade copy.** Older versions refuse to open the upgraded database. The backup reflects the time of the upgrade, so it excludes all subsequent changes. Stop the service and keep the current data directory intact, including any SQLite WAL and shared memory files.

1. Use a separate empty directory. Copy `control.db.pre-v2` there as `control.db` and, if present, `settings.json.pre-v2` as `settings.json`. Never pair those copies with the current database's `control.db-wal` or `control.db-shm`.
2. Preserve the original `run-script-args.key` with any remembered run-script parameters. The automatic backup covers the database and settings only. Restore any required files such as `auth.json`, `plugins.json` and secrets from the matching installation.
3. Start the intended version with the restored data directory and check the task history, journal, replays and settings. The current version upgrades this restored copy again. Keep the original files until the restored installation has been verified.

## Environment variables

| Variable | Effect |
|---|---|
| `AIWS_CONTROL_HOST`, `AIWS_CONTROL_PORT` | Listen address, default `127.0.0.1:4317` |
| `AIWS_CONTROL_TOKEN` | For the service: its control token; required when listening on a non-loopback address unless [sign-in](#sign-in) is configured. For the CLI and the desktop app: the token they connect with, the control token or on a multi-user service a personal or service [API token](Security#api-tokens) (a service refuses to start with an API token here) |
| `AIWS_CONTROL_PUBLIC_URL`, `AIWS_AUTH_*` | Multi-user sign-in, see [Sign-in](#sign-in) |
| `AIWS_CONTROL_ALLOWED_HOSTS` | Extra allowed `Host` names on loopback (comma-separated), for example behind a reverse proxy |
| `AIWS_CONTROL_TRUSTED_PROXIES` | Reverse proxies (IP addresses or CIDR ranges, comma-separated) whose `X-Forwarded-For` names the client. Wrong-token limits and audit records then use the client's address instead of the proxy's. List only proxies that add the client's address; see [Exposing the service](Security#exposing-the-service). An entry that is not an address or a range stops the service from starting |
| `AIWS_CONTROL_DATA_DIR` | Data directory |
| `AIWS_CONTROL_TASK_SEARCH_INDEX` | Set to `1` to build a temporary SQLite FTS5 trigram index for task searches in the background. Off by default. It uses temporary space and rebuilds on each start. Searches work during the build and with SQLite builds lacking FTS5. See [task search measurements](Development#performance). |
| `AIWS_CONTROL_WORKTREES_ROOT` | Where new task worktrees go (`aiws control serve --worktrees-root`); default `wt` in the data directory. Worktrees made earlier keep working where they are. Compose sets it so Docker workers can mount them, see [Docker Deployment](Docker-Deployment#task-worktrees) |
| `AIWS_CONTROL_PROJECTS_ROOT` | Where repositories added with **Clone from URL** go (`aiws control serve --projects-root`); default `projects` in the data directory. See [Clone from a URL](Core-Concepts#clone-from-a-url) |
| `AIWS_CONTROL_URL` | Service the CLI and the desktop app connect to. When set, the desktop app does not start its own service, ignores its saved connections, and sends `AIWS_CONTROL_TOKEN` as a bearer to that service only (https unless it is on this computer). Without it the desktop app uses the connection chosen in **Settings → General → Connections**, see [Installation](Installation#connect-the-desktop-app-to-another-service) |
| `AIWS_CONTROL_TRANSFER_MAX_MB`, `AIWS_CONTROL_TRANSFER_TIMEOUT_SECONDS` | Largest source or result bundle of a [workspace transfer](HTTP-API#workspace-transfer) (default 2048 MiB) and the longest one may take (default 900 seconds) |
| `AIWS_CONTROL_AGENT_URL` | Address agents (Docker and Kubernetes workers) use to reach the service. Its host name passes the loopback `Host` check, so `http://host.docker.internal:4317` needs no `AIWS_CONTROL_ALLOWED_HOSTS` entry |
| `AIWS_CONTROL_METRICS` | `off` turns off the service metrics of `/api/system/metrics`; they are on by default |
| `AIWS_DEBUG_STATE_DIFF=1` | Checks every save and state broadcast against a full comparison of the state and writes a line to stderr for each record changed without a mark; see [Development](Development#saves-and-broadcasts). Costs a full comparison per save and broadcast |
| `AIWS_UI_BUNDLE` | `off` serves the UI's separate files instead of its production bundle; see [Development](Development#ui-bundle) |
| `AIWS_CONTROL_UI` | `off` runs the service without its UI (`aiws control serve --no-ui`); see [Separate UI](#separate-ui) |
| `AIWS_UI_HOST`, `AIWS_UI_PORT`, `AIWS_UI_CONTROLLER_URL` | Listen address of `aiws control ui` (default `127.0.0.1:4318`) and the service it forwards to (default `http://127.0.0.1:4317`); see [Separate UI](#separate-ui) |
| `AIWS_CONTROL_PROXY_SECRET` | A secret of at least 32 characters shared by the service and `aiws control ui`: the service believes the client the UI server names only with it. Never passed to agents; see [Separate UI](#separate-ui) |
| `AIWS_CONTROL_BROWSE_ROOTS` | Roots of the server-side folder browser (`;` on Windows, `:` elsewhere) |
| `AIWS_CONTROL_EXECUTION_MODE`, `AIWS_CONTROL_DOCKER_IMAGE`, `AIWS_CONTROL_DOCKER_NETWORK`, `AIWS_CONTROL_SKILLS_VOLUME`, `AIWS_GIT_USER_NAME`, `AIWS_GIT_USER_EMAIL` | Docker execution and the container image, see [Docker Deployment](Docker-Deployment). The first two also choose Kubernetes execution (`kubernetes`) and its worker image |
| `AIWS_CONTROL_K8S_*` | Kubernetes workers, see [Kubernetes workers](#kubernetes-workers) |
| `AIWS_GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN` | GitHub access, tried in this order; without them the current `gh auth token` is used. `AIWS_GITHUB_TOKEN` also authenticates the service's own Git over HTTPS where Git has no credential helper ([Git credentials](GitHub-Integration#git-credentials)) |
| `AIWS_GITHUB_APP_ID`, `AIWS_GITHUB_APP_PRIVATE_KEY_FILE` (or `AIWS_GITHUB_APP_PRIVATE_KEY`), `AIWS_GITHUB_APP_INSTALLATIONS` | GitHub App authentication: AIWS acts as the app's bot with short-lived installation tokens for the accounts the app is installed on. An inline key is removed from the environment once read, so agents never inherit it. See [GitHub App](GitHub-Integration#github-app) |
| `AIWS_AZURE_DEVOPS_TOKEN_FILE` (or `AIWS_AZURE_DEVOPS_TOKEN`) | Azure DevOps personal access token for the API and the service's own Git over HTTPS. The inline value is removed from the environment once read. See [Azure DevOps Integration](Azure-DevOps-Integration#authentication) |
| `AIWS_AZURE_DEVOPS_TENANT_ID`, `AIWS_AZURE_DEVOPS_CLIENT_ID`, `AIWS_AZURE_DEVOPS_CLIENT_SECRET_FILE` (or `AIWS_AZURE_DEVOPS_CLIENT_SECRET`) | Azure DevOps as a Microsoft Entra ID service principal; with `AZURE_FEDERATED_TOKEN_FILE` (and `AZURE_TENANT_ID`/`AZURE_CLIENT_ID`, as AKS workload identity injects them) instead of a secret, as a workload identity. `AZURE_AUTHORITY_HOST` changes the Entra authority |
| `AIWS_AZURE_DEVOPS_ORGANIZATION`, `AIWS_AZURE_DEVOPS_URL` | The organization for access checks and account lookups when no connected project names one; the URL organizations are under (default `https://dev.azure.com`; an Azure DevOps Server's collection parent such as `https://server/tfs`) |
| `AIWS_AZURE_DEVOPS_WEBHOOK_SECRET_FILE` (or `AIWS_AZURE_DEVOPS_WEBHOOK_SECRET`) | The shared secret Azure DevOps service hooks send (Basic authentication password or `X-AIWS-Webhook-Secret`, at least 16 characters); turns on `POST /api/code-hosts/azure-devops/webhook`. See [Service hooks](Azure-DevOps-Integration#service-hooks) |
| `AIWS_GITHUB_WEBHOOK_SECRET_FILE` (or `AIWS_GITHUB_WEBHOOK_SECRET`) | The secret GitHub signs webhook deliveries with (at least 16 characters); turns on the endpoint `POST /api/code-hosts/github/webhook`. The inline value is removed from the environment once read. See [Webhooks](GitHub-Integration#webhooks) |
| `AIWS_CONTROLLER_CLAIMS` | `on` or `off`: sets the repository claims setting (`controllerClaims`) at every start, over what was saved. Unset: the saved setting applies (off by default). The Helm chart sets `on` in per-team mode. See [Several control centers](GitHub-Integration#several-control-centers) |
| `AIWS_CONTROLLER_ID` | This control center's id in repository claims (letters, digits and `. _ : @ / -`, at most 100 characters). Unset: one is generated at first start and kept in the data folder. See [Several control centers](GitHub-Integration#several-control-centers) |
| `AIWS_NODE_BINARY` | Absolute path of the Node binary that hosts terminals, if `node` is not on `PATH` |
| `CODEX_HOME`, `CLAUDE_CONFIG_DIR` | Where provider session history and usage data are read from (defaults `~/.codex`, `~/.claude`) |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `COPILOT_GITHUB_TOKEN`, `OPENCODE_API_KEY` | The installation's provider credentials, read from the service environment only. On a multi-user service a team can set its own instead, and a system administrator can stop a team from using these; see [Team provider credentials](Security#team-provider-credentials) |
| `AIWS_HOME` | Root of the CLI installation state, default `~/.aiws` |
| `AIWS_DEBUG=1` | Show CLI error stacks |

Agent processes inherit the environment of the service. Start the service from an account and shell that only hold credentials you are willing to give to agents.

Each run additionally receives `AIWS_RUN_ID`, `AIWS_TASK_ID`, `AIWS_CONTROL_URL` and `AIWS_CONTROL_TOKEN`: in native mode the service's token when it has one, in Docker mode a [run token](Security#run-tokens) that reaches only that run. A Kubernetes worker gets its run token as a file instead (`AIWS_CONTROL_TOKEN_FILE`), see [Kubernetes workers](#kubernetes-workers). Sign-in secrets (`AIWS_AUTH_OIDC_CLIENT_SECRET`, `AIWS_AUTH_BOOTSTRAP_TOKEN`, `AIWS_AUTH_BREAK_GLASS_TOKEN`), `AIWS_CONTROL_CREDENTIALS_KEY` and `AIWS_CONTROL_PROXY_SECRET` are removed from the environment of runs. On a multi-user service the provider variables of a run are those its project's team may use: the team's own, the installation's, or none ([Team provider credentials](Security#team-provider-credentials)).

## Separate UI

`aiws control serve` serves the API and the web UI from one process. They can also run apart, on one computer or in
different containers ([Kubernetes](Kubernetes-Deployment#separate-ui), [Docker](Docker-Deployment#separate-ui)):

```bash
aiws control serve --no-ui --port 4317                      # the service: API, sign-in pages, plugin files
aiws control ui --controller http://127.0.0.1:4317 --port 4318   # the UI, opened at http://127.0.0.1:4318
```

The UI server forwards `/api/`, `/auth/` and `/plugins/<id>/<stamp>/` requests and the voice WebSocket to the service
and serves everything else itself. It passes the browser's `Host`, cookies and `Authorization` header unchanged, so the
service's Host, Origin, CSRF and token checks judge the browser's own request, and streams replies as they arrive.
It is a command of the native `aiws` binary ([Rust toolchain](Installation#rust-toolchain)): no Node.js process, about
7 MB of memory, and the UI's files come from the package the binary was built in (`native/bin` of an installed or
built package, or the service's container image).

- **Client addresses.** The UI server resolves each browser's address (with `AIWS_CONTROL_TRUSTED_PROXIES` for proxies
  in front of it) and names it to the service in `X-Forwarded-For`, replacing whatever forwarding headers the browser
  sent. The service believes that header when the UI server's address is in its own `AIWS_CONTROL_TRUSTED_PROXIES`, or
  when both have the same `AIWS_CONTROL_PROXY_SECRET`, which works wherever the UI runs. Without either, every browser
  counts as the UI server's address for [wrong-token limits](Security#control-center), and one browser's wrong tokens
  refuse the others; a UI server listening beyond loopback without the secret says so at start.
- **Listening beyond loopback.** A UI server on a non-loopback address in front of a service on this computer's loopback
  checks that the service requires a token or sign-in: at start, and again before forwarding once the last answer is
  5 seconds old. A service without either trusts every local request and the UI server would hand that to the network,
  so it refuses to start, and answers 503 for the service's paths while a restarted service has no credential.
  Give both the same `AIWS_CONTROL_PROXY_SECRET`: a loopback service accepts the name people open the UI at only from
  the UI server (which checks the `Host` itself). Without the secret it answers that name with 403 "Unexpected Host
  header" unless the name is in its `AIWS_CONTROL_ALLOWED_HOSTS`; the UI server warns about this at start.
- **Sign-in.** Set `AIWS_CONTROL_PUBLIC_URL` of the service to the address people open, the UI server's.

## Sign-in

Without these variables the service is single-user, as it always was: the desktop app and the local CLI need no sign-in, and a remote service uses `AIWS_CONTROL_TOKEN`. Setting `AIWS_AUTH_OIDC_ISSUER` or `AIWS_AUTH_CODE_HOST` turns on multi-user mode: the UI asks people to sign in, and the service keeps a session for each of them. Any other `AIWS_AUTH_*` variable without one of these two stops the service from starting, so a typo never leaves it open. How it is secured: [Security](Security#sign-in-multi-user-mode).

| Variable | Effect |
|---|---|
| `AIWS_CONTROL_PUBLIC_URL` | Required. The origin people open, such as `https://aiws.example.com` (no path). Redirect addresses are `<origin>/auth/callback/<method>`; https makes the cookies `Secure`. Its host name is also accepted in the `Host` header |
| `AIWS_AUTH_ALLOWED` | Required. Who may sign in, comma-separated: `*` (everyone the provider authenticates), `email:<address>`, `domain:<domain>` (verified emails only), `group:<name>` (an IdP group, a code host organization `acme` or team `acme/devs`) |
| `AIWS_AUTH_OIDC_ISSUER` | OpenID Connect issuer, such as `https://login.microsoftonline.com/<tenant>/v2.0`, `https://accounts.google.com`, `https://<org>.okta.com`, `https://<host>/realms/<realm>` (Keycloak) |
| `AIWS_AUTH_OIDC_CLIENT_ID`, `AIWS_AUTH_OIDC_CLIENT_SECRET` | The app registered at the provider (a web app with redirect URI `<public URL>/auth/callback/oidc`). The secret is optional for a public client; PKCE is always used |
| `AIWS_AUTH_OIDC_SCOPES` | Default `openid profile email`; add `groups` or the provider's scope for group claims |
| `AIWS_AUTH_OIDC_NAME` | Button label, such as `Okta` (default "Single sign-on") |
| `AIWS_AUTH_OIDC_GROUPS_CLAIM` | ID token claim with the person's groups, default `groups` |
| `AIWS_AUTH_CODE_HOST` | Id of the code host whose sign-in is offered, such as `github`. GitHub needs an OAuth app: see [GitHub Integration](GitHub-Integration#sign-in-with-github) |
| `AIWS_AUTH_SESSION_HOURS`, `AIWS_AUTH_IDLE_MINUTES` | Session maximum age (default 12 hours) and idle time (default 120 minutes) |
| `AIWS_AUTH_BOOTSTRAP_TOKEN` | First-run token (32+ characters) that makes the first person who signs in with it the administrator. Without it the service writes a random one to `<data dir>/auth-bootstrap-token` until then |
| `AIWS_AUTH_BREAK_GLASS_TOKEN` | Optional (32+ characters): opens a one-hour administrator session when the identity provider is unreachable |
| `AIWS_CONTROL_CREDENTIALS_KEY` | Optional (32+ characters): the secret the key of the [team provider credentials](Security#team-provider-credentials) is derived from. Without it the key is a random one in `<data dir>/provider-credentials.key`. Changing it makes the stored values unreadable until they are set again |

Both methods can be set at once; the sign-in dialog then offers both. `aiws control serve` prints the sign-in methods and, on the first run, the path of the bootstrap token file.

Teams and roles need no configuration: a default team owns every project and everyone who signs in is a member of it. Administrators add teams, members and group mappings in the app or with the CLI; see [Users, teams and roles](Security#users-teams-and-roles).

```bash
AIWS_CONTROL_HOST=0.0.0.0 \
AIWS_CONTROL_PUBLIC_URL=https://aiws.example.com \
AIWS_AUTH_OIDC_ISSUER=https://example.okta.com AIWS_AUTH_OIDC_NAME=Okta \
AIWS_AUTH_OIDC_CLIENT_ID=0oa... AIWS_AUTH_OIDC_CLIENT_SECRET=... \
AIWS_AUTH_ALLOWED=domain:example.com \
aiws control serve
```

Put a TLS reverse proxy in front of it; without https the session cookie is not `Secure`.

## Global settings

Open **Settings** at the bottom of the sidebar, or use `aiws control settings show` and `aiws control settings set`.

| Setting | Default | CLI flag | Notes |
|---|---|---|---|
| Default provider | `codex` | `--default-provider` | Used by new tasks, GitHub imports, new agents, planning and AI drafts. An explicit provider on a task or agent wins |
| Concurrent agents | `3` | `--max-concurrent` | Global limit, 1 to 50 (to 500 in Kubernetes mode); projects and teams can have their own, see [Concurrency limits](#concurrency-limits) |
| Slot of a task in review | `keep` | `--review-slot` | `release` lets the next task start while a task waits in review; answering the review then waits for a free slot. Projects can inherit or override it. See [Tasks waiting in review](Git-Worktrees-and-Merging#tasks-waiting-in-review) |
| Task merge method | `pull-request` | `--task-merge-mode` | `pull-request` or `branch`; projects can inherit or override it |
| Execution mode | `native` | `--execution-mode` | A registered execution backend: `native` (agents run on this machine), `docker` (each in a worker container) or `kubernetes` (each turn a Job in a cluster, see [Kubernetes workers](#kubernetes-workers)). See [Development](Development#execution-backends) |
| Docker image | `aiws-control-worker:local` | `--docker-image` | Worker image for Docker and Kubernetes mode: the local build or a published `ghcr.io/demirmusa/aiws-control-worker:<tag>`. A project can use its own, see [Worker image and resources](#worker-image-and-resources) |
| Worker resources | 250m / 2 CPU, 512Mi / 4Gi, 512 processes, 1440 minutes | `--worker-cpu-request`, `--worker-cpu-limit`, `--worker-memory-request`, `--worker-memory-limit`, `--worker-pids-limit`, `--worker-timeout-minutes` | Settings → Execution → Worker resources. What each Docker or Kubernetes worker may use, unless its project sets its own |
| Images projects may use | empty | `--worker-images` | Images team admins may choose for their projects besides the Docker image: exact references, or prefixes ending in `*` |
| Repository discovery | off | `--discovery <host\|off>`, `--discovery-interval <minutes>`, `--discovery-topic <topic\|none>`, `--discovery-connect` | The bulk onboarding dialog → **Automatic discovery** (`repositoryDiscovery: { host, intervalMinutes, topic?, connect? }`, `null` turns it off). Every 5 to 1440 minutes (default 60), onboards the host's repositories with a `.aiws.yml` or the topic, see [Opt-in discovery](Core-Concepts#opt-in-discovery) |
| Repository claims | off | `--controller-claims <on\|off>` | Settings → Git → GitHub → **Repository claims (several control centers)** (`controllerClaims`), system administrators only. On: this control center claims each connected repository on the code host and works only on the ones it holds; the token then needs write access to repository variables. `AIWS_CONTROLLER_CLAIMS` sets it at every start. See [Several control centers](GitHub-Integration#several-control-centers) |
| GitHub sync interval (seconds) | `30` | `--auto-sync-seconds` | `0` turns automatic sync off |
| Change detection mode | `polling` | `--change-detection` | `webhook` takes GitHub's webhook deliveries and polls only every 5 minutes as a fallback; `both` takes them and polls every interval. Shown while a code host has a webhook secret, see [Webhooks](GitHub-Integration#webhooks) |
| GitHub AI trigger | `/ai` | `--agent-trigger` | Word that addresses the agent in issues and comments. A project can start new issues without it: `projects update --auto-start-work-items true`, see [GitHub Integration](GitHub-Integration#manage-from-github). A project can let only people with a linked account trigger it: `projects update --linked-users-only true`, see [Only linked users](GitHub-Integration#only-linked-users) |
| Voice typing provider | `claude` | | Settings only; see [Terminals, Files and Voice](Terminals-Files-and-Voice) |
| Render terminals with the GPU | on | | Settings → General → Appearance; applies at once in every window. See [Terminals, Files and Voice](Terminals-Files-and-Voice#how-it-is-built) |
| Audit log retention (days) | `365` | `--audit-retention-days` | Settings → General → Audit log (`auditRetentionDays`). Older [audit log](Security#audit-log) records are deleted; `0` keeps every record |
| Replay retention (days) | `14` | `--replay-retention-days` | CLI and API only (`replayRetentionDays`). A task run that finished longer ago keeps only the last 200,000 characters of its terminal replay; `0` keeps every replay whole. See [Database size](#database-size) |

```bash
aiws control settings set --max-concurrent 5 --default-provider claude
aiws control settings set --task-merge-mode branch
aiws control settings set --auto-sync-seconds 0
aiws control settings set --replay-retention-days 30
```

### Concurrency limits

How many agents run at once is decided in one place (the run launcher, `service/run-launcher.ts`), for every way a task starts: the Ready queue, the board's start button, follow-up messages, conflict and delivery recovery, schedules and work items from a code host. Three limits count together, over the same running tasks (tasks being delivered, and tasks waiting in review unless [their slot is released](Git-Worktrees-and-Merging#tasks-waiting-in-review), count too):

| Limit | Set by | Where | Bound |
|---|---|---|---|
| Global | System administrators | Settings → General → **Concurrent agents**, `aiws control settings set --max-concurrent <n>` | Always set, default 3 |
| Team (sign-in only) | System administrators | Account menu → **Users and teams** → the team → **Concurrent agent limit of the team**, `aiws control teams update <team> --max-concurrent <n\|none>` | Optional; counts every project of the team |
| Project | Team admins | Project settings → Execution → Agents, `aiws control projects update <id> --max-concurrent <n\|none>` | Optional |

- **Bounds.** Each limit is 1 to 50 with the `native` and `docker` execution modes, where every agent runs on one machine, and 1 to 500 with `kubernetes`, where the cluster runs them and its `ResourceQuota` and nodes decide what really fits (see [Kubernetes workers](#kubernetes-workers)). Leaving Kubernetes mode needs a global limit of at most 50; a team or project limit set higher before stays, and the global limit caps it.
- **Why a task waits.** A Ready task that meets a limit shows it, for example "All execution slots of team Platform are occupied (team limit 4)." or "All execution slots of this project are occupied (project limit 2).". The global limit is named first, then the team's, then the project's.
- **No blocking across teams.** A task held back by its project's or team's limit is skipped; the next Ready task of another project or team starts, in queue order. A follow-up waiting for its full team or project does not reserve a global slot meanwhile.
- **Who may change them.** A team limit shares one service between teams, so only a system administrator sets it; a team admin sees it read-only in the team editor and project settings. Every change is written to the [audit log](Security#audit-log) (`team.changed` with the old and new limit, `settings.changed`, `project.changed`).
- **After a restart** nothing needs to be restored: the counts come from the runs that are still active, including Kubernetes Jobs that kept working and were attached again.

### Provider settings

Providers are added one by one in Settings → Providers (**Add provider**, **Remove** on a card). A new installation adds only the default provider; custom providers are defined and added from the same **Add provider** menu (**New custom provider…**). Providers that are not added are hidden from the pickers, from dictation and from token usage, see [Adding providers](AI-Providers#adding-providers). Each added built-in provider has its own card with extra CLI arguments (one argument per line, no shell), an **Auto mode** switch and **Refresh models**. Saving does not restart running agents; the next process picks up the change. See [AI Providers](AI-Providers).

### Per-browser preferences

Interface language (Turkish or English, default Turkish), light or dark theme, the selected plugin theme and panel sizes are stored in the browser or desktop window, not on the server. Changing the language reloads the page, so save open forms first. Task content, chat messages and terminal output stay in their original language.

## Worker image and resources

Docker and Kubernetes workers (not native runs) take their image and limits from the worker settings. The global settings hold the defaults (Settings → Execution: **Docker image** on the Runtime tab, the rest on **Worker resources**); a project can set any of them for itself in project settings → Execution → **Worker**, where an empty field shows the global value it follows.

| Setting | Default | Allowed | Docker | Kubernetes |
|---|---|---|---|---|
| Image | `aiws-control-worker:local` | an image reference | the image of `docker run` | the image of both containers |
| CPU request | `250m` | 10m to 128 CPUs | not used | `resources.requests.cpu` |
| CPU limit | `2` | 10m to 128 CPUs | `--cpus` | `resources.limits.cpu` |
| Memory request | `512Mi` | 64Mi to 1Ti | not used | `resources.requests.memory` |
| Memory limit | `4Gi` | 64Mi to 1Ti | `--memory` | `resources.limits.memory` |
| Process limit | `512` | 64 to 65536 | `--pids-limit` | not used: set `podPidsLimit` on the kubelet |
| Run timeout (minutes) | `1440` (24 hours) | 1 to 10080 (7 days) | the service stops the container; paused time does not count | `activeDeadlineSeconds` |

- CPU and memory are written as Kubernetes quantities: `500m` or `0.5` CPU, `512Mi`, `4Gi`, `1G`. A request may not be above its limit; when a project lowers a limit below the inherited request, the request is lowered to the limit.
- The run timeout is the longest one worker (one provider turn) may run. A worker that reaches it is stopped and the run fails with "The worker ran longer than its run timeout".
- Every worker runs as user 1000 (the `node` user of the base worker image) whatever its image says: Docker with `--user 1000:1000`, Kubernetes with `runAsUser`.
- Changes apply to the next worker; running ones keep what they started with.

**Who may change them.** The global settings are for system administrators. A project's worker settings are project settings, so its team admins change them, with one limit: they may choose only the global image or one on **Images projects may use** (Settings → Execution → Worker resources, `workerImages`), which a system administrator keeps. An entry is an exact reference (`ghcr.io/acme/python-worker:3.13`) or a prefix ending in `*` (`registry.example.com/team-a/*`); end a prefix with `/` so it does not also match `team-ab`. Image references with `//`, `..` or a `.` path segment are refused, so an image cannot step out of a prefix. Entries are compared as written, so `ubuntu` and `docker.io/library/ubuntu` differ. A system administrator may give a project any image; its team admins can then keep it while changing the rest, or clear it. The same rule applies to a `worker.image` in a repository's [`.aiws.yml`](Core-Concepts#aiwsyml): it is used only when it is on this list (or the global image). Resource values are only checked against the ranges above; on a shared cluster, bound what all runs together may use with a `ResourceQuota` in the runs namespace.

```bash
aiws control settings set --worker-cpu-limit 4 --worker-memory-limit 8Gi
aiws control settings set --worker-images 'ghcr.io/acme/python-worker:3.13,registry.example.com/team-a/*'
aiws control projects update project_ID --worker-image ghcr.io/acme/python-worker:3.13 --worker-timeout-minutes 120
```

### Build a worker image for your toolchain

The base worker image (the `worker` target of `src/control-server/docker/Dockerfile.control`, published as `ghcr.io/demirmusa/aiws-control-worker`) holds Node.js, Git, the `aiws` CLI and the provider CLIs. A project that needs another toolchain uses an image built on it, so the agent and the `aiws` CLI keep working:

```dockerfile
FROM ghcr.io/demirmusa/aiws-control-worker:0.2.0
USER root
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv python3-pip \
 && rm -rf /var/lib/apt/lists/*
# Tools installed per user go to the node user's home.
USER node
```

```bash
docker build -t registry.example.com/team-a/python-worker:3.13 .
docker push registry.example.com/team-a/python-worker:3.13   # Kubernetes nodes pull it; Docker mode needs it on the Docker host
```

- Keep `aiws`, `git` and `sh` on the `PATH`, and use the same tag as the server, since the worker's `aiws` CLI talks to it.
- The worker runs as user 1000 whatever `USER` says, so put tools where that user can run them and do not rely on root at run time.
- The workspace is `/workspace`; anything the toolchain caches outside it is lost with the container.
- Then allow the image (or its registry prefix) for team admins, and pick it in the project's **Worker** settings.

## Kubernetes workers

With the execution mode `kubernetes`, each provider turn of a task run is a `batch/v1` Job of one pod in a namespace of a Kubernetes cluster. The pod shares no disk with the service:

1. Its init container `download` runs `aiws control transfer download`: the run's source (a Git bundle of the task branch) and input come through the [workspace transfer](HTTP-API#workspace-transfer) API into `emptyDir` volumes at `/workspace`, `/run/aiws/input` and `/run/aiws/skills`. `aiws` in the worker image is the native binary, so the init step starts no Node.js process and streams the archive and the bundle through files.
2. Its container `agent` runs the provider in stream mode (pods have no interactive terminal), then `aiws control transfer upload`, which sends the new commits of the task branch back. A failed upload fails a turn that succeeded. The service delivers the branch (push, pull request) with its own code host credentials.
3. Output comes from the pod log, the end and the exit code from the pod status. When the pod has ended, the service deletes the Job and the run's token Secret.

The concurrency limits apply as in any other mode, but up to 500 instead of 50 (see [Concurrency limits](#concurrency-limits)): the service only follows each Job, so cap what the cluster runs with a `ResourceQuota` in the runs namespace as well.

Stop deletes the Job. Pausing is refused, and every run streams its output. When the service restarts, it finds the Job of each unfinished run by its labels and follows it again, from the last log line it reported before it stopped (after a crash, from the run's last activity, so a line can repeat); a run whose Job is gone is interrupted. A pod that cannot start (image pull back-off, a bad container configuration) fails the run at once; an init step that fails shows its last log lines.

Planning, drafting and the task queue organizer are not task runs and cannot use the transfer API: in `kubernetes` mode they are refused. Use the native or Docker mode for them. Merge-conflict and delivery recovery turns are not ready for pods either: their instructions refer to the main workspace and `origin` on the service's machine, which a pod does not have.

| Variable | Default | Effect |
|---|---|---|
| `AIWS_CONTROL_K8S_CONTEXT` | current context, or the pod's service account inside a cluster | kubeconfig context the service uses (`KUBECONFIG` or `~/.kube/config`); the service never changes the kubeconfig's current context |
| `AIWS_CONTROL_K8S_NAMESPACE` | the context's namespace, else `default` | Namespace of the Jobs, pods and token Secrets |
| `AIWS_CONTROL_K8S_PROVIDER_SECRET` | `aiws-provider-keys` | Secret whose keys are the installation's provider credential variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `COPILOT_GITHUB_TOKEN`, `OPENCODE_API_KEY`); a missing Secret or key is skipped. A pod refers only to the variables its team may take from the installation; a team's own keys come from the run's Secret |
| `AIWS_CONTROL_K8S_TTL_SECONDS` | `600` | `ttlSecondsAfterFinished`: how long a finished Job the service could not delete stays |
| `AIWS_CONTROL_AGENT_URL` | the service's own address | Address pods reach the service at, for example `http://aiws-control.aiws.svc:4317` inside the cluster |
| `AIWS_CONTROL_DOCKER_IMAGE` (setting **Docker image**) | `aiws-control-worker:local` | Worker image of both containers unless the project names its own; it must hold the `aiws` CLI and Git (the `worker` target of `Dockerfile.control`, or an image built on it) and work as user ID 1000 |

Each Job has `backoffLimit: 0`, the TTL above, the run timeout of its project's [worker settings](#worker-image-and-resources) as `activeDeadlineSeconds` and the labels `aiws/run`, `aiws/task`, `aiws/project` and `aiws/job`. Its containers use the project's worker image and CPU and memory requests and limits (by default 250m CPU and 512Mi requested, limited to 2 CPUs and 4Gi). The pod runs as user 1000 whatever the image says, with all capabilities dropped, no privilege escalation, the `RuntimeDefault` seccomp profile, no service account token and no Docker socket. Kubernetes has no per-pod process limit, so the process limit setting does not apply; set `podPidsLimit` on the kubelet. The run token is in a Secret of its own (`<job>-token`, owned by the Job), mounted at `/run/aiws/token/token`; `aiws control` reads it on every call through `AIWS_CONTROL_TOKEN_FILE`. The same Secret holds the run's [team provider credentials](Security#team-provider-credentials), read as environment variables and not mounted. After a restart the service writes the run's new token into that Secret; until the kubelet refreshes the mounted file (usually within a minute), a refused call waits for the new token and is sent again.

The service needs these rights in the runs namespace and nothing else. The [Helm chart](Kubernetes-Deployment) creates this Role (`templates/rbac.yaml`, kept equal to the one below by a test), the runs namespace, the NetworkPolicies and the provider Secret; without the chart, create them yourself:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: aiws-control-runs
  namespace: aiws-runs
rules:
  - apiGroups: ["batch"]
    resources: ["jobs"]
    verbs: ["create", "get", "list", "watch", "delete"]
  - apiGroups: [""]
    resources: ["pods"]
    verbs: ["get", "list", "watch", "delete"]
  - apiGroups: [""]
    resources: ["pods/log"]
    verbs: ["get"]
  - apiGroups: [""]
    resources: ["secrets"]
    verbs: ["create", "patch", "delete"]
  - apiGroups: [""]
    resources: ["events"]
    verbs: ["get", "list", "watch"]
```

Bind it to the service's account with a RoleBinding. The service cannot read or list Secrets: it only writes the token Secrets it creates. It reads events only to explain workers that do not run ([Workers](HTTP-API#workers): FailedScheduling, image pull errors, a full quota); without that rule the workers list still answers, with a warning instead of events. Put the provider keys in the provider Secret, for example `kubectl -n aiws-runs create secret generic aiws-provider-keys --from-literal=ANTHROPIC_API_KEY=...`.

To run the service itself in the cluster, use the Helm chart: [Kubernetes Deployment](Kubernetes-Deployment). To try workers on minikube with a service on your machine:

```bash
minikube start -p aiws-k8s --driver=docker --keep-context
docker build --target worker -t aiws-control-worker:local -f src/control-server/docker/Dockerfile.control .
minikube -p aiws-k8s image load aiws-control-worker:local
kubectl --context aiws-k8s create namespace aiws-runs
AIWS_CONTROL_TOKEN=<random> AIWS_CONTROL_EXECUTION_MODE=kubernetes \
AIWS_CONTROL_K8S_CONTEXT=aiws-k8s AIWS_CONTROL_K8S_NAMESPACE=aiws-runs \
AIWS_CONTROL_AGENT_URL=http://host.docker.internal:4317 \
aiws control serve
```

Pods of the Docker driver reach the service on your machine at `host.docker.internal` (Docker Desktop). `kubectl --context aiws-k8s -n aiws-runs get jobs,pods` shows a run's Job while it works.

## Project settings

Each project has its own settings tab: folder, default branch, Git worktree and main branch, auto merge, merge method override, concurrent agent limit (with sign-in, the limit of the project's team is shown next to it), whether tasks in review keep their slot, the handoff method for agents that run out of tokens, the [worker image and resources](#worker-image-and-resources), labels, milestones and the GitHub connection. See [Git, Worktrees and Merging](Git-Worktrees-and-Merging) and [GitHub Integration](GitHub-Integration).

## Limits worth knowing

| Limit | Value |
|---|---|
| Event history | The newest 200,000 events are stored in the database, none in memory; a task's or run's journal is read from it (at most the newest 20,000 events and 10,000 messages at once, or page by page). An event keeps 16,000 characters, so long provider output can be truncated |
| Skill package | 64 files, 256 KiB per file, 1 MiB total |
| Images prepared per run | 20 |
| File editor | UTF-8 text files up to 2 MiB |
| JSON request body | 2 MiB |

## Related pages

- [Installation](Installation)
- [CLI Reference](CLI-Reference)
- [HTTP API](HTTP-API)
- [Docker Deployment](Docker-Deployment)
- [Kubernetes Deployment](Kubernetes-Deployment)
- [Security](Security)

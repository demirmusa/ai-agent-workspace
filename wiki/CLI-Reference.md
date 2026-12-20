The `aiws` command drives everything the desktop app can do: projects, tasks, runs, agents, schedules, plugins and settings. The same binary also contains the older GitHub Actions runner commands.

`aiws`, `ai-agent-workspace` and `mycli` are three names for the same program. A source install puts them on your `PATH` with `npm link` (the Windows `run.ps1` script does this for you).

```bash
aiws --help
aiws control --help
aiws control tasks create --help
```

Every command accepts `--help`; that output is the authoritative list of options for your version.

## Global options

| Option | Meaning |
|---|---|
| `-C, --cwd <path>` | Target repository directory (runner commands and project-scoped skill installs) |
| `-v, --verbose` | Show diagnostic details |
| `-V, --version` | Print the version |

Set `AIWS_DEBUG=1` to see full error stacks. Failed commands exit with a non-zero code.

## How `aiws control` finds the service

`aiws control` is an HTTP client for a running control service (the desktop app or `aiws control serve`).

1. `--url <url>` on the command line: `aiws control --url http://10.0.0.5:4317 projects list`
2. The `AIWS_CONTROL_URL` environment variable
3. The service running on this computer, including the desktop app (discovered automatically)
4. `http://127.0.0.1:4317`

If the service is protected by a token, set `AIWS_CONTROL_TOKEN`: the service's control token, or on a multi-user service your [personal API token](#api-tokens) (`aiws_pat_...`). `AIWS_CONTROL_TOKEN_FILE` may name a file that holds the token instead; the file is read on every call. Tokens are never accepted as command-line arguments, so they do not end up in shell history or process lists. `aiws control whoami` shows who the token connects as.

`aiws control --json <command>` prints machine-readable JSON. IDs such as `project_...`, `task_...` and `run_...` come from that output.

## Service

```bash
aiws control serve                       # API + web UI on http://127.0.0.1:4317
aiws control serve --host 127.0.0.1 --port 4317 --data-dir D:\AIWS\control-data
aiws control serve --projects-root /srv/projects   # where projects create --clone puts repositories
aiws control serve --worktrees-root /srv/projects/.aiws-worktrees   # where new task worktrees go
aiws control serve --no-ui               # the API alone, without the web UI
aiws control ui --controller http://127.0.0.1:4317 --port 4318   # the web UI alone, in front of a running service
aiws control state                       # live state (active tasks, live runs, pending questions); --all adds every record
aiws control workspace                   # the general workspace (folder outside any repository)
```

With [sign-in](Configuration#sign-in) configured (`AIWS_AUTH_*`), `serve` also prints the sign-in methods and, until the first administrator has signed in, the path of the bootstrap token file (never the token). `aiws control` commands keep using `AIWS_CONTROL_TOKEN` as a bearer (the control token, or a personal or service API token); browser sessions are for the UI. `serve` refuses to start when `AIWS_CONTROL_TOKEN` holds an API token: unset it in the shell that runs the service.

`aiws control serve` starts the API and the web UI together, as the desktop app does. To run them apart, start the
service with `--no-ui` (or `AIWS_CONTROL_UI=off`): it then answers only its API, its sign-in pages and plugin files, and
a UI page with 404 (the desktop app then connects to the UI server's address, not to the service's). `aiws control ui` starts the UI on its own (`--host`, `--port`, default `AIWS_UI_HOST` and `AIWS_UI_PORT`, else `127.0.0.1:4318`;
`--controller`, default `AIWS_UI_CONTROLLER_URL`, else `http://127.0.0.1:4317`). It is a command of the native binary
(about 7 MB of memory instead of a Node.js process), which serves the UI's files from its package. It serves the UI's files and forwards
everything else of the service to it, the event stream and the voice WebSocket included, so the browser talks to one
address and tokens and sign-in work as with the combined service. It keeps no data: stop or restart it while the
service runs on, and the service's API answers 502 through it while the service is down (at the latest after 5 seconds
of trying to connect). The UI may listen beyond loopback only in front of a service that requires a token or sign-in. See [Configuration](Configuration#separate-ui).

## Projects

| Command | Purpose |
|---|---|
| `projects list` / `show <id>` | List or read projects; `list --workspace <workspace>` lists one [workspace](#workspaces) |
| `projects create <name> --path <dir>` | Register an existing folder (`--description`, `--default-branch`, `--workspace <workspace>`) |
| `projects create <name> --clone <url>` | The service clones an HTTPS repository URL into its projects root with the code host's credentials, then registers it (`--folder <name>`, `--description`, `--default-branch`, `--workspace <workspace>`). See [Clone from a URL](Core-Concepts#clone-from-a-url) |
| `projects onboard [repositories...]` | Bulk onboarding: add many repositories of a code host as projects at once (`owner/name` or HTTPS URLs; `--all`, `--match 'acme/*'`). Defaults: `--defaults-file <json>`, `--max-concurrent`, `--auto-start-work-items`, `--auto-start-label`, `--worker-*`; `--connect`, `--team <team>`, `--concurrency <1-8>`, `--host`, `--wait`. Repositories that already are projects are skipped. See [Add many repositories at once](Core-Concepts#add-many-repositories-at-once) |
| `projects onboarding [job]` | Onboarding jobs and discovery, or one job with each repository's outcome; `--cancel` stops a job |
| `projects discover` | Scan the discovery code host now for repositories with a `.aiws.yml` or the topic (`--wait`) |
| `projects update <id>` | `--name`, `--path`, `--default-branch`, `--auto-merge`, `--use-worktree`, `--main-branch`, `--max-concurrent <n\|none>` (this project's [agent limit](Configuration#concurrency-limits)), `--review-slot keep\|release\|inherit` (whether a task waiting in review keeps its execution slot; `inherit` follows the global setting), `--auto-start-work-items true\|false` (new work items from the code host start without the trigger word), `--auto-start-label <label\|none>` (only those with this label), `--linked-users-only true\|false` (only [linked](Security#linked-code-host-accounts) people with a role in the project start work, send requests and answer from the code host), `--worker-image`, `--worker-cpu-request`, `--worker-cpu-limit`, `--worker-memory-request`, `--worker-memory-limit`, `--worker-pids-limit`, `--worker-timeout-minutes` (this project's [worker image and resources](Configuration#worker-image-and-resources); `inherit` clears one), `--worker-defaults` (clear them all) |
| `projects delete <id>` | Remove the project record |
| `projects branches <id>` | List local Git branches |
| `projects detect <path>` | Discover the GitHub repository and Projects boards from the Git remote |
| `projects connect <id>` / `disconnect <id>` / `sync <id>` | GitHub Projects connection and manual sync; `connect --take-over` takes the repository from another control center (system administrators) |
| `projects claim <id> [--take-over]` | Which control center owns the connected repository; claims it when free, or takes it over ([Several control centers](GitHub-Integration#several-control-centers)). Needs repository claims on (`settings set --controller-claims on`) |
| `projects draft <id> <message>` | Prepare an editable task draft with a read-only AI; creates nothing |
| `projects plan <id> <message>` | Planning conversation that creates validated tasks |
| `projects organize <id> [--cancel]` | Let an AI order the backlog, record dependencies and move actionable tasks to Ready |
| `projects sessions <id>` / `session <projectId> <sessionId>` | Read existing Codex and Claude sessions of the project folder |
| `projects resume <projectId> <sessionId>` | Explicitly continue an original provider session |

```bash
aiws control projects create "My web app" --path D:\GitHub\my-app
aiws control projects create "App" --clone https://github.com/acme/app.git
aiws control code-hosts repositories github      # repositories the service can clone, with their URLs
aiws control projects onboard --host github --match 'acme/*' --max-concurrent 2 --connect --wait   # many repositories at once
aiws control projects onboard acme/api acme/web --defaults-file defaults.json --team Platform
aiws control projects onboarding                  # jobs, and the last discovery scan
aiws control projects update project_ID --use-worktree true --main-branch main
aiws control projects connect project_ID --number 12
aiws control projects connect project_ID --create-repository --repository-name my-app
```

See [GitHub Integration](GitHub-Integration) for the connection options (`--repository`, `--owner`, `--owner-type`, `--status-field`, `--statuses`, `--create-project`, `--project-title`, `--public`).

## Workspaces

[Workspaces](Core-Concepts#workspaces) group projects like virtual desktops; the sidebar shows the open workspace's projects. `<workspace>` is an id or a name (without regard to case). Changing workspaces needs a system administrator.

| Command | Purpose |
|---|---|
| `workspaces list` | The workspaces, the default one first, with the IDs of their projects |
| `workspaces create <name>` | Create a workspace |
| `workspaces rename <workspace> <name>` | Rename a workspace, the default one too |
| `workspaces delete <workspace>` | Delete a workspace; its projects move to the default workspace. The default workspace cannot be deleted |
| `workspaces move <workspace> <projectIds>` | Move projects (comma-separated IDs) to a workspace |

```bash
aiws control workspaces create Personal
aiws control workspaces move Personal project_ID1,project_ID2
aiws control projects list --workspace personal
```

## Tasks

| Command | Purpose |
|---|---|
| `tasks list` / `show <id>` | `list` filters with `--project`, `--status` (comma-separated), `--milestone`, `--archived` (`false`, `true` or `all`, the default) and `--search`; it reads every page, or one page with `--limit`/`--cursor` (`{ items, nextCursor, total }`) |
| `tasks create <projectId> <title>` | Create a task (options below) |
| `tasks update <id>` | Change any field, including `--status`. Workers use the narrow `request` and `organize` commands below instead, which send only what their token allows |
| `tasks delete <id>` | Delete the local task |
| `tasks run <id>` | Start an agent run now |
| `tasks search <query> --project <id>` | Server-side search for Blocked-by references |
| `tasks message <id> <text>` / `messages <id>` | Task conversation |

Common `tasks create` / `tasks update` options:

| Option | Meaning |
|---|---|
| `--description <text>` | Task instructions |
| `--provider <id>` | `codex`, `claude`, `opencode`, `agy`, `copilot` or `command` |
| `--agent <id>` | Agent profile; its provider and model are inherited |
| `--model <model>`, `--account <id>` | Model override; Claude Code account (claude-swap number) |
| `--skills <ids>` | Extra comma-separated skill IDs |
| `--status <status>` | Initial status, default `backlog`; `ready` queues it |
| `--priority <n>` | High=3, Medium=2, Low=1 |
| `--depends-on <ids>`, `--blocked-by <refs>` | Prerequisite task IDs; local IDs or linked `#issue` numbers |
| `--workflow <id>`, `--requested-actions <names>` | Workflow and semantic follow-ups such as `deploy` |
| `--tags <tags>`, `--milestone <id\|none>` | Labels and milestone |
| `--terminal <stream\|pty>` | Output mode |
| `--base-branch <branch>` | Source branch for the task |
| `--auto-merge <true\|false\|inherit>`, `--pull-request <n>`, `--head-sha <sha>` | Delivery |
| `--scheduled-at <time>` | A Ready task starts at this time (ISO 8601, local time without offset) |
| `--usage-trigger <spec>` | Start when a quota window is about to reset: `provider:short\|weekly:minutes` |
| `--executable <file>`, `--args <json>` | Custom command provider: the executable and its arguments as a JSON string array (default `[]`). On `tasks update`, `--executable none` removes the command; `--args` needs `--executable` |

```bash
aiws control tasks create project_ID "Fix empty search results" --provider claude --status ready --description "Reproduce, fix, and add a regression test."
aiws control tasks create project_ID "Main change" --depends-on task_FIRST --status ready
aiws control tasks update task_ID --status done
```

## Runs

| Command | Purpose |
|---|---|
| `runs list` / `show <id>` / `events <id>` | Inspect runs (`list --task <id> --status running`, `--project`, `--finished-since <time>`; one page with `--limit`/`--cursor`) |
| `runs worker <id>` / `workers` | A run's newest worker, or every worker of the active execution mode with leftover Jobs (system administrators): Kubernetes Job, pod, state, containers and recent events. See [Workers](HTTP-API#workers) |
| `runs pause <id>` / `resume <id>` / `stop <id>` | Process control |
| `runs send <id> <message>` | Queue a follow-up instruction |
| `runs attach <id>` | Attach to the real PTY; `Ctrl+]` detaches without stopping the agent |
| `runs terminal <id>` / `input <id> <data>` / `resize <id> <cols> <rows>` | Raw terminal access |
| `runs complete <id>` | Complete a run explicitly (`--summary`, `--reply`, `--failed`); a command of the native binary, like `complete` below |

## Commands agents call

Each run receives `AIWS_RUN_ID`, `AIWS_TASK_ID`, `AIWS_CONTROL_URL` and, if needed, `AIWS_CONTROL_TOKEN`, so these work without arguments inside a run. In Docker mode `AIWS_CONTROL_TOKEN` is a [run token](Security#run-tokens) (in Kubernetes mode the file `AIWS_CONTROL_TOKEN_FILE` holds it): `ask`, `reply`, `complete`, `session`, `request` and `transfer` work (and `organize` with the token of the task queue organizer); other `aiws control` commands, including `questions list` and `questions answer`, are refused with 403.

```bash
aiws control ask "Should the API response stay backward compatible?"
aiws control ask "Do you approve this migration?" --approval
aiws control ask "Which version?" --run run_ID --timeout 3600
aiws control ask "Waiting for approval" --run run_ID --no-wait
aiws control ask "Does the new layout look right?" --image before.png --image after.png
aiws control reply "Apple Pay is now available at checkout."
aiws control complete --summary "Change and test summary"
aiws control complete --failed --summary "Could not finish"
aiws control transfer download --workspace /workspace --input /run/aiws/input --skills /run/aiws/skills
aiws control transfer upload --workspace /workspace
aiws control session                       # record the provider session on the task
aiws control request deploy                # ask for the task's deploy stage (replaces its requested actions)
aiws control organize task_ID --depends-on task_A,task_B --priority 3 --status ready   # the task queue organizer
aiws control questions list
aiws control questions answer question_ID "Version 2; keep v1 clients working."
```

`ask` waits up to 86400 seconds by default. `reply` (or `complete --reply`) leaves the final answer; a linked GitHub issue receives it as a comment. `ask`, `reply`, `session`, `complete`, `runs complete` and `transfer` are commands of the native `aiws` binary ([Development](Development#native-binary-rust)): their options are the same, and `aiws control <command> --help` shows them.

`transfer download` and `transfer upload` are the init and finish steps of a worker that shares no disk with the service ([Workspace transfer](HTTP-API#workspace-transfer)). `download` clones the task branch into an empty `--workspace` folder (without a remote) and unpacks the run input and skills into empty `--input` and `--skills` folders; entries that would leave their folder, absolute paths, symbolic links and damaged entries are refused, and what the download wrote is removed again; only empty folders are filled. Archives and bundles are streamed through a private temporary folder, which is removed however the command ends. `upload` commits what is left uncommitted and uploads the new commits of the task branch; the service delivers them. `complete` run in such a workspace (the current folder or `--workspace`) uploads first, so the run's result is on the service before the run completes. Both take `--timeout <seconds>` (default 900).

## Agents, skills and workflows

```bash
aiws control skills create "Code review" --file D:\Skills\review\SKILL.md
aiws control skills import D:\Skills\review          # folder on the backend host
aiws control agents create "Backend developer" --provider codex --instructions "Follow the repo rules." --skills skill_ID
aiws control agents update agent_ID --instructions-file notes.txt --context-file context.txt
aiws control agents directory                        # colleagues, capabilities, availability
aiws control workflows create "Build and deploy" --project project_ID --trigger always --steps-file steps.json
```

`agents`, `skills` and `workflows` each support `list`, `show`, `create`, `update` and `delete`. Details: [Agents, Skills and Workflows](Agents-Skills-and-Workflows).

## Schedules and milestones

```bash
aiws control schedules create project_ID "Dependency report" --daily 09:00 --weekdays mon-fri --timezone Europe/Istanbul
aiws control schedules create general "Weekly summary" --cron "0 8 * * 1"
aiws control schedules preview --daily 09:00,18:00 --weekdays sat,sun --count 5
aiws control schedules list --project general
aiws control schedules run schedule_ID          # also: show, update, enable, disable, delete

aiws control milestones create project_ID "v1.0" --due 2026-12-31 --current
aiws control milestones assign project_ID milestone_ID task_A,task_B
aiws control milestones current project_ID none  # also: list, show, update, delete
```

Details: [Schedules and General Workspace](Schedules-and-General-Workspace).

## Settings, GitHub and plugins

```bash
aiws control settings show
aiws control settings set --max-concurrent 3 --default-provider claude
aiws control settings set --add-provider claude,copilot --remove-provider agy   # added providers; the default cannot be removed
aiws control settings set --task-merge-mode pull-request   # or branch
aiws control settings set --review-slot release   # tasks waiting in review free their slot; default keep
aiws control settings set --execution-mode docker --docker-image aiws-control-worker:local
aiws control settings set --worker-cpu-limit 4 --worker-memory-limit 8Gi --worker-timeout-minutes 240   # worker defaults of every project
aiws control settings set --worker-images 'ghcr.io/acme/python-worker:3.13,registry.example.com/team-a/*'   # images team admins may choose; none empties the list
aiws control projects update project_ID --worker-image ghcr.io/acme/python-worker:3.13 --worker-memory-limit 16Gi
aiws control projects update project_ID --worker-memory-limit inherit   # back to the global value
aiws control settings set --auto-sync-seconds 60 --agent-trigger /ai
aiws control settings set --change-detection webhook   # polling (default), webhook or both; see GitHub Integration → Webhooks
aiws control settings set --controller-claims on   # several control centers share repositories: claim each one; off (default) claims nothing
aiws control settings set --replay-retention-days 14   # old task runs keep the last 200,000 characters of output; 0 keeps all
aiws control settings set --audit-retention-days 365   # days the audit log keeps a record; 0 keeps every record
aiws control settings set --discovery github --discovery-interval 60 --discovery-topic aiws   # opt-in discovery; --discovery off turns it off
aiws control settings set --discovery-connect true   # connect discovered projects to the code host

aiws control maintenance vacuum  # return the database's free space to the file system now

aiws control code-hosts list         # code hosts plugins provide, their capabilities, on or off
aiws control code-hosts status       # account and missing access of the first code host (or: status github)
aiws control code-hosts authorize    # start its sign-in (GitHub: gh login with repo and project scopes)
aiws control code-hosts repositories # repositories it can reach and their clone URLs (for projects create --clone and projects onboard)
aiws control code-hosts polling      # what automatic sync watches: each organization polled, waits, remaining request budget, webhook deliveries

aiws control plugins install examples/plugins/aiws-example-plugin   # folder or .zip; --link for development
aiws control plugins list        # also: show, enable, disable, settings, logs, remove, pack, skill
```

See [Configuration](Configuration) and [Plugins and Themes](Plugins-and-Themes).

`maintenance vacuum` prints the database size and free space before and after. The service already returns free space by itself while it is idle; the command does it at once. On a database an older version created, the first run is a full `VACUUM` that turns on incremental vacuum. It pauses the service while it runs (seconds for a large database) and refuses to start when the disk lacks the free space it needs. See [Database size](Configuration#database-size).

## Users and teams

On a multi-user service (with [sign-in](Configuration#sign-in)), with `AIWS_CONTROL_TOKEN`, which acts as a system administrator. People are named by id, email or login; teams by id or name. Roles: `viewer`, `member`, `admin`. See [Users, teams and roles](Security#users-teams-and-roles).

```bash
aiws control users list                       # people who signed in, their sign-in groups and team roles
aiws control users admin ada@example.com true # make a system administrator (false takes it away)
aiws control users remove bob                 # also ends their sessions
aiws control users link bob github bob-gh     # link a code host account by login, for triggers only (system administrators)
aiws control users unlink bob github

aiws control teams list                       # also: show <team>
aiws control teams create Platform --description "Runs the platform" --everyone viewer
aiws control teams update Platform --name "Platform team" --everyone none
aiws control teams update Platform --max-concurrent 4         # system administrators; none removes the team's agent limit
aiws control teams add-member Platform ada --role admin      # or change the role; remove-member to undo
aiws control teams map-group Platform oidc platform-engineers --role member
aiws control teams map-group Platform github acme/platform --role admin
aiws control teams unmap-group Platform github acme/platform
aiws control teams assign-project Platform <projectId>       # "default" moves it back
aiws control teams delete Platform            # only a team without projects
aiws control teams credentials Platform       # which provider variables are set (never the values)
aiws control teams set-credential Platform ANTHROPIC_API_KEY --from-env MY_KEY   # or type it at the hidden prompt, or pipe it on stdin
aiws control teams remove-credential Platform ANTHROPIC_API_KEY
aiws control teams installation-credentials Platform deny   # allow or deny the installation's keys (system administrators)
aiws control teams usage Platform --days 30   # runs, tokens and cost by provider and credential source
```

## API tokens

On a multi-user service people connect the CLI with a **personal API token** and automation with a **service token**; both go in `AIWS_CONTROL_TOKEN`. Create a personal token in the app (account menu → **API tokens**): it is shown once. Scopes: `read` (always), `write`, `terminal`, `admin`; a token never does more than its owner may at that moment. See [API tokens](Security#api-tokens).

```bash
# PowerShell: $env:AIWS_CONTROL_TOKEN = "aiws_pat_..."; bash:
export AIWS_CONTROL_URL=https://aiws.example.com AIWS_CONTROL_TOKEN=aiws_pat_...
aiws control whoami                           # the person, the token's id and scopes
aiws control tasks list                       # every command now acts as you
aiws control tokens list                      # your tokens (administrators: also the ones they manage); never a token itself
aiws control tokens revoke <tokenId>          # stops working at once; a token may revoke itself (write scope)

# Service tokens: with the control token, or from the app as a team admin
aiws control tokens create ci --service --team Platform --role member --scopes read,write --expires-in 90
```

`tokens create` prints `{ token, view }` once and reminds you on stderr to store it. A token cannot create tokens, and the control token has no personal tokens, so `tokens create` without `--service` works only from a browser session. The desktop app connects to a remote service with a saved connection (**Settings → General → Connections**) and the personal token, or with `AIWS_CONTROL_URL` and `AIWS_CONTROL_TOKEN` set before it starts, which then win over the saved connections; see [Connect the desktop app to another service](Installation#connect-the-desktop-app-to-another-service).

## Audit log

System administrators read the [audit log](Security#audit-log): sign-ins, tokens, roles, projects, settings, task runs, answers, merges and plugins, with who, when and from where. Requests the CLI sends are recorded with the source `cli`.

```bash
aiws control audit list                                     # newest 100 records; --limit up to 500, --cursor <nextCursor> for the next page
aiws control audit list --category task,merge --project <projectId> --since 2026-12-01 --search "login page"
aiws control audit list --source code-host --type task      # work started from issues and comments
aiws control audit export --format csv --output audit.csv   # every matching record (at most 100,000); json by default
```

Filters: `--category`, `--source` (comma-separated), `--type` (a type or its prefix), `--actor` (user, token or run id), `--project`, `--team`, `--since`, `--until` (ISO dates or times; a date alone for `--until` includes that day) and `--search`.

## Agent skills for Codex and Claude Code

`aiws agent-skills` installs the bundled skills that teach your own Codex or Claude Code sessions to operate AIWS.

```bash
aiws agent-skills install                                  # aiws-project-manager, both assistants, user scope
aiws agent-skills install --skill aiws-plugin-development
aiws agent-skills install --provider claude --dry-run
aiws -C <repo> agent-skills install --scope project
aiws agent-skills status
```

Modified files are kept unless you pass `--force`. Afterwards use `$aiws-project-manager` in Codex or `/aiws-project-manager` in Claude Code.

## Runner commands

These belong to the separate self-hosted runner mode described in [GitHub Actions Runner](GitHub-Actions-Runner).

| Command | Purpose |
|---|---|
| `init`, `sync` | Generate or update the repository integration through a pull request |
| `up`, `down` | Start or stop the Docker runner stack |
| `status`, `logs`, `doctor` | Inspect state, logs and prerequisites |
| `login [provider]` | Authenticate GitHub, Claude, Codex or OpenCode for the runner |
| `config`, `configure`, `menu` | Read and edit repository settings |
| `models [provider]`, `review`, `queue`, `project-setup`, `target` | Models, PR review, queue, Projects states, Docker host |
| `remove` (`uninstall`) | Remove only resources owned by this installation |

## Related pages

- [Quick Start](Quick-Start)
- [HTTP API](HTTP-API)
- [Configuration](Configuration)
- [GitHub Actions Runner](GitHub-Actions-Runner)
- [Troubleshooting](Troubleshooting)

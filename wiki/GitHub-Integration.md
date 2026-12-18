GitHub is optional. Without it, projects and tasks live only on your machine. Connect a project to a GitHub Projects v2 board and its tasks sync both ways with real issues, so you can add work, answer agents and read results from GitHub, including from your phone.

![A task created from a GitHub issue](https://raw.githubusercontent.com/demirmusa/ai-agent-workspace/main/media/screenshots/github-issue.jpg)

This integration targets github.com. GitHub Enterprise Server is not supported.

The integration is the built-in **GitHub** plugin, which is off by default: turn it on in **Settings → Plugins** first. While it is off, AIWS reads and writes no issues, boards or comments, and nothing on GitHub can create a task or start an agent. See [Security](Security#work-triggered-from-github).

## Connect a project

You do not type an owner or a project number. AIWS reads the Git remote of the project folder (`origin` first) and uses your existing `gh auth` session.

1. Open **Project settings** and go to the GitHub section.
2. **Check GitHub access** shows the account and any missing `repo` or `project` scopes. **Grant GitHub access** opens `gh auth refresh -s repo,project` on this computer (or `gh auth login -w -s repo,project` when you are not signed in).
3. Pick one of the Projects v2 boards AIWS found, or choose to create a new board.
4. Save. Missing AIWS statuses are added to the board's Status field; existing options keep their id, color and description.

Discovery is read-only: it creates no issue, pull request or project.

### No GitHub repository yet

If the folder has no GitHub remote, choose **Create and connect a new GitHub repository and Project**. On save AIWS:

- runs `git init` if the folder is not a repository,
- creates the repository (private by default),
- adds the `origin` remote (`github` if `origin` already points elsewhere),
- pushes the current branch if it has commits,
- creates a Projects v2 board and links it to the repository.

### From the CLI

```powershell
aiws control code-hosts status github
aiws control code-hosts authorize github
aiws control projects detect D:\GitHub\my-app
aiws control projects connect project_ID --number 12
aiws control projects connect project_ID --create-project --project-title 'App development'
aiws control projects connect project_ID --create-repository --repository-name my-app
aiws control projects sync project_ID
aiws control projects claim project_ID     # which control center owns the repository, see Several control centers
```

## Tokens and permissions

The token is resolved in this order and stays on the backend. You never enter a GitHub token in the UI.

1. The [GitHub App](#github-app)'s installation token, for the accounts the app acts for
2. A token given to the service
3. `AIWS_GITHUB_TOKEN`
4. `GH_TOKEN`
5. `GITHUB_TOKEN`
6. `gh auth token`

| Token type | Needs |
|---|---|
| Classic PAT | `repo` and `project` (`read:project` is enough for read-only queries) |
| Fine-grained token | Repository **Issues** read/write, **Variables** read/write (only with [repository claims](#several-control-centers) on), **Projects** read/write for the user or organization, access to the repository |
| GitHub App | See [GitHub App](#github-app) |

Organization SSO and policies still apply. The Docker image has no `gh`; pass the token through the environment there.

### GitHub App

A personal token acts as a person and shares that person's rate limit across every repository. On a server for a team,
let AIWS act as a GitHub App instead: each installation (an organization or user account the app is installed on) has
its own rate limit (at least 5,000 requests an hour), and the issues, comments and pull requests AIWS writes show the
app's bot (`<app-slug>[bot]`) as their author. The personal token and `gh auth` keep working next to it, for desktops
and for accounts the app is not installed on.

**1. Create the app.** On GitHub open **Settings → Developer settings → GitHub Apps → New GitHub App** (for an
organization: the organization's **Settings → Developer settings → GitHub Apps**).

- Name and homepage URL: anything, for example `AIWS <your team>` and your AIWS address.
- Webhook: clear **Active** while AIWS only polls. To let GitHub call AIWS instead, check it and set the URL, secret
  and events as [Webhooks](#webhooks) describes.
- Repository permissions:

  | Permission | Access | Used for |
  |---|---|---|
  | Contents | Read and write | Pushing task branches, the image branch, merging pull requests, deleting merged branches |
  | Issues | Read and write | Issues, comments, reactions, labels and milestones |
  | Pull requests | Read and write | Opening, reading and merging task pull requests |
  | Metadata | Read-only | Required by GitHub |
  | Variables | Read and write | Only with repository claims on: the `AIWS_CONTROLLER` variable that records which control center owns the repository ([Several control centers](#several-control-centers)) |
  | Workflows | Read and write | Only if agents change files under `.github/workflows` |

- Organization permissions: **Projects** read and write, for the organization's Projects boards.
- Where can this GitHub App be installed: **Only on this account** is enough for one organization.

Create it, note the **App ID** (or the Client ID) on its page, and under **Private keys** choose **Generate a private
key**. GitHub downloads a `.pem` file; it is the only copy.

**2. Install it.** On the app's page choose **Install App**, pick the organization (or user) and choose **All
repositories** or the repositories AIWS should work on. Repeat for every account AIWS works in.

**3. Configure AIWS.** Give the service:

| Variable | Value |
|---|---|
| `AIWS_GITHUB_APP_ID` | The App ID (or Client ID) |
| `AIWS_GITHUB_APP_PRIVATE_KEY_FILE` | Path of the `.pem` file, for example a Docker or Kubernetes secret mounted at `/run/secrets/github-app.pem` |
| `AIWS_GITHUB_APP_PRIVATE_KEY` | Instead of the file: the PEM itself (line breaks may be written as `\n`). AIWS removes it from its environment once read, so agents and terminals never inherit it |
| `AIWS_GITHUB_APP_INSTALLATIONS` | Optional. The accounts the app acts for, comma-separated, each as `login` or `login=installationId` (the number at the end of the installation's settings URL). Without it, the app acts for every account it is installed on |

Restart the service and check: `aiws control code-hosts status github` (or **Check GitHub access** in the project
settings) shows `source: app`, the bot login and the accounts the app is installed on. A wrong ID, an unreadable key or a
key GitHub refuses is reported there, and every GitHub call fails with that message until it is fixed: AIWS never falls
back to a personal token because of a broken app configuration.

How it works:

- Each call goes to the installation of the account that owns the repository (or the Projects board) it acts on. A
  repository whose owner has no installation, or is left out of `AIWS_GITHUB_APP_INSTALLATIONS`, uses the token order
  above instead.
- AIWS signs a JWT with the private key (RS256, dated one minute back for clock skew, valid nine minutes) and exchanges it
  for the installation's access token. Tokens live an hour; AIWS keeps them in memory only and mints a new one five
  minutes before expiry. The key and the tokens are never written to the data folder, the journal, `.git/config`, a log
  or an API response, and the journal, task messages and posted comments redact the tokens. A replaced token (and one
  GitHub refused) stays redacted until its own expiry, because GitHub accepts it until then.
- AIWS reads the list of the app's installations once and again every ten minutes. When GitHub fails to give it, AIWS
  keeps using the last list it read and tries again after 30 seconds, doubling the wait up to five minutes. An account
  on that list keeps the app, any other account uses the token order above. Calls fail instead (fail closed) while no
  list has been read since the service started, and for an account `AIWS_GITHUB_APP_INSTALLATIONS` names without an ID
  that the last list does not contain.
- The service's own Git (fetch, push, clone) gets the installation token the same way as a service token, see
  [Git credentials](#git-credentials).
- Keep the server's clock synchronized (NTP): GitHub refuses the JWT when the clock is more than about a minute off.

Limits: GitHub gives apps no access to Projects boards owned by a personal account, so a board of a user account needs a
personal token (leave that account out of `AIWS_GITHUB_APP_INSTALLATIONS`). Creating a new repository from AIWS
(**Create and connect a new GitHub repository**) and downloading images attached on github.com still use the personal
token. The repository list (clone picker, bulk onboarding, discovery) uses the installations. In native execution mode agents run as the same operating system user as the service and could read the key file;
Docker execution keeps it out of the worker containers.

### Git credentials

The service runs Git itself: it fetches the base branch when a task starts, pushes task branches for pull requests,
deletes merged branches, runs fetch, pull and push from the Git panel, and clones repositories added with
[Clone from URL](Core-Concepts#clone-from-a-url). Over HTTPS, the [GitHub App](#github-app)'s installation token for
the repository's owner, else `AIWS_GITHUB_TOKEN` (the token configured for the service), authenticates these commands as
well, so a server or container needs no `gh` and no credential helper. Pushing needs **Contents** read/write on the
repository (classic PAT: `repo`).

- The token is handed to each Git command through an askpass helper and that command's environment only. It is never
  written to `.git/config`, the remote URL, the command line, the activity log or an error message, and Git's own
  credential helpers do not store it.
- It is given only to `https://github.com` remotes, never to another server, an SSH remote or a URL that names its own user.
- Where Git already has a credential helper for the URL in the system or global configuration (Git Credential
  Manager, `gh auth setup-git`, a configured `credential.helper`), Git keeps using it, so a desktop works as before. A
  helper in the repository's own `.git/config` is ignored, because an agent can write it (see
  [Security](Security#the-services-git-in-a-repository-an-agent-wrote-to)). `GH_TOKEN`, `GITHUB_TOKEN` and `gh auth token`
  are used for API calls only; without a GitHub App or `AIWS_GITHUB_TOKEN`, Git authenticates as it always does.
- The clone picker of the new project dialog, bulk onboarding (and `aiws control code-hosts repositories github`) list
  the repositories AIWS can clone, at most 2,000. With a [GitHub App](#github-app): the repositories of each of its
  installations (the accounts `AIWS_GITHUB_APP_INSTALLATIONS` allows), read with that installation's token, so an
  app-only server needs no personal token for it. Without an app: the repositories the token can reach (owned, as a
  collaborator and through organization membership). Each entry carries the repository's topics, its last push and
  whether it is archived.

### Bulk onboarding and `.aiws.yml`

[Bulk onboarding](Core-Concepts#add-many-repositories-at-once) adds many GitHub repositories as projects at once
(`aiws control projects onboard --host github --match 'acme/*'`); with **Connect**, each is connected to the Projects
board linked to it (a repository without one is added unconnected, with a warning). For
[opt-in discovery](Core-Concepts#opt-in-discovery), AIWS reads `.aiws.yml` from the default branch through the contents
API (`GET /repos/<owner>/<name>/contents/.aiws.yml`, with the installation token or the personal token) before
cloning, and re-reads it only after the repository's `pushed_at` changes. A topic (`--discovery-topic aiws`) is the
repository topic set on GitHub (About → Topics); it needs no API call per repository.

## Sign in with GitHub

A multi-user service without an identity provider can let people sign in with their GitHub account (see [Configuration](Configuration#sign-in)). It works whether or not the GitHub plugin's sync is turned on.

1. Create an OAuth app (GitHub → Settings → Developer settings → OAuth Apps, or the organization's settings) with the callback URL `<AIWS_CONTROL_PUBLIC_URL>/auth/callback/github`.
2. Start the service with `AIWS_AUTH_CODE_HOST=github`, `AIWS_GITHUB_OAUTH_CLIENT_ID`, `AIWS_GITHUB_OAUTH_CLIENT_SECRET`, `AIWS_CONTROL_PUBLIC_URL` and `AIWS_AUTH_ALLOWED`, for example `group:acme` for the members of the `acme` organization or `group:acme/platform` for one team.

The sign-in asks for `read:user`, `user:email` and `read:org` and uses PKCE. AIWS reads the user's id, login, name, verified primary email, organizations and teams, then revokes the token; the session does not keep GitHub access. People are matched by their GitHub user id, so renaming a login keeps the account. Someone who signs in with single sign-on links their GitHub account from the account menu (**Linked accounts → Link with GitHub**), which runs the same OAuth sign-in; see [Only linked users](#only-linked-users). An organization that restricts OAuth apps lists its membership only after an owner approves the app; until then `group:` entries for it do not match. The client secret is redacted from the journal like the GitHub token.

## What syncs

1. A local task without an issue gets one: the issue is created in the repository, added to the board and its status is set.
2. Issue cards on the board that belong to the connected repository become local tasks. Pull requests, draft issues, cards from other repositories and issues opened by someone without write access are skipped; the activity log names the issues that were left out.
3. Title, body and status are updated in both directions. Closing the issue makes the task done; marking the task done or cancelled closes the issue.
4. Per field, a local change made since the last sync wins. Fields you did not change locally are taken from GitHub.
5. Each issue body carries a hidden `<!-- aiws-task:... -->` marker, so a partly failed sync finds the same issue again instead of creating a duplicate.

Moving a card on GitHub does not stop a running process; the local active state of a run is kept.

### Change detection (polling)

By default AIWS finds changes on GitHub by polling: it asks GitHub, it is never called by GitHub, so no webhook, no
public address and no open port are needed. Where GitHub can reach the service, [webhooks](#webhooks) make it react
within seconds instead. Set the interval under **Settings → Git → GitHub** or from the command line; 0 (the default of
a new installation) turns automatic sync off, and **Sync** on the project still works.

```powershell
aiws control settings set --auto-sync-seconds 30   # 0 turns automatic sync off
aiws control code-hosts polling                    # what is watched, when it was last checked, the budget left
```

**One poll per organization.** Every interval AIWS sends one GraphQL query per account that owns connected
repositories (an organization or a user), however many repositories it has:

- An issue search for the account's issues updated since the previous poll. A new issue, an edited issue and a new
  comment all update their issue, so they are found here. While the account's connected repositories fit in one search
  (GitHub allows 256 characters), the search names them (`repo:acme/app repo:acme/api ...`); otherwise it covers the
  whole account (`user:acme`).
- The update time of every Projects board those projects use. A board whose time changed means a card moved, was added
  or was edited. When several connected repositories share that board, AIWS reads its cards to find whose cards changed
  (100 cards per request); a board of one repository needs no extra request.

Only projects connected in this AIWS whose repository changed run the full sync; issues of other repositories of the
organization are ignored. Local edits are pushed on the next interval as before. A new issue, a comment or a board move
is therefore picked up within one interval.

**Periodic full sync.** GitHub's search index can list an issue a little late, and some changes do not show in the
poll at all (a deleted issue, milestone edits, external blockers). Each search therefore repeats the two minutes
before the previous poll (an issue reported once is not reported again), and every project also runs a full sync once
every 15 minutes, each at its own moment of the period, so the syncs of many projects are spread out. At most 4
automatic syncs run at the same time.

**Restarts.** Where each organization's poll left off, and the projects a change was found for that have not
synchronized yet, are kept in the database, so a restarted service neither misses what happened while it was down nor
syncs everything again. A scope polled for the first time (a new organization, or after 7 days without polling) syncs
each of its projects once. The work item sync itself never imports an issue twice. The stored position holds times and
issue numbers only, never a token.

**Rate limits.** AIWS reads GitHub's rate limit headers on every response:

- **Settings → Git → GitHub** (and `aiws control code-hosts polling`) shows, per organization, the requests left for
  each budget (`graphql`, `core`), when it resets, the last poll and any wait.
- When GitHub refuses a request for a rate limit (`retry-after`, an exhausted budget, or a secondary limit), that
  organization's polls and automatic syncs pause until the time GitHub names (a minute for a secondary limit without a
  time), and nothing is sent with that credential and budget until then.
- When less than 10 % of a budget is left, the organization is polled four times less often and the periodic full
  syncs wait until the budget resets.
- A poll that fails for another reason is retried after 2, 4, 8... intervals, at most 15 minutes apart; the journal
  records a `github.poll.error` event when the error changes.
- Listing a repository's milestones, which every full sync does, uses a conditional request: an unchanged list is
  answered with 304 Not Modified, which does not count against the rate limit.

What it costs, measured with a fake GitHub API counting requests (`control-github-polling.test.ts`), for 100 connected
repositories with a board each, a 30 second interval and one hour without changes:

| | GraphQL | REST (charged) | REST 304 (free) | Total charged |
|---|---|---|---|---|
| One probe per project (AIWS before this change) | 14,400 | 3,600 | 0 | 18,000 |
| One poll per organization | 920 | 800 | 400 | 1,720 |

GitHub gives a personal token or a GitHub App installation 5,000 requests an hour per budget (GraphQL counts points,
1 per query here). Each change adds one full sync of the changed project (about five requests). AIWS's own writes
(for example the marker it adds to an imported issue) update the issue too, so they cause one more sync of that project.

Limits: the issue search and board times compare with GitHub's clock, so keep the service's clock correct (the
[GitHub App](#github-app) needs that anyway). Changes that the poll does not see arrive with the next periodic full
sync, at most 15 minutes later.

### Webhooks

When GitHub can reach the service from the internet, webhooks make AIWS react within seconds: GitHub calls AIWS when
something changes, and the projects connected to the changed repository synchronize on the next tick (every second).
A delivery only says *what* changed; the sync then reads GitHub itself, exactly as a poll would have made it. Polling
stays the safety net for deliveries that never arrive.

**1. Choose a secret.** A long random value, at least 16 characters (for example `openssl rand -hex 32`). Give it to
the service; it is never entered in Settings and never stored or logged:

| Variable | Value |
|---|---|
| `AIWS_GITHUB_WEBHOOK_SECRET_FILE` | Path of a file holding the secret, such as a Docker or Kubernetes secret mounted at `/run/secrets/github-webhook-secret`. Whitespace around it is ignored |
| `AIWS_GITHUB_WEBHOOK_SECRET` | Instead of the file: the secret itself. AIWS removes it from its environment once read, so agents and terminals never inherit it |

Without a secret the webhook endpoint does not exist. A secret that is too short, or a file that cannot be read,
refuses every delivery; **Settings → Git → GitHub** shows why.

**2. Turn webhooks on** under **Settings → Git → GitHub** (**Change detection mode**) or from the command line:

```powershell
aiws control settings set --auto-sync-seconds 30 --change-detection webhook
aiws control code-hosts polling    # the webhook address and the deliveries taken, refused and repeated
```

| Mode | Organization polls | Webhook deliveries |
|---|---|---|
| `polling` (default) | Every interval | Refused: the endpoint answers 404 |
| `webhook` | Every 5 minutes (or every interval, when that is longer), only to catch lost deliveries | Taken |
| `both` | Every interval | Taken |

Automatic sync must be on: with an interval of 0 the endpoint answers 404 too. The periodic full sync of every project
(every 15 minutes) runs in every mode. The mode applies to every code host that can receive webhooks; it is one setting
of the service, like the interval.

**3. Add the webhook on GitHub.** The address is `<public address of the service>/api/code-hosts/github/webhook`;
Settings and `aiws control code-hosts polling` show it, in full when `AIWS_CONTROL_PUBLIC_URL` is set.

- **GitHub App:** in the app's settings check **Active** under **Webhook**, enter the URL and the secret, and under
  **Permissions & events → Subscribe to events** choose **Issues**, **Issue comment**, **Pull request** and **Projects
  v2 item**. GitHub sends the app's installation events without a subscription.
- **Without an app:** add an organization webhook (organization **Settings → Webhooks**) or a repository webhook with
  content type `application/json`, the same secret, and **Let me select individual events**: Issues, Issue comments,
  Pull requests and, for an organization webhook, Projects v2 items.

GitHub sends a `ping` first; AIWS acknowledges it. **Recent Deliveries** on GitHub shows each delivery and AIWS's answer.

**What a delivery does.**

| Event | Effect |
|---|---|
| `issues`, `issue_comment`, `pull_request` | The projects connected to the repository synchronize. Repository names are compared case-insensitively |
| `projects_v2_item` | The projects connected to that board synchronize. AIWS looks the board up by its id once (one GraphQL request) and remembers it; when the lookup fails, every board of the organization counts as changed |
| `installation`, `installation_repositories` | The GitHub App's installation list is read again (a named installation gets a new token); projects of newly added repositories synchronize |
| Any other event, `ping` | Acknowledged and ignored |

A delivery for a repository no project of this service connects is acknowledged (so GitHub does not mark it failed)
and ignored. Who may start work is decided by the sync as always: a comment or issue from someone without write access
starts nothing, however it was reported.

**Answers.** `202 { ok, duplicate, projects }` for a delivery AIWS took (`duplicate: true` for one it already had,
`projects`: how many projects it flagged); `401` for a missing or wrong signature (always the same answer, whatever the
reason); `400` for a signed request that is not a delivery; `404` while webhooks are off; `413` for a body over 1 MiB.

**Exposing the endpoint.** Put the service behind HTTPS (a reverse proxy, an Ingress or a tunnel). The endpoint itself
needs no token, but the rest of the API does: never expose a service that has neither a control token nor
[sign-in](Security#sign-in-multi-user-mode), such as a desktop service on loopback. Where the rest of the API should stay
internal, forward only `POST /api/code-hosts/github/webhook`; a Kubernetes Ingress can route just this path. A service
listening on loopback behind a proxy must accept the public host name in `Host`: list it in
`AIWS_CONTROL_ALLOWED_HOSTS`. GitHub publishes the addresses its webhooks come from (`hooks` in
`https://api.github.com/meta`), should you want to limit them in a firewall.

**Limits.**

- AIWS remembers the ids of the last 10,000 deliveries in memory. A delivery replayed after a restart makes the project
  synchronize once more, which changes nothing.
- GitHub sends no webhooks for Projects boards owned by a user (only organization boards); card moves there are found
  by the fallback poll or the periodic full sync.
- The counts in Settings start at zero when the service starts.
- A GitHub App has one webhook URL. When several control centers share one app, see
  [Several control centers](#several-control-centers).

### Status mapping

| AIWS status | Board option |
|---|---|
| backlog | Backlog |
| ready | Ready |
| running | In progress |
| waiting | Waiting |
| paused | Paused |
| review | In review |
| completing | Completing |
| done | Done |
| failed | Failed |
| cancelled | Cancelled |

Standard boards with Todo / In Progress / Done work through fallback names, but several AIWS statuses then share a column. For a custom mapping:

```powershell
aiws control projects connect project_ID --repository my-org/my-repo --owner my-org --owner-type organization --number 12 --statuses '{"backlog":"Todo","ready":"Ready","running":"In Progress","review":"In Review","done":"Done"}'
```

`owner` and `number` identify the board: `https://github.com/orgs/my-org/projects/12` is organization `my-org`, number `12`.

### Labels

Labels are defined per project in **Project settings** and follow GitHub's rules (name up to 50 characters, six-digit hex color, description up to 100 characters).

- When connecting, you can import the repository's labels into the project (on by default) and export the project's labels to the repository.
- Later, import updates color and description of labels with the same name; export creates missing repository labels and never deletes labels that exist only on GitHub.
- During sync, task labels and issue labels follow each other in both directions.

A label restricts agent selection only if an agent declares it as a capability.

### Milestones

Project milestones mirror repository milestones: title, optional due date, description, open or closed. Every sync matches them both ways by title, creates missing ones on either side and applies the same "local change wins per field" rule. A task's milestone follows the issue's milestone. Disconnecting keeps the milestones locally.

```bash
aiws control milestones create project_ID 'v1.0' --due 2026-12-31 --current
aiws control milestones assign project_ID milestone_ID task_A,task_B
```

## Manage from GitHub

While the desktop app is running on your computer, you can run the project from GitHub. Agents still work on that computer.

![The agent's answer on the issue](https://raw.githubusercontent.com/demirmusa/ai-agent-workspace/main/media/screenshots/github-answer.jpg)

| On GitHub you | AIWS does |
|---|---|
| Open an issue | Adds it to the board as a Backlog task (as a **Ready** one when the project starts new issues automatically, see below) |
| Open an issue containing `/ai` in title or body | Makes it **Ready**; it runs when a slot is free |
| Move a card to Ready | Starts the task |
| Comment while the agent is waiting on a question | Uses the comment as the answer; the agent continues |
| Comment with `/ai` and a request | Sends it to the task: queued if running, resumes the same session if finished, makes the task Ready if it never ran |

What comes back:

- When a run of a linked task finishes, the result is posted as an issue comment: the agent's final answer left with `aiws control reply` (or `aiws control complete --reply`), otherwise its last message.
- Questions asked with `aiws control ask` are posted on the issue too. Images attached with `--image` are committed to the `aiws-attachments` branch and shown in the comment. Your reply comment goes to the agent word for word, so you can answer with new instructions as well as yes or no. Native CLI dialogs of terminal runs (for example a permission menu) are posted with their numbered options: reply with a number to pick one, or with any other text to dismiss the dialog and type that text into the agent's terminal.
- Accepted comments get a 👀 reaction. Requests that cannot start get 😕 and an explanatory comment.

**Who is allowed.** Only the repository owner, organization members and collaborators can open work, answer questions or trigger the AI. Other comments are ignored and logged. An issue opened by anyone else never becomes a task, even when it is on the board, and if a task is linked to such an issue its title and body are not read: the task keeps its local text. To have an agent work on an outsider's report, create a task or an issue of your own for it. AIWS's own comments carry a hidden marker and are never read as requests. Issues and comments from before the connection are not processed.

**Start new issues automatically.** In **Project settings → Git → GitHub**, under the connection form, turn on **Start new issues automatically** to have every new issue start without `/ai`; with **Only those with this label** filled in, only new issues carrying that label (in any case) start. From the command line:

```bash
aiws control projects update project_ID --auto-start-work-items true --auto-start-label ai-ready
aiws control projects update project_ID --auto-start-label none          # every new issue
aiws control projects update project_ID --auto-start-work-items false
```

The same rules as for `/ai` apply: only issues opened after the connection by the owner, members or collaborators start, also when a board workflow added them to the board first; issues from before the connection, issues already imported and issues by anyone else never start. A started issue becomes a **Ready** task, so its dependencies, the project's and the global agent limits and the queue order decide when it runs, and the next sync moves its card to Ready. Only an issue that arrives in Backlog starts: one whose card is already in another column (such as Done) keeps that status. The journal records each start as a `github.intake` event with the reason (`trigger`, `label` or `automatic`).

### Only linked users

On a multi-user service, a project can let only people whose GitHub account is linked to their AIWS user start work from GitHub. Turn on **Only users with a linked GitHub account and permission in this project** in **Project settings → Git → GitHub** (under the connection form), or:

```bash
aiws control projects update project_ID --linked-users-only true
aiws control users link ada@example.com github ada-gh       # a system administrator links someone's account
aiws control users unlink ada@example.com github
```

With the option on, a new issue (with `/ai` or **Start new issues automatically**), a request with `/ai` and an answer to an agent's question count only when the GitHub account is linked to an AIWS user whose role in the project's team allows it: member or higher (a viewer may not). Anyone else with write access gets 😕 and a comment that names only their login and says they are not allowed to start work (or answer) in this project; the reason, with the AIWS user and role, is in the journal and the audit log, not on the possibly public issue. A new issue of theirs stays in Backlog for someone allowed to start. The write-access rule still applies first. People link their own account from the account menu (**Linked accounts → Link with GitHub**, the GitHub OAuth app of [Sign in with GitHub](#sign-in-with-github) is needed); such an account also signs them in. A system administrator can link one by login; that one only names the person on triggers and never signs in. The lookup by login reads public account data with the [GitHub App](#github-app)'s installation token of any account the app acts for, else with the token order above; without either it fails with a message that says so. AIWS keeps the GitHub user id, so a renamed login stays linked. See [Security](Security#linked-code-host-accounts).

Whether or not the option is on, the journal names who asked: `github.request`, `github.answer` and `github.intake` events and the audit log record the linked AIWS user (or the GitHub login when nobody linked the account), and the run a request or a new issue starts carries it (`triggeredBy`, shown in its `started` event as "Requested by …").

**Running in the background.** Closing the desktop window sends the app to the system tray; polling and agents continue. The tray menu can start the app hidden at login. Quit from the tray to stop everything, including running agents.

**Trigger word.** Change `/ai` under **Settings → GitHub AI trigger** or with `aiws control settings set --agent-trigger /ai`. A trigger of the form `@name` can notify a real GitHub user with that name, which is why the default is `/ai`.

## Pull requests and automatic merge

With the pull request merge method, AIWS pushes the task branch and opens a pull request linked to the task. Automatic merge can be set per project and overridden per task.

A pull request is merged only if it carries the task's marker or linked issue, comes from the same repository, targets the configured main branch, is open and not a draft, and its HEAD is the one AIWS recorded. Branch protection, required checks and reviews are not bypassed; when they are still pending and the repository supports it, GitHub's own auto-merge is enabled.

```powershell
aiws control projects update project_ID --auto-merge true
aiws control tasks update task_ID --pull-request 42 --head-sha EXPECTED_SHA --auto-merge true
```

Details: [Git, Worktrees and Merging](Git-Worktrees-and-Merging).

## Several control centers

Several control centers (for example one per team, see [Kubernetes Deployment](Kubernetes-Deployment#per-team-mode))
can watch the same GitHub organization. With **repository claims** on, each repository is worked on by exactly one of
them: the one that **claims** it. The others ignore it, so two control centers never take the same issue.

**Turning claims on.** Claims are off by default: a control center then reads and writes no claim, sends no extra
GitHub request, and works on every connected repository, as a single control center (the desktop app) always does. Its
token needs no permission for repository variables. Turn claims on in every control center that shares repositories
with another one. Only a system administrator can, and the audit log records it as a settings change:

- **Settings → Git → GitHub → Repository claims (several control centers)**,
- `aiws control settings set --controller-claims on` (`off` turns them off), or `PATCH /api/settings` with
  `{"controllerClaims": true}`,
- or the environment variable `AIWS_CONTROLLER_CLAIMS=on` (or `off`), which sets the setting at every start. The Helm
  chart sets it to `on` in per-team mode ([Kubernetes Deployment](Kubernetes-Deployment#several-controllers)).

When claims are turned on, the connected projects are claimed in the background at once, and every rule below applies.
If the token cannot write repository variables, the check fails with a message naming the missing permission (below),
and the projects start no runs until it is granted. Turning claims off again stops all of it at once; claims this
control center holds stay on GitHub, so another control center sees them until it takes the repository over or the
variable is deleted.

**The claim.** Each control center has an id: `AIWS_CONTROLLER_ID` when it is set (letters, digits and `. _ : @ / -`,
at most 100 characters; the Helm chart sets it from `controllerId`), otherwise one generated at first start
(`<host name>-<8 hex digits>`) and kept in the data folder. When a project connects to a repository, AIWS writes this id
to the repository's Actions variable `AIWS_CONTROLLER` (**Settings → Secrets and variables → Actions → Variables** on
GitHub shows it). GitHub creates a variable only once: when two control centers claim the same repository at the same
moment, one creation succeeds and the other is told the variable exists, so exactly one of them wins, and the claim
outlives restarts of both. Reading the claim is a conditional request: an unchanged claim costs no rate limit.

- **Connect** (**Connect** in the project settings, `aiws control projects connect`) claims the repository before it
  links a board or changes anything else; a repository another control center claims is refused with its id.
- A connection saved by hand (the connection form, `projects connect --repository`, a project created with a
  connection) is claimed in the background right after it is saved. Until this control center has seen itself hold the
  claim, the project starts no run and posts no comment: a start is refused with the reason ("being checked", "has not
  been checked yet", or the host's error) and a ready task waits in the queue and starts once the claim is recorded.
- **After an upgrade, or when claims are turned on.** Projects connected without a claim record are claimed
  automatically when claims are turned on, when the service starts and when the GitHub plugin is turned on; no manual
  step is needed. A project whose check failed (for example a missing permission, below) stays refused until a
  **Sync** or `aiws control projects claim project_ID` succeeds. With claims off (the default) an upgrade changes
  nothing.
- Every sync and **Download all issues** read the claim first. A project whose repository another control center
  claims does not sync, is left out of the organization poll, ignores webhook deliveries, starts no run and posts no
  comment. The project settings show the owner under **Connection status → Owning control center**, and the journal
  records `github.claim` (claimed), `github.claim.refused`, `github.claim.released` and `github.claim.error` events.
- **Take over.** A system administrator can move a repository to this control center: **Take over repository** in the
  connection status card, `aiws control projects claim project_ID --take-over`, or `connect --take-over`. The audit log
  records it as `project.claim.taken-over`. The previous owner stops at its next sync or manual **Sync**; runs it
  already started go on until they end, so stop them there first when that matters.
- **Release.** Removing the connection, connecting the project to another repository or deleting the project deletes
  the variable, but only while it still holds this control center's id. A claim that was taken over is left alone.
- `aiws control projects claim project_ID` reads the claim again (and claims a free repository); use it after the
  other control center released a repository, since a refused project is not re-checked on its own.

With claims on, the token needs to write repository variables: a GitHub App the **Variables** repository permission
(read and write), a classic token `repo`, a fine-grained token **Variables** read and write. A collaborator without
admin rights on the repository cannot write them either; leave claims off for such a single control center. Without the
permission the claim check fails with a
message saying so (in the journal as `github.claim.error` and on every refused start), and the project syncs no
issues and starts no run until the permission is granted and the project is synced again. An existing app asks the organization
to approve the new permission: on the app's installation page choose **Review request**.

**One control center, or one per team.**

| | One control center | One per team |
|---|---|---|
| Repository claims | Off (default), nothing to set | On in every control center (Helm per-team mode does it) |
| Who works on what | Every connected repository | Only the repositories it claimed |
| Controller id | Generated, nothing to set | Set `AIWS_CONTROLLER_ID` (or Helm `controllerId`) per team, so the owner is readable on GitHub |
| GitHub App | One app, installed on the organization | One app, shared: every control center gets the same App ID and private key |
| Change detection | Polling, or the app's webhook | Polling, or one organization webhook per team (below) |

**Sharing one GitHub App.** Every control center can use the same app (same `AIWS_GITHUB_APP_ID` and private key);
each mints its own installation tokens, and they share the installation's rate limit (5,000 requests an hour, more
for large organizations). Polling needs nothing else: each control center polls only the repositories it claimed.
A GitHub App has a single webhook URL, so it can call only one control center. With several:

- leave the app's webhook inactive and use polling, or
- add one **organization webhook** per control center (organization **Settings → Webhooks**, events as in
  [Webhooks](#webhooks)), each with that control center's own address and secret. Every control center receives every
  delivery of the organization and acts only on the repositories it claimed; the rest are acknowledged and ignored.
  In Kubernetes each team's Ingress can give its control center its own public path
  ([Kubernetes Deployment](Kubernetes-Deployment#webhook-endpoint)).

Limits:

- The claim coordinates control centers; it is not access control. Anyone with write or admin access to the
  repository can edit or delete the `AIWS_CONTROLLER` variable on GitHub (settings or API), and a control center then
  follows what it reads at its next check. Agent runs never receive the token AIWS uses for it: Git credentials go only
  to the one Git command that needs them ([Git credentials](#git-credentials)).
- One control center with several GitHub App installations has no mapping from teams to installations: a team
  administrator who connects a project (or creates its board or repository) can name an organization of any
  installation the control center has, and AIWS uses that installation's token for it. The supported model is one
  company per control center, that is one GitHub organization and one installation; a team-to-installation mapping is
  planned follow-up work.
- A claim taken over while the previous owner is offline is noticed by that control center at its next sync.
- A code host other than GitHub that records no claims is not protected, so connect each of its repositories to one
  control center only. The same holds for a control center with claims off: it neither claims nor respects claims.
- Copying a data folder copies the generated id too: set `AIWS_CONTROLLER_ID` on the copy.

## Not synced, and other limits

- Assignees, custom Project fields and card order are not synced.
- Deleting a linked task does not delete or close the issue. The issue goes on an ignore list so it is not imported again; changing or re-creating the connection resets that list.
- Removing the connection keeps local tasks and deletes nothing on GitHub.
- **Download all issues** in the project settings imports every issue of the repository that an owner, member or collaborator opened as tasks without needing a board, and writes nothing to GitHub.
- With repository claims on, two control centers never work on the same repository: the one that claimed it does, see [Several control centers](#several-control-centers). With claims off (the default) do not connect one repository to two control centers. Two projects of the same control center connected to one repository are not prevented.
- If the repository also uses the [GitHub Actions Runner](GitHub-Actions-Runner), update it (`aiws sync`, then `aiws up`) before connecting, so the runner skips issues owned by the control center.

## Related pages

- [Git, Worktrees and Merging](Git-Worktrees-and-Merging)
- [Board and Tasks](Board-and-Tasks)
- [GitHub Actions Runner](GitHub-Actions-Runner)
- [Security](Security)
- [CLI Reference](CLI-Reference)
- [Troubleshooting](Troubleshooting)

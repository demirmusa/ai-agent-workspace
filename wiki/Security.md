AI Agent Workspace runs coding agents with real access to your files, your shell and your provider accounts. This page explains what is trusted, what the built-in protections cover and which risks remain yours to manage.

## Trust boundaries

| Boundary | Trusted | Not trusted |
|---|---|---|
| Control service | The operator holding the token, people signed in through the configured identity provider or code host (multi-user mode), the service process, server code of installed plugins | Other websites (through your browser), agent output, task and issue content, provider transcripts |
| Identity provider | The configured OpenID Connect provider or code host OAuth app, for who a person is | Everything else the browser brings back to the callback (it is checked: state, PKCE, ID token signature and claims) |
| Agent run | The provider CLI you selected | Repository content, prompt injection |
| Desktop app | The main process and the origin of the service it shows: its own, or a [saved connection](Installation#connect-the-desktop-app-to-another-service) the person chose in a native dialog | Other origins, subframes, webviews |
| Actions runner | The scripts shipped in `/opt/aiws/bin`, workflows on the default branch | Issue and PR comments, fork PRs, the agent container |

## Control center

The service listens on `127.0.0.1` by default. The desktop app starts its own service on a free loopback port.

| Threat | Control |
|---|---|
| Remote access without authorization | Listening on a non-loopback address requires `AIWS_CONTROL_TOKEN` or [sign-in](#sign-in-multi-user-mode); the server will not start without one of them. Tokens are compared in constant time |
| Guessing a token | Every token the service checks itself (the control token and API tokens as a bearer or `?token=`, the first-run and break-glass tokens on the sign-in page) counts wrong attempts per client: its address, or for IPv6 its /64 network, so rotating addresses within one network gives no new guesses. After ten wrong tokens in fifteen minutes the client gets 429 with `Retry-After` for a minute, before its token is compared; every further wrong token doubles the wait, up to fifteen minutes, until the client has been quiet for fifteen minutes. A request without a token does not count. A request straight from this computer (a loopback address and no forwarding header: the desktop app, the local CLI, `kubectl port-forward`) is counted but never refused; a service in a container sees the host's requests from its network instead, see [Docker Deployment](Docker-Deployment#security). See [Exposing the service](#exposing-the-service) for proxies |
| Unnoticed guessing | Wrong tokens write `auth.token-failed` records (the address and where the token was sent, never the token) to the [audit log](#audit-log), at most ten per client in fifteen minutes, and `auth.token-blocked` when a client is refused. All clients together write at most 100 of these records in fifteen minutes; the next wrong token writes one `auth.token-flood` record saying until when wrong tokens are still counted and refused but not recorded. Refused requests write nothing, so a flood cannot fill the log |
| DNS rebinding | On loopback the `Host` header must be a known name (a loopback name, the listen address, the host of `AIWS_CONTROL_PUBLIC_URL` or of `AIWS_CONTROL_AGENT_URL`) or listed in `AIWS_CONTROL_ALLOWED_HOSTS`. A request forwarded by the separate UI server (it carries the shared proxy secret) was checked by that server's own guard |
| Cross-site requests | `Origin` must match the host; `Sec-Fetch-Site` must be `same-origin` or `none`, for reads too |
| Forged code host webhooks | `POST /api/code-hosts/<host>/webhook` is the only API route that needs no session, token or CSRF header (declared `public` in `http/routes/permissions.ts`). It exists only while the host's plugin has a webhook secret and webhooks are on. The plugin verifies the signature over the raw body (GitHub: HMAC-SHA256 in `X-Hub-Signature-256`, compared in constant time) before anything parses it; a missing or wrong signature gets the same `401`. Verified deliveries are deduplicated by their delivery id (the last 10,000), so a replay changes nothing. A delivery only makes the projects of a connected repository synchronize sooner: the sync reads the host itself and applies its usual trust rules. See [Webhooks](GitHub-Integration#webhooks) |
| Token leaking through URLs or logs | The token travels in the `Authorization` header (`?token=` only for `/api/events` and `/api/voice`). The UI keeps it in the tab's `sessionStorage`. Control, run, API and GitHub tokens, sign-in secrets and provider credentials are redacted in events, task messages and GitHub comments. Error log lines leave out the values of `code`, `state` and `token` parameters |
| A worker controlling other runs or projects | Docker workers receive a run token instead of the control token; see [Run tokens](#run-tokens) |
| Framing and foreign scripts | `X-Frame-Options: DENY` and a strict Content Security Policy (`script-src 'self'`, `connect-src 'self'`, `frame-ancestors 'none'`) |
| Memory exhaustion | 2 MiB JSON bodies, 1 MiB webhook bodies, upload cap, early `Content-Length` rejection, slow SSE clients are dropped |
| Path traversal | Static files, plugin files and project files are checked against their root; `..` and escaping symlinks are rejected. A project path outside its root is refused before it is touched, so a request cannot probe other folders or make the computer contact a network share |
| A click that starts a file an agent wrote | "Open with the default program" never starts a program, installer, shortcut or host script (`.exe`, `.bat`, `.cmd`, `.lnk`, `.hta`, `.vbs` and similar; `.js` while Windows Script Host is its default program): the file is shown in the file manager instead. A network or device path recorded in a transcript is never opened |
| Data files read by other users | Data directory `0700`; `control.db`, `settings.json` and the lock `0600` |
| Renderer gaining privileges (Electron) | `sandbox`, `contextIsolation`, no Node integration, navigation limited to the service origin, IPC only from the main frame |

## Sign-in (multi-user mode)

By default the service has no user accounts: the desktop app and the local CLI use it on loopback without a credential, and a remote service uses one shared `AIWS_CONTROL_TOKEN`. Setting a sign-in method turns on **multi-user mode**: people sign in in the browser with their own account and get a server-side session. Configuration: [Configuration](Configuration#sign-in).

| Method | How it works |
|---|---|
| OpenID Connect | Any provider with a discovery document: Microsoft Entra ID, Google, Okta, Keycloak, Dex and others (`AIWS_AUTH_OIDC_*`). Authorization code flow with S256 PKCE, `state` and `nonce`. AIWS only calls the provider (discovery, JWKS, token endpoint); the provider never calls AIWS |
| Code host | The sign-in of a code host plugin, for installations without an identity provider (`AIWS_AUTH_CODE_HOST=github` with a GitHub OAuth app). Same flow, state and PKCE; the plugin turns the code into the user, with organizations and teams as groups |

| Threat | Control |
|---|---|
| Forged or replayed callback (login CSRF) | `state` is random, kept by the service for ten minutes and used once, and must equal the HttpOnly `aiws-login` cookie of the browser that started the sign-in |
| Stolen authorization code | PKCE (S256): the code is useless without the verifier, which never leaves the service. The client secret travels only to the token endpoint (`client_secret_basic`) |
| Forged ID token | The signature is checked against the provider's JWKS (RSA, RSA-PSS, EC, EdDSA; `none` and HMAC are refused; the JWKS is read again at most once a minute for an unknown key). `iss` must be the configured issuer, `aud` must contain the client id (and `azp` be it when present), `exp`, `iat` and `nbf` are checked with two minutes of clock skew, and `nonce` must be this sign-in's. The discovery document must name the configured issuer; its endpoints must use https (http only on loopback, for test providers) |
| Anyone with an account at the provider | Only people `AIWS_AUTH_ALLOWED` lets in may sign in: `email:` and `domain:` entries count only for emails the provider verified (`email_verified`; GitHub's verified primary email), `group:` entries match IdP group claims or code host organizations (`acme`) and teams (`acme/devs`). The service refuses to start without the setting; `*` lets in everyone the provider authenticates |
| Stolen session | The session id is 32 random bytes in an HttpOnly, `SameSite=Lax` cookie, `Secure` and `__Host-` prefixed when `AIWS_CONTROL_PUBLIC_URL` is https. `auth.json` (0600) keeps only its SHA-256 digest. Sessions end after `AIWS_AUTH_IDLE_MINUTES` without use (default 120) and after `AIWS_AUTH_SESSION_HOURS` in any case (default 12), and on sign-out |
| Cross-site requests with the cookie | Besides the `Origin` and `Sec-Fetch-Site` checks, every state-changing request (anything but GET and HEAD) of a session must carry the session's CSRF token in `X-AIWS-CSRF`; the UI reads it from `/api/auth/session` |
| Tokens in URLs and logs | The provider's code and state appear only in the callback URL, which answers with a redirect; log lines leave them out, and the journal records only who signed in or why a sign-in failed. A code host's user token is used to read the profile and then revoked |
| Guessing the first-run or break-glass token | Both are compared in constant time and count against the client's address like every other token; see [Guessing a token](#control-center) |

**First administrator.** Until someone is an administrator, the service needs a first-run **bootstrap token**: `AIWS_AUTH_BOOTSTRAP_TOKEN`, or a random one it writes to `<data dir>/auth-bootstrap-token` (0600; `aiws control serve` prints the path, never the token). Entering it in the sign-in dialog starts a sign-in whose person becomes the administrator, even if `AIWS_AUTH_ALLOWED` does not name them; then the token stops working and the file is deleted. An administrator may always sign in again.

**Break-glass access.** `AIWS_AUTH_BREAK_GLASS_TOKEN` (32 characters or more) opens an administrator session for at most one hour (15 minutes idle) when the identity provider is unreachable. Every use writes an `auth.break-glass` record to the [audit log](#audit-log). Keep the token offline and rotate it after use.

**The control token in multi-user mode.** `AIWS_CONTROL_TOKEN` keeps working as a bearer for the CLI and native agents. People connect the CLI and the desktop app with their own [personal API token](#api-tokens) instead. Without one, the service makes a random token for its own agents and terminals at each start, so nothing reaches the API without signing in. Sign-in secrets (`AIWS_AUTH_OIDC_CLIENT_SECRET`, `AIWS_AUTH_BOOTSTRAP_TOKEN`, `AIWS_AUTH_BREAK_GLASS_TOKEN`) are not passed to agents.

**What a signed-in person may do.** Their role in the team that owns a project decides what they see and do there, and only system administrators change the service itself; see [Permissions](#permissions). Restrict sign-in with `AIWS_AUTH_ALLOWED` as well: everyone who signs in gets the role for everyone of each team that has one (the `Default` team gives `member`).

Single sign-on: signing out ends the AIWS session only, not the session at the identity provider, so the next sign-in may not ask for a password.

### Users, teams and roles

A multi-user service keeps its people and teams in `auth.json`. Single-user mode has neither.

| Role | Who | May |
|---|---|---|
| System administrator | The first administrator (bootstrap token), the break-glass session, the control token (CLI), and people an administrator makes one | Everything: create and delete teams, make or remove system administrators, remove people, move projects between teams, and everything a team admin may do in every team |
| Team admin | A team role | Everything a member may do, plus the projects' settings; change the team's name, description, role for everyone (not to team admin), group mappings and members (not its agent limit); list people to add them |
| Member | A team role | Work in the team's projects: tasks, runs, answers, Git, terminals, run scripts and files |
| Viewer | A team role | Read the team's projects, their tasks, runs, journal, history, changes and files |

**Where a person's team role comes from.** The highest of these counts:

- **Added by hand** by an administrator, with a role.
- **Group mappings** of the team: `<sign-in method> + <group> → <role>`. The method is `oidc` or the code host id (such as `github`); the group is an IdP group claim (`AIWS_AUTH_OIDC_GROUPS_CLAIM`) or a code host organization (`acme`) or team (`acme/devs`). A mapping belongs to one method, so a GitHub team does not match an IdP group of the same name. Mappings are matched against the groups the person's sign-in reported last time: a new or changed mapping applies at once, and someone who leaves the group at the provider leaves the team at their next sign-in. Members added by hand stay.
- **The role for everyone** of the team: every person who signs in has at least that role.

**One team needs no setup.** The `Default` team cannot be deleted, owns every project without another team (also the general workspace) and gives everyone the member role. Rename it, change its role for everyone, or add more teams when you need them. A team that owns projects cannot be deleted until its projects move to another team.

**Safeguards.** Only system administrators and the admins of a team change it, also through the API; requests from the browser still need the CSRF token. Only a system administrator may make everyone an admin of a team (role for everyone `admin`) or change a team's [agent limit](Configuration#concurrency-limits), which shares the service between teams. A team admin sees every person's name and login to add them, but emails, sign-in groups and memberships only of the teams they manage. There is always at least one system administrator, and nobody can remove their own account. Removing a person ends their sessions and their memberships added by hand; if `AIWS_AUTH_ALLOWED` still lets them in, signing in creates a new account. Every change writes an [audit log](#audit-log) record: `team.created`, `team.changed`, `team.deleted`, `team.member`, `user.admin`, `user.removed`, `project.team` and the [credential events](#team-provider-credentials).

Manage them in the app (account menu → **Users and teams**, shown to system administrators and team admins), with [`aiws control users` and `aiws control teams`](CLI-Reference#users-and-teams) or through the [HTTP API](HTTP-API#users-and-teams).

### Linked code host accounts

A person's account on a code host (such as GitHub) can be linked to their AIWS user. Issues, work items and comments of a linked account then act as that person: the journal, the audit log and the run they start name them, and a project can let only linked people with the right role start work from the host.

| How | Who | How it is proven |
|---|---|---|
| Signing in with the code host (`AIWS_AUTH_CODE_HOST`) | Everyone who signs in that way | The account is the sign-in itself |
| Account menu → **Linked accounts** → **Link with GitHub** | The signed-in person, for themselves | The code host's own sign-in (same flow, `state` and PKCE as signing in); starting it needs the session's CSRF token, its callback must come back to the session that started it (with the login cookie of the same browser), and it adds the account to that person without opening a new session |
| Users and teams → **Linked accounts**, `aiws control users link <user> <host> <login>`, `PUT /api/users/:user/accounts/:host` | System administrators only | Not proven: the host looks the login up (`users` capability) and the record says which administrator linked it (`linkedBy`). Such an account is for triggers only, see below |

- **Stable ids, not logins.** AIWS keeps the host's account id (GitHub's numeric user id), never only the login: a login can be renamed and then taken by someone else. Triggers are mapped by that id.
- **One account, one person.** An account already linked to someone else is refused until it is unlinked there; a person has at most one account per host.
- **Only a proven account signs in.** An account the person proved (signed in with it, or linked it themselves through the host's sign-in) is one of their sign-in identities: if the code host is a sign-in method, signing in with it opens that person's session (`AIWS_AUTH_ALLOWED` still applies). An account an administrator linked is for code host triggers only: nobody proved it is the person's, and a mistyped, renamed or re-registered login must not open their account. Signing in with it is refused (`not-allowed`, the audit log says why), it never becomes a second person, and the administrator exemption from `AIWS_AUTH_ALLOWED` does not apply through it. When the person later links the same account themselves, it becomes a sign-in identity; an administrator linking a proven account again does not take that away.
- **Unlinking.** The person or a system administrator unlinks it (account menu, `aiws control users unlink`, `DELETE /api/users/:user/accounts/:host`); a person's last way to sign in cannot be unlinked, so an account is never left without one.
- Every link and unlink writes an [audit log](#audit-log) record: `user.account.linked` and `user.account.unlinked`.

### Permissions

Every API request passes one permission check (`src/control-server/auth/permissions.ts`) before its route runs. Each route declares what it needs in `src/control-server/http/routes/permissions.ts`; a route without a declaration is refused for everyone, and a test that lists every route fails until it has one. Without sign-in, the local user and the control token may do everything, exactly as before.

| Permission | Who may | Routes, for example |
|---|---|---|
| `view` | Viewers and higher of the project's team | The project, its tasks, runs, questions, journal, history, changes, branches, Git panel, files and workflows (reading); a workflow shared by every project is read by everyone signed in |
| `run` | Members and higher | Create, change, run, stop, archive, fork and delete tasks; messages; schedules; milestones; planning and drafting; sync; provider sessions |
| `answer` | Members and higher | Answer an agent's question or approval |
| `merge` | Members and higher | Merge, delete and other Git commands of the Git panel; revert or stage changed files |
| `terminal` | Members and higher | Project terminals, run scripts, writing and creating files |
| `manage` | Team admins | The project's settings (a different repository folder, or a worker image that is neither the global one nor on the global **images projects may use** list, needs a system administrator; see [Worker image and resources](Configuration#worker-image-and-resources)), labels, code host connection |
| `directory` | System administrators and team admins (the route checks which team) | Users and teams, [team provider credentials](#team-provider-credentials) and team usage |
| `system` | System administrators | Global settings, providers and their accounts, plugins and plugin routes, agents, skills and workflows, adding, ordering and removing projects, folder browsing, live sessions, metrics, the workers list (`GET /api/system/workers`), turning repository claims on or off (`controllerClaims`, audited as `settings.changed`), taking a repository over from another control center (`takeOver`, audited as `project.claim.taken-over`) |
| `signed-in` | Everyone signed in | Lists such as `/api/state`, `/api/projects` and `/api/tasks`, which show only the projects the person sees |

**What a person sees.** `/api/state` and the event stream (`/api/events`) hold only the projects of the person's teams, with their tasks, runs, questions, journal entries, planner messages, schedules and workflows, and only the terminal output, file and planning events of those projects. Service-wide journal entries (sign-ins, team changes) are for system administrators. A record of a project the person does not see is not found (404); an action their role does not allow is forbidden (403). The state of such a person carries `access`: their role in each project and the role each action needs, so the app hides or disables what would be refused.

**Changes while connected.** At every state broadcast the service checks each event stream again: a stream whose session ended is closed, and one whose access changed (a new role, a project moved to another team) is closed so that the browser reconnects with what the person now sees.

**Unsaved task forms** are kept per person.

### Team provider credentials

A team can keep its own provider credentials (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `COPILOT_GITHUB_TOKEN`, `OPENCODE_API_KEY`: the variables the providers declare). Every provider turn of a project of the team (task runs, planning, drafting, the queue organizer) uses them. Owner: `src/control-server/auth/provider-credentials.ts`.

| Topic | Behavior |
|---|---|
| Who | The team's admins set, replace and remove its keys and read its usage. Only a system administrator decides whether a team may also use the installation's keys (the service's environment). Members and viewers see neither. An API token needs the `admin` scope |
| Write-only | A value is sent once and never returned: the app, the CLI and the API show only whether a variable is set, its last four characters (values of 12 characters or more), who set it and when |
| At rest | `auth.json` (`0600`) holds each value encrypted with AES-256-GCM, bound to its team and variable, so a value copied into another team does not open. The key is `provider-credentials.key` in the data directory (`0600`, created on first start) or derived from `AIWS_CONTROL_CREDENTIALS_KEY` (32 characters or more). Back the key up with `auth.json`: with another key the values cannot be decrypted, and the team's runs fail with a message to set them again instead of falling back to the installation's keys |
| Which key a run gets | For each provider: the team's own keys when it has one of that provider's variables; otherwise the installation's when the team may use them; otherwise none. A run gets nothing of another team: every provider variable and the credential key are removed from its environment first. The run records the team and the source (`team`, `installation`, `none`), never a value. Moving a project to another team changes the keys of its next turn |
| Native | The values are in the agent process's environment only |
| Docker | The values reach `docker run` through its process environment and the container by name (`--env NAME`), never in the command line. `docker inspect` of the container shows them to whoever can use the Docker socket |
| Kubernetes | The team's values are keys of the run's own Secret (`<job>-token`, deleted with the Job), read through `secretKeyRef`; the installation's come from the operator's provider Secret only for providers the team may take from the installation. Only the run token is mounted as a file |
| Redaction | Every team's values are redacted from events, task messages and run output like the other secrets |
| Audit | `team.credential.set`, `team.credential.removed` and `team.credential.policy` [audit log](#audit-log) records with `teamId`, the variable, the providers and `by`/`via` (who, through which token), never the value |
| Usage | `GET /api/teams/:team/usage` (and `aiws control teams usage`) sums the team's runs, tokens and reported cost by provider and by the source of their keys; a run counts for the team whose keys it used |

Without sign-in there are no teams: the service's environment is the only source, as before.

### API tokens

On a multi-user service the CLI and the desktop app connect with a **personal API token**, and automation (CI jobs, scripts) with a **service token**. Single-user mode has no API tokens; it keeps `AIWS_CONTROL_TOKEN`. One owner creates, lists, revokes and verifies them: `src/control-server/auth/api-tokens.ts`; `Authentication` checks them next to the control token, and the [permission check](#permissions) applies to them like to anyone else.

| Property | Detail |
|---|---|
| Random and recognisable | `aiws_pat_` (personal) or `aiws_svc_` (service) followed by 32 random bytes (base64url). The journal redacts a token by its shape without knowing it, and secret scanners can find one |
| Shown once, stored as a digest | The token is in the reply that creates it, and nowhere else: `auth.json` (0600) keeps its SHA-256 digest, the last four characters (so you recognise it in a list), its name, scopes, owner or team, creation, expiry and last use. The list, the state, the journal and the logs never contain a token |
| Checked in constant time | Every stored digest is compared with `timingSafeEqual`, without stopping at a match. An unknown, expired or revoked token, or one whose owner or team was removed, gets 401 |
| Expiry | Optional, in whole days (1 to 3650). The app suggests 90 days |
| Revocation | The owner revokes their own personal tokens (also with the token itself, if it has the `write` scope); team admins the service tokens of their team; system administrators every token. A revoked token stops working at once; an event stream it opened is closed at the next broadcast. Removing a person removes their tokens, deleting a team its service tokens |
| Last use | Updated in memory at every use and written to `auth.json` at most once a minute |

**A personal token never grants more than its owner.** It acts as the person, with their team roles and system administrator flag as they are at each request: a role taken away applies to the token at once. The break-glass session and the control token have no personal tokens.

**A service token** acts for automation with one role (`viewer`, `member` or `admin`) in one team: it sees and changes only that team's projects, as a person with that role would. It is nobody in user and team administration and never has the `admin` scope. Team admins create service tokens for their team; system administrators and the control token for any team. A service token does not depend on the person who created it.

**Scopes** narrow what a token may do further. `read` is part of every token.

| Scope | Allows | Routes |
|---|---|---|
| `read` | Reading what the owner (or the team role) may see | Every `GET` request of a route with the `view` or `signed-in` permission, the event stream |
| `write` | Changing work | The `run`, `answer`, `merge` and `manage` project actions, and changing requests of `signed-in` routes (attachments, the task form, revoking tokens) |
| `terminal` | Project terminals, run scripts and changing files | The `terminal` project action |
| `admin` | Service, user and team administration, if the owner is an administrator | The `system` and `directory` permissions |

The state of a token whose scopes leave something out carries `access` like a restricted person's (with `all: true` for an administrator's token, and `system: true` only with the `admin` scope), so the app hides what the token may not do.

**No CSRF exemption for browsers.** A request with a bearer token is judged by that bearer alone: a cookie that comes with it is not looked at, so a bearer can never stand in for a missing CSRF token, and an invalid bearer next to a valid session cookie gets 401. A browser does not attach an `Authorization` header to a request by itself, a page of another site cannot set one without CORS (which the service never allows), and the `Origin` and `Sec-Fetch-Site` checks refuse cross-site requests before authentication. Tokens are accepted only in the `Authorization` header (and, like the control token, as `?token=` on `/api/events` and `/api/voice`), never in a cookie.

**A token never makes another token.** Personal tokens are created in the app (account menu → **API tokens**), in a browser session; service tokens there or with the control token (`aiws control tokens create --service`). Every creation and revocation writes an [audit log](#audit-log) record, `token.created` or `token.revoked`, naming who did it (`by`, and `via` with the token id when a token did it). User, team and token changes made with a token name its owner in `by` and the token in `via`.

**The desktop app** connects to a remote multi-user service with a personal token, from a saved connection or from `AIWS_CONTROL_URL` and `AIWS_CONTROL_TOKEN`; the rules it enforces (https to other computers, the encrypted token bound to its address, pinned self-signed certificates) are in [Connect the desktop app to another service](Installation#connect-the-desktop-app-to-another-service). Its main process adds the token as a bearer to the requests to that service's origin only, so the page never holds it; a connection test sends it only to that origin too. Because the window can show a remote service's page, the app confirms every saved, removed or switched connection in a native dialog the page cannot draw or click, and from such a page a connection test of an address that is not saved in the app is confirmed the same way, so the page cannot make the main process probe other addresses (the local network, for example). A pinned certificate is accepted on another port of its host only if that port presents the same certificate, and the token still goes to the connection's own origin only. A service refuses to start when its own `AIWS_CONTROL_TOKEN` holds an API token.

### What the token grants

The control token is equivalent to local file access and command execution on the service host: whoever holds it can create tasks, open terminals, read and write project files and start agents. It acts as a system administrator; team roles do not limit it. Native agents receive the control token (see below); Docker workers do not.

For remote access, keep the service on loopback and use an SSH port forward or a TLS reverse proxy. Never put the token in a URL you share or log.

### Run tokens

A worker that runs outside the service's own account (every execution backend except native, today Docker and Kubernetes; see [Development](Development#execution-backends)) never receives the control token. Each process of a run gets its own **run token** in `AIWS_CONTROL_TOKEN` (a Kubernetes worker: in the file `AIWS_CONTROL_TOKEN_FILE` names) instead:

| Property | Detail |
|---|---|
| Random | `aiws_run_` followed by 32 random bytes (base64url). The prefix lets the journal redact a run token it does not know and lets secret scanners find one |
| Scoped to one run | Reaches only `GET /api/runs/<own run>`, its `prompt`, its [workspace transfer](#workspace-transfer) endpoints, `POST` its `questions`, `reply`, `session` and `complete`, `GET` the questions that run asked, `POST /api/attachments` (images for `aiws control ask --image`) and `PATCH /api/tasks/<own task>` with only `requestedActions` (deployment requests, `aiws control request deploy`). Everything else is 403: the state, the event stream, settings, other runs and tasks, terminals, files, plugins, answering questions |
| Short-lived | Revoked when its process exits and when its run ends (after the run completed or failed, a process that is still running may only upload its result until it exits); a new process of the run (a continuation, a resume, an answered question) gets a new token and the previous one stops working. A token is valid for 24 hours at most, even while its process keeps running |
| Never stored | The service keeps only the SHA-256 digest in memory and compares digests in constant time. Tokens are not written to the data directory, the journal or the state; a service restart ends every native and Docker run, and with it every token. A backend that attaches its agents again after a restart gives each a new token (Kubernetes: written into the run's token Secret) |
| Refused when ended | A run token that is unknown, revoked or expired is answered with 401, also on a service without a control token. It is never treated as the control token |

The task queue organizer, which also runs in a worker, receives a token of the same kind that may only change the dependencies, priority and Ready/Backlog status of the backlog tasks it was given; it is revoked when the organizer finishes. Planning and drafting turns receive no token at all.

Native runs keep the control token, as on the desktop: they run as your account, can read the data directory anyway, and agents use the full `aiws control` CLI there (for example to create tasks).

The token reaches a Docker worker as an environment variable (`docker run --env AIWS_CONTROL_TOKEN`, never on the command line). Docker keeps a container's environment in its configuration until the container is removed; workers run with `--rm`. A Kubernetes worker gets it from a Secret of its own, mounted as a file and deleted with its Job; it never appears in the Job or pod spec.

### Workspace transfer

A worker that shares no disk with the service downloads its source and uploads its result through the [workspace transfer](HTTP-API#workspace-transfer) endpoints with its run token. Code host credentials stay on the service: the source is a Git bundle of the task branch (commits only, no `.git/config`, remote URL or token), and the service pushes and opens the pull request with its own credentials.

- A result may only move the run's own task branch forward from the commit the worker downloaded. Bundles with other refs, another branch, unknown history or a rewritten branch are refused; nothing outside the run's workspace on the server changes.
- The service fetches the result with Git's object checks on and with Git hooks turned off, so a result cannot run code on the service.
- `security.protectedPaths` of `.aiworkspace/config.json` lists Git glob patterns (for example `.github/workflows/**`) a remote worker's result may not change; the list is read from the base commit, so a result cannot remove its own rule. A config file that cannot be read refuses the result.
- Size and time limits apply to every transfer, and bundles are streamed through files, not held in memory.
- The run input ZIP refuses entries that leave their folder, absolute paths and symbolic links, on the service when it is built and on the worker when it is unpacked.

### Audit log

The service keeps an append-only record of who changed what, when and from where. It records sign-ins (also failed ones, bootstrap and break-glass), wrong tokens and refused addresses, and sign-outs, API token creation and revocation, user, team, role and project ownership changes, project changes (added, settings, connection, labels, removed), service settings, provider accounts and code host sign-in, task starts, queueing, restarts, stops, pauses and deletions, answers to agents' questions, merge requests and Git commands (merge, push, commit, branch deletion), plugin changes, and changes to agents, skills, workflows and schedules. It also records what the service writes to a code host with its own credential while it delivers a task: the push of the task branch (`git.push`), the pull request it opens (`pull-request.opened`), the pull request it merges (`pull-request.merged`) and each merged branch it deletes (`git.delete`), with the service as the actor and the project, task and run they belong to (see [delivery in the journal and the audit log](Git-Worktrees-and-Merging#delivery-in-the-journal-and-the-audit-log)).

Each record names the **actor** (the person, the personal or service token, the control token, an agent's run, a code host user or the service itself; work started or answered from a [linked code host account](#linked-code-host-accounts) names its AIWS user), the **time**, the **source** (`ui` for the app, `cli`, `api` for other clients, `agent` for a run token, `code-host` for work started or answered from an issue or comment, `schedule` for a task a schedule created, `service`), the category and the project and team it concerns. The app and the CLI name themselves in the `X-AIWS-Client` header; it only labels the source, the token or session decides what a request may do.

- **Who may read it:** system administrators (in single-user mode: the local user and the control token), in the app (account menu or Settings → General → **Audit log**), with `aiws control audit list|export` and at [`/api/audit`](HTTP-API#audit-log), with filters and JSON or CSV export. Team admins do not see it.
- **Append-only:** no API route changes or deletes a record. The records live in their own table of `control.db`, whose triggers refuse every update and every delete of a record newer than the retention; they are not part of the state, the event journal or the live stream.
- **Retention:** `auditRetentionDays` (default 365, `0` keeps every record) in Settings → General → Audit log, `aiws control settings set --audit-retention-days` or `PATCH /api/settings`. Older records are deleted at most once an hour.
- **No secrets:** a record never holds a request body; it keeps the names of the changed settings and fields, never their values, and only short values such as a task's new status. Every message and detail passes the same redaction as the journal: the control token, run and API tokens by their shape, and the provider keys and code host credentials the service knows.
- **Limits:** an agent with the control token or a person with a project terminal acts on the host outside the API; what they do there is not in the audit log. Anyone who can write the data directory can change the database file itself; protect it like the rest of `~/.aiws` and back it up if you need to keep records.

## Exposing the service

Before you make the service reachable from other computers (a published port, a reverse proxy, a Kubernetes Ingress):

- **Use multi-user sign-in** ([OpenID Connect or a code host](#sign-in-multi-user-mode)) for anything beyond your own machine, so every person has their own account, roles and audit records. The shared control token suits a single operator; keep it long and random (`openssl rand -base64 32`).
- **Use https.** The control token, API tokens and session cookies travel in every request; over plain http anyone on the path reads them. Set `AIWS_CONTROL_PUBLIC_URL` to the https address people open: sign-in builds its redirect addresses from it, and cookies are `Secure` and `__Host-` prefixed only then.
- **Tell the service its proxy.** Behind a reverse proxy or an Ingress controller every request arrives from the proxy's address, so wrong-token limits would count all clients together and one client's guesses could refuse everyone. List the proxy in `AIWS_CONTROL_TRUSTED_PROXIES` (IP addresses or CIDR ranges, comma-separated, such as the pod range of the Ingress controller; the Helm chart sets it from its `trustedProxies` value, see [Expose the UI](Kubernetes-Deployment#expose-the-ui)); the service then takes the client from the right-most `X-Forwarded-For` hop that is not a trusted proxy. List only proxies that add the client's address to `X-Forwarded-For` (nginx, ingress-nginx, Traefik and Caddy do): a request from a listed address may name any client. A proxy on the same computer that is not listed shares one counter for all its clients, and its requests are never treated as local because they carry a forwarding header.
- **A separate UI is a proxy too.** `aiws control ui` ([Separate UI](Configuration#separate-ui)) names each browser to the service in `X-Forwarded-For` and drops the forwarding headers the browser sent. Give the service and the UI server the same `AIWS_CONTROL_PROXY_SECRET` (the Helm chart and the Compose `ui` profile do), or list the UI server's address in the service's `AIWS_CONTROL_TRUSTED_PROXIES`; otherwise all its browsers share one wrong-token counter. The secret lets its holder name any client, so it is kept like the other service secrets and never passed to agents. A UI server listening beyond loopback refuses to start in front of a local service that requires no credential, and stops forwarding within 5 seconds if that service is restarted without one.
- **Mind forwarders that add no header.** A forwarder on the same computer or in the same pod that passes connections on without adding `X-Forwarded-For` (`socat`, an SSH tunnel, some service mesh sidecars, a proxy in TCP mode) connects from a loopback address, so every one of its clients counts as local and is never refused. That suits `kubectl port-forward` for an operator; for anything others reach, use a proxy that adds the header and list it in `AIWS_CONTROL_TRUSTED_PROXIES`, or limit who reaches the forwarder.
- **Expose the API only to people who need it.** Limit who reaches the port (a firewall, the chart's [NetworkPolicy](Kubernetes-Deployment#network)), and forward only the webhook path when a code host is all that needs to reach the service.
- **Watch the audit log** for `auth.token-failed`, `auth.token-blocked`, `auth.token-flood`, `auth.failed` and `auth.break-glass` records (`aiws control audit list --type auth`).

## Provider credentials and prompt injection

Native agents run as the account that started the service. They can read the repository, use the provider login of that account and inherit the service's environment variables. Repository files, issue text and web pages an agent reads may contain instructions that try to make it read, change or exfiltrate credentials. AIWS cannot prevent that.

- Use the app with repositories and tasks you trust.
- Start the service from an environment that holds only the credentials agents need.
- **Auto mode** (per provider, in Settings) starts agents without permission prompts. Turn it on deliberately.
- Planning and AI drafting run in a read-only provider mode and do not receive the control API credentials.
- Agents see only identity metadata about each other (name, provider, description, capabilities), never another agent's instructions, context, skills or credentials.
- Skills are text and files handed to the agent. Scripts inside a skill are not executed at import time, but an agent may run them. Install only skills you trust and never put secrets in them.

## Work triggered from GitHub

Issues and comments start agents on your computer only while the built-in **GitHub** plugin is turned on. It is off by default.

**While the plugin is off**, AIWS reads no issue, board or comment and writes none. Nothing on GitHub can create a task, change one, answer an agent or start a run. The switch fails closed: until the plugin state is known (for example while the service starts) it counts as off, a sync that was in flight when you turned it off is discarded, and a request that arrived from GitHub earlier is not handed to a run. Only what you start yourself still talks to GitHub: opening and merging a task's pull request and detecting the repository of a folder.

**While the plugin is on**, text reaches a task or an agent only when someone with write access wrote it:

- Only the repository owner, organization members and collaborators (`author_association` OWNER, MEMBER or COLLABORATOR) can create work, answer questions or trigger the AI. Other comments are ignored and logged.
- **Only linked users** (project option `linkedUsersOnly`, off by default) adds a second gate on a multi-user service: starting a new issue (trigger word or **Start new issues automatically**), sending a request with the trigger word and answering an agent's question then also need a GitHub account [linked](#linked-code-host-accounts) to an AIWS user whose role in the project's team allows it (member or higher). Accounts nobody linked, people with only the viewer role and comments GitHub sent without an author id are refused: the comment gets the "confused" reaction and the issue a comment that names only the GitHub login and that it is not allowed to start work (or answer) in this project; the issue may be public, so the AIWS user, role, team and reason go only to the journal (`github.trigger.refused` event) and the audit log (`trigger.refused` record). Such an issue stays in Backlog. The write-access rule above still applies first and stays silent. On a service without sign-in nobody can be linked, so such a project refuses every trigger. Without the option, a linked account is still named as its person.
- An issue opened by anyone else never becomes a task, whichever way it arrives: opened in the repository, added to the Projects board by hand or by an auto-add workflow, or downloaded with **Download issues**. The sync records which board issues it left out.
- A new issue starts an agent without anyone moving its card only when it contains the trigger word or when the project's **Start new issues automatically** option is on. Both apply only to issues that people with write access opened after the connection; on a public repository, an issue anyone else opens stays out of AIWS, option or not.
- A task that has an issue is matched to it by number only. The `<!-- aiws-task:… -->` marker in an issue body is public, so pasting it into another issue links nothing.
- If a task is linked to an issue that someone without write access opened, the title and body of that issue are not read. The task keeps its local text, and the sync writes that text back.
- A pull request from a fork is never adopted as a task's pull request or merged by auto-merge, and it cannot block the task's own pull request.
- AIWS marks its own comments, so they are never read as requests.
- Issues and comments that existed before the connection are not processed.
- The GitHub token stays in the backend environment; it is never entered in the UI. Resolution order: the GitHub App's installation token for the accounts the app acts for, service option, `AIWS_GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`, then `gh auth token`.
- [Webhook deliveries](GitHub-Integration#webhooks) are acted on only with a valid signature made with the webhook secret, which comes from a secret file (`AIWS_GITHUB_WEBHOOK_SECRET_FILE`) or the environment (cleared once read) and is redacted like the tokens. A delivery never becomes a task or a request by itself: it only makes the project synchronize, and the rules above decide what the sync takes.
- A [GitHub App](GitHub-Integration#github-app)'s private key comes from a secret file (`AIWS_GITHUB_APP_PRIVATE_KEY_FILE`) or the environment, which AIWS clears once it has read the key, so agents and terminals never inherit it. Installation tokens are minted from a locally signed JWT, live an hour, stay in memory only and are redacted like the other tokens. A broken app configuration makes GitHub calls fail instead of falling back to a person's token.
- Code host credentials for the service's own Git (fetch, push, clone) reach Git through an askpass helper that holds no secret: the token is in the environment of that one Git command only, Git's credential helpers are switched off for it so nothing stores it, and the helper answers only for the HTTPS URL of the command's remote. It never appears in `.git/config`, remote URLs, command lines, the journal or error messages. See [Git credentials](GitHub-Integration#git-credentials).
- **Clone from URL** takes only HTTPS URLs (plain HTTP only to the same computer) without user info, query, fragment, whitespace or backslash, so a URL can neither carry credentials nor be read by Git as an option. Git may use no other protocol during the clone (`protocol.allow=never` plus the URL's own scheme), which rules out `file://`, `ext::` and SSH transports, URL rewrites to them and redirects to plain HTTP. The clone goes into a new folder that is always a direct child of the projects root; a chosen folder name is one plain name, never a path. See [Clone from a URL](Core-Concepts#clone-from-a-url).
- **Bulk onboarding and discovery** clone through that same path and are system administrator actions (`/api/onboarding*`). A repository's `.aiws.yml` is written by whoever can push to the repository, so it is treated as untrusted: only the project settings a team admin could set are read, and not the merge settings (`autoMerge`, `taskMergeMode`), which only the administrator's batch defaults carry. The administrator's defaults are ceilings for the file: `maxConcurrent` and each worker resource are lowered to the defaults' value (or the global worker setting, and for `maxConcurrent` also the global and team agent limits), the file can turn automatic start of work items off but not on, cannot replace or clear the defaults' start label, and every value lowered or left out is a warning in the job. Each value is validated like an API request, a worker image is kept only when it is the global image or on **Images projects may use**, YAML aliases are bounded, and the file is read only when it is a plain file of at most 64 KiB (never through a link). Discovery onboards only repositories the code host lists for the service's own identity, archived ones excepted. Discovered projects belong to the default team, so the default team's members see them as their role in that team allows; turn discovery on only when that is acceptable, or move the projects to another team afterwards. See [Add many repositories at once](Core-Concepts#add-many-repositories-at-once).
- Auto-merge never bypasses branch protection, required checks or reviews.

See [GitHub Integration](GitHub-Integration).

## Plugins

| Threat | Control |
|---|---|
| Malicious archive | ZIP64, encrypted entries, symlinks, unsupported compression and oversized contents are rejected; Windows reserved names and `..` are refused |
| Plugin reading the control token | Plugin routes do not receive `Authorization`, `Cookie` or `Proxy-Authorization` headers |
| Plugin weakening security headers | Security, `Set-Cookie` and CORS headers returned by a plugin route are dropped |
| Browser code calling external services | CSP `connect-src 'self'`; external calls must go through the plugin's `server.js` |

**Accepted risk:** plugin server code runs inside the control service process with all of its privileges (file system, network, starting processes). Install only plugins you trust. Plugins with server code are marked on their card. `password` settings of plugins are stored as plain text in `plugins.json`.

## Docker

- In Docker mode the control service has access to the Docker socket, which is high privilege on the host.
- Workers do not mount the socket. They start with `--cap-drop=ALL`, `no-new-privileges` and CPU, memory and PID limits, as the `node` user with the root group added, so they can write the worktrees the service created group-writable (umask `0002`).
- Workers receive a [run token](#run-tokens), not the control token.
- Compose publishes the HTTP port on the host's `127.0.0.1` only and refuses to start without a token and a workspace root.

See [Docker Deployment](Docker-Deployment).

## Kubernetes

- The service needs only a Role in the runs namespace: create, get, list, watch and delete Jobs and pods, read pod logs, create, patch and delete Secrets (the run token Secrets it creates), and get, list and watch events (to show why a worker does not start). It cannot read Secrets. The workers list (`GET /api/system/workers`) shows every team's workers with node names and events, so it is for system administrators; a project's viewers see only their runs' workers (`GET /api/runs/:id/worker`), and when part of a worker cannot be read they get a generic warning, not the cluster's error, which names the service account. See [Kubernetes workers](Configuration#kubernetes-workers).
- Worker pods run as a non-root user with all capabilities dropped, no privilege escalation and the `RuntimeDefault` seccomp profile. They get no service account token, no Docker socket, no host paths and no code host credentials: the source arrives as a Git bundle through the [workspace transfer](#workspace-transfer) and the service pushes.
- A pod receives its [run token](#run-tokens) and its team's [provider credentials](#team-provider-credentials) from a Secret of its own, and the installation's provider keys from the operator's provider Secret only for the providers its team may take from the installation, by the variable names the providers declare.
- Workers reach the service over the network. The [Helm chart](Kubernetes-Deployment#network) adds NetworkPolicies: nothing connects to a worker, and inside the cluster a worker reaches only its own release's service (and DNS); outside it, only public addresses, not private ranges or the cloud metadata service. Without the chart, add equivalent policies. They take effect only with a network plugin that enforces them.
- The chart enforces the Pod Security Admission level `restricted` on the runs namespace and runs the service itself as a non-root user with a read-only root file system. Credentials reach the service and the workers only from Secrets; the chart refuses secret-like names in its plain `env` value.
- In [per-team mode](Kubernetes-Deployment#per-team-mode) each team has its own namespaces, service account, Secrets and network policies; no team's service has rights in another team's runs namespace.

## The service's Git in a repository an agent wrote to

An agent can write the repository's `.git` folder: a Docker worker gets the repository's `.git` mounted read-write
(Git needs it for the worktree's index, refs and objects), and a native agent works in the same checkout. The service
later runs Git in that repository with its own rights and credentials (fetch, merge, push, commit, the Git panel,
worktree add and removal, delivery). A hook or a configuration entry an agent plants there (`core.fsmonitor`,
`core.sshCommand`, a filter or merge driver, `credential.helper` and the like) must not run then. Every Git command of
the service starts in one place (`src/control-server/git.ts`, with the rules in `git-safety.ts`), and each one runs like
this:

| What the repository's `.git` can set | What the service's Git does |
|---|---|
| Hooks in `.git/hooks`, `core.hooksPath` | No hook runs: `core.hooksPath` names an empty private folder. AIWS relies on no hook; Git LFS's `pre-push` hook does not run either, so a push uploads LFS objects itself (see below) |
| `core.fsmonitor` | Off |
| `core.sshCommand`, `core.askPass`, `credential.helper` (also per URL), `core.gitProxy` | Taken only from the user's own (system and global) configuration and the service's environment; the repository's are ignored. Credentials the service gives Git still go only through the [askpass helper](GitHub-Integration#git-credentials) |
| `core.editor`, `sequence.editor` | No editor is opened (`GIT_EDITOR=:`) |
| `diff.external`, `diff.<driver>.command` and `textconv` | Diffs run with `--no-ext-diff --no-textconv`; driver entries also get a harmless value |
| `filter.<driver>.clean/smudge/process`, `merge.<driver>.driver`, `lfs.customtransfer.<name>.path`, `lfs.extension.*`, `core.alternateRefsCommand`, `gpg.ssh.defaultKeyCommand` | The user's own value for the same key, else a harmless one (an empty filter; a merge driver that fails, which leaves the file conflicted) |
| `gpg.program` (and the per-format ones), `http.sslVerify`, `http.saveCookies`, `http.<url>.sslVerify` | The user's own value, else Git's default |
| `remote.<name>.uploadpack` and `receivepack` | A fetch, pull or push runs `--upload-pack=git-upload-pack` / `--receive-pack=git-receive-pack` (Git uses the first value it reads, so a later setting cannot replace it). Another command refuses such a repository when it is a partial clone, because a partial clone fetches missing objects on its own |
| A remote on this computer (`remote.<name>.url` a path, `file://`, or a URL `url.<base>.insteadOf` rewrites to one; also `.`) | Git runs that repository's upload-pack or receive-pack here, in the other repository, with that repository's hooks and configuration and without the service's settings (Git clears the configuration variables for it). The command gets them on its own command line instead: no hook, no fsmonitor, no alternate refs command, and a push never updates the files of a branch checked out there (`receive.denyCurrentBranch=refuse`, so that repository's filters do not run; such a push is refused). The URL is the one Git resolves for the command |
| `protocol.ext.allow`, a remote URL `ext::…` | The `ext::` transport is never allowed |
| `submodule.recurse`, `fetch/push.recurseSubmodules` | Off: a submodule's own configuration is not read by these rules |
| `core.worktree`; `include.path` and `includeIf.<condition>.path`; `http.sslCAInfo` / `sslCAPath` (for commands that talk to a remote); `core.sshCommand` while `GIT_SSH` is set and no SSH command of the user's own is | No harmless value exists: the command fails with an error that names the key and the file. Remove it, or set it in your global configuration. An include is refused because its condition (`gitdir:`, `onbranch:`, `hasconfig:`) can be false where the service reads the configuration and true in a child Git a command starts, for example the checkout `worktree add` runs in the new worktree on the new branch |
| `config.worktree` of a worktree (with `extensions.worktreeConfig`) | Read like the repository's own configuration when a command runs in that worktree. Git also runs a child Git in another worktree's context for two commands, which the reading did not cover: `worktree add` runs only with `--no-checkout`, and the service then checks the new worktree out with a command of its own inside it; `worktree remove` runs only with `--force`, after the service checked the worktree is clean with a command inside it (Git's own check would run there with that worktree's configuration) |

`alias.*` needs nothing: Git never lets an alias replace one of its own commands, which is all the service runs.

The keys of a family (filters, drivers, LFS) are found by reading the configuration (`git config --list --show-scope
--includes`) before the command; the reading is cached per folder until a configuration file changes (the
repository's `.git` file or folder, `commondir`, `config`, `config.worktree`, and the user's own files the reading came
from), for at most 30 seconds, and never while the repository's configuration includes other files. The other rules need no reading and hold whatever the files say.

Limits:

- A reading and the command that follows it are two Git processes. An agent that rewrites the configuration in exactly
  that moment, while the service runs Git in its repository during the run, could get a newly planted filter or driver
  run once. The fixed rules above (hooks, fsmonitor, SSH, askpass, credential helpers, transports) do not depend on the
  reading and cannot be raced. After a Docker run ends its container is gone, so nothing can race the delivery.
- The Docker worker keeps `.git` read-write. Mounting it read-only with only `worktrees/<name>`, `objects` and the
  task's ref writable does not close the gap: the worker must write the worktree itself, including its `.git` file, and
  `worktrees/<name>` (its `commondir` and `gitdir` files), which is enough to point Git at a configuration the worker
  controls; it would also break common Git use in agents (`git config`, deleting a packed branch, `git gc`). The rules
  above are therefore the boundary.
- A native agent runs as the service's account, so it can change what the service runs in other ways (its files, the
  user's global Git configuration). The rules keep a planted `.git` from running code in the service's later Git
  commands; they do not make a native agent a separate trust domain.
- Git LFS: with hooks off, the `pre-push` hook of Git LFS does not run. Instead, a push of the service (the Git panel,
  delivery, pull requests) first runs `git lfs push <remote> <refs>` itself, with the same credentials, when the
  repository keeps LFS objects (`.git/lfs/objects`) and Git LFS is installed; like the hook, a failure stops the push.
- The `aiws` command line's repository commands (`aiws init`, `aiws review` and the others that work in the current
  repository) run Git as you, in your own checkout, like any Git command you type; these rules are for the service and
  for `aiws control transfer`, which uses the service's Git code.

## GitHub Actions runner

The runner mode separates two privilege levels: the trusted runner runtime, which sees the Docker socket and manages Git and GitHub, and ephemeral agent or hook containers, which see only the repository workspace.

| Threat | Control |
|---|---|
| Outsider triggers the runner with a comment | Actor allowlist; public repositories rejected by default. `*` in the allowlist counts only while the repository is private, and the configuration refuses it together with `allowPublicRepository` |
| Outsider steers an agent with a comment | Only comments by owners, members and collaborators are copied into an agent brief |
| Shell injection through a comment | Text is never interpolated into a shell; it is read from the event JSON file |
| PR modifies the orchestration scripts | Repository scripts are not executed; the runtime is immutable |
| Agent steals the GitHub token | The token is not passed to the agent container; Git credentials are not persisted |
| Agent controls the Docker host | No Docker socket in the agent container |
| Access to another provider's credentials | Only the selected provider's auth volume is mounted |
| Resource exhaustion | CPU, memory, PID and workflow timeouts |
| Runtime and workflow drift | Fail-closed version check |
| Agent writes directly to the default branch | PR runs are refused when the head branch is the default branch; no force pushes |

Use separate tokens for runner registration, repository automation and Projects. Details: [GitHub Actions Runner](GitHub-Actions-Runner).

## Remaining risks

- A runner with the Docker socket is equivalent to root on its host. A malicious workflow merged by a human becomes trusted on the next run.
- Agents need outbound network access to reach their provider. Egress is not filtered by default, so credential exfiltration through prompt injection remains possible.
- The selected provider's credentials are readable and writable by the agent.
- Build, install and test hooks execute arbitrary project code; container isolation does not replace host or VM isolation.
- An agent that rewrites its repository's Git configuration at the moment the service runs Git there could win a race
  for a filter or driver; see [The service's Git in a repository an agent wrote to](#the-services-git-in-a-repository-an-agent-wrote-to).
- The control token is not scoped per task. Native agents hold it; only workers of other backends get a [run token](#run-tokens).
- A run token confines a worker only when the service requires a token. Without `AIWS_CONTROL_TOKEN`, a worker that can reach the service (for example through `host.docker.internal` on Docker Desktop) can call the API without any token. Compose always sets one.
- The file API can open a file inside a project with the operating system's default application, and read or save existing text files there. A file type whose default program is an interpreter you installed (Python, Git Bash) still runs when opened.
- On loopback no token is required, so every program running under your account can call the control API, which is equivalent to running commands as you. Set `AIWS_CONTROL_TOKEN` if you do not trust all local software.
- Team provider credentials are separated per run, not per operating system account: a native agent runs as the service's account and can read the environment of another team's native agent on the same host (`/proc/<pid>/environ`). Use Docker or Kubernetes workers when teams must not reach each other's keys. Project terminals run with the service's own environment and get no team keys. A PTY run's terminal replay is not redacted.
- Team roles separate what people see and do through the service, not what runs on its host. Native agents and project terminals run as the service's account, hold the control token and can read every project's folder and the service's data; a member with a terminal or a native agent can reach other teams' projects that way. Separate teams that must not reach each other's code with Docker or Kubernetes workers and give project terminals only to people you trust with the host.
- Plugin server code does not know who calls it, so plugin routes are for system administrators on a multi-user service, and the plugin list, settings and storage that the app's plugin code reads are visible to everyone signed in. Attachments are read by their random id; whoever has the id of another team's attachment can read it.
- A personal or service token in `AIWS_CONTROL_TOKEN` is readable by every program running under that account, and so is the desktop app's. Give tokens the fewest scopes and the shortest expiry that work, one per computer or job, and revoke a token you no longer use.
- Webhook deliveries are not rate-limited: anyone who can reach the webhook endpoint can make the service compute a signature check over up to 1 MiB per request. Exposing a service for webhooks also exposes the rest of its API to the internet unless the proxy forwards only the webhook path; never do so without a control token or sign-in.
- [Wrong-token limits](#control-center) count per client address, so clients that share an address share a counter and one client's wrong guesses refuse all of them: the clients of a reverse proxy that is not listed in `AIWS_CONTROL_TRUSTED_PROXIES`, the programs on the host of a [Compose](Docker-Deployment#security) service, people in one IPv6 /64. Many IPv4 addresses or IPv6 networks (a botnet) each get their own allowance of guesses, and while they guess the audit log keeps only the first records of each window. Run tokens are not counted: they are 32 random bytes, and an agent of an ended run keeps sending its old one. The limits live in memory and start over when the service restarts.
- [Repository claims](GitHub-Integration#several-control-centers) (the `AIWS_CONTROLLER` repository variable) are opt-in (`controllerClaims`, off by default) and coordinate control centers; they are not access control. A control center with claims off neither claims nor respects them. Anyone with write or admin access to the repository can change or delete the variable, and a control center follows what it reads. Agent runs never receive the token AIWS uses to write it.
- A control center with several GitHub App installations has no mapping from teams to installations: a team administrator who connects a project can name an organization of any of them (board owner, new repository owner), and AIWS then uses that installation's token for the project. Run one company per control center (one GitHub organization and installation); a team-to-installation mapping is follow-up work.
- Group entries of `AIWS_AUTH_ALLOWED` rely on what the provider reports: an IdP group claim must be configured to be sent, and GitHub lists only organizations that let the OAuth app read membership.
- In runner mode the agent reads the issue an allowed actor starts, whoever wrote it. Read an outsider's issue before you label it or run the command on it.
- The audit log records what goes through the API and the sign-in pages. Changes made on the host (in a terminal, by a native agent or by editing the data directory) are not in it.
- On Windows, POSIX file modes are best effort. Protect `~/.aiws` with NTFS permissions, disk encryption and a separate account where it matters.

## Reporting a vulnerability

Please do not open a public issue for a security problem. Use GitHub's private vulnerability reporting on the repository (**Security → Report a vulnerability**) if it is enabled, or contact the maintainer directly.

## Related pages

- [Configuration](Configuration)
- [HTTP API](HTTP-API)
- [GitHub Integration](GitHub-Integration)
- [Plugins and Themes](Plugins-and-Themes)
- [GitHub Actions Runner](GitHub-Actions-Runner)

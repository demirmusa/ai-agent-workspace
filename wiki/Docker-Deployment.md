You can run the control center as a container on a server and let each task run in its own short-lived worker container. This page covers the Compose setup shipped in the repository. For a single workstation the native install in [Installation](Installation) is simpler.

## What gets built

`src/control-server/docker/Dockerfile.control` produces three images. All are built from a source checkout, not from the npm package. Build them yourself as shown in [Start the service](#start-the-service); images are not published automatically for now (see [Published images](#published-images)).

| Target | Local build | Published image | Contains | Role |
|---|---|---|---|---|
| `server` | `aiws-control:local` | `ghcr.io/demirmusa/aiws-control` | Control API and web UI (production UI bundle included) | The long-running service |
| `worker` | `aiws-control-worker:local` | `ghcr.io/demirmusa/aiws-control-worker` | Codex, Claude Code, OpenCode, GitHub Copilot CLI (on Node.js) and the `aiws` CLI; no server, control UI or docker CLI | One container per task run, removed when the run ends |
| `ui` | `aiws-control-ui:local` | `ghcr.io/demirmusa/aiws-control-ui` | The static native `aiws` binary and the UI's files, on a distroless base without a shell | Optional: the [separate UI](#separate-ui) |

In every image `aiws` is the native binary ([Native binary (Rust)](Development#native-binary-rust)). The server also carries the TypeScript CLI, which runs the commands the binary does not own; the worker carries the binary alone (it owns every command a run token allows), and the UI image runs only `aiws control ui`. The worker no longer builds on the server image, so it has no docker CLI and no server dependencies; an agent that needs more tools needs a worker image of your own.

## Smaller workers for specific runs

Keep the default worker for mixed workloads or build a worker for a single installed provider. Run this from the repository root.

```sh
docker build -f src/control-server/docker/Dockerfile.control --target worker \
  --build-arg WORKER_PROVIDER=codex -t local/aiws-codex:dev .
export AIWS_CONTROL_WORKER_PROFILES='{"codex":{"task":{"image":"local/aiws-codex:dev"},"assistant":{"image":"local/aiws-codex:dev","memoryRequest":"256Mi"}}}'
```

Use the provider ID as the build argument. The default `all` includes every CLI with a stock package in the provider registry. Unknown or unpackaged providers fail the build. The worker build compiles AIWS from source and shares its Git and Node.js base with the server. A local Linux amd64 build measured 239 MB for Codex and 524 MB for all CLIs using Docker image inspect. Registry transfer sizes and cache hits vary.

Compose forwards `AIWS_CONTROL_WORKER_PROFILES` to the controller. On Helm set the same string under `env` and use an image available to the cluster. The controller applies each configured field between global defaults and explicit project settings. The `task` profile covers task runs, and `assistant` covers planning, drafting and organizing. Both accept the same fields as a project worker. Omitted profiles use global defaults. Native runs and custom commands ignore provider profiles. Keep these settings under operator control, since each selected image receives the run credentials.

## Published images

The [Container images workflow](https://github.com/demirmusa/ai-agent-workspace/blob/main/.github/workflows/container-images.yml) publishes the three images to the GitHub Container Registry for `linux/amd64` and `linux/arm64`.

Automatic publishing is turned off for now: the workflow runs only when it is started by hand (see [Releasing the images](Development#releasing-the-images)), so the tags below exist only after such a run. Until then, build the images locally as shown in [Start the service](#start-the-service).

| Tag | Published when | Use |
|---|---|---|
| `X.Y.Z` (for example `0.2.0`) | The workflow runs on the release tag `vX.Y.Z` | Production: pin an exact release |
| `X.Y`, `X` | The newest release of that line (`X` from 1.0 on) | Follow patch or minor releases |
| `latest` | The newest release | Quick tries |
| `edge` | The workflow runs on `main` | The newest unreleased code |
| `sha-<commit>` | Every published build | An exact, immutable build |

Pull a release:

```bash
docker pull ghcr.io/demirmusa/aiws-control:0.2.0
docker pull ghcr.io/demirmusa/aiws-control-worker:0.2.0
docker pull ghcr.io/demirmusa/aiws-control-ui:0.2.0
```

Use the same tag for all three: the worker carries the `aiws` CLI that talks back to the server, and the UI image serves the UI of its release.

Each image carries an SBOM and a build provenance attestation, and images built from the public repository are signed with a keyless [Sigstore](https://www.sigstore.dev/) signature tied to the workflow:

```bash
docker buildx imagetools inspect ghcr.io/demirmusa/aiws-control:0.2.0 --format '{{ json .Provenance }}'
docker buildx imagetools inspect ghcr.io/demirmusa/aiws-control:0.2.0 --format '{{ json .SBOM }}'
cosign verify ghcr.io/demirmusa/aiws-control:0.2.0 \
  --certificate-identity-regexp '^https://github.com/demirmusa/ai-agent-workspace/\.github/workflows/container-images\.yml@refs/(tags/v.*|heads/main)$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

If `docker pull` answers `unauthorized` or `denied`, the package is not public: GitHub creates new packages as private, and the owner makes each one public once in the package settings. Until then, sign in with `docker login ghcr.io` using a token with `read:packages`.

A fork publishes to its own owner (`ghcr.io/<owner>/...`) when its Actions run the workflow.

The desktop app is not containerized. It runs on your machine and can connect to the containerized service as a saved connection (**Settings → General → Connections**, see [Installation](Installation#connect-the-desktop-app-to-another-service)) or through `AIWS_CONTROL_URL`.

## Start the service

Run the commands from the repository root on a Linux Docker host. The Compose build context is the repository root.

```bash
export AIWS_CONTROL_TOKEN="$(openssl rand -hex 32)"
export AIWS_WORKSPACE_ROOT=/srv/projects
mkdir -p "$AIWS_WORKSPACE_ROOT"
docker compose -f src/control-server/docker/compose.control.yaml --profile build build
docker compose -f src/control-server/docker/compose.control.yaml up -d control
```

Compose refuses to start without a token and a workspace root. Put the variables in the shell or in a `.env` file at the repository root.

To use published images instead of building (once they have been published, see [Published images](#published-images)), name them before the same commands and pull instead of build:

```bash
export AIWS_CONTROL_IMAGE=ghcr.io/demirmusa/aiws-control:0.2.0
export AIWS_CONTROL_DOCKER_IMAGE=ghcr.io/demirmusa/aiws-control-worker:0.2.0
docker compose -f src/control-server/docker/compose.control.yaml --profile build pull
docker compose -f src/control-server/docker/compose.control.yaml up -d control
```

`AIWS_CONTROL_IMAGE` selects the server image and `AIWS_CONTROL_DOCKER_IMAGE` the worker image the service starts for each run; without them Compose uses the local builds. With the variables set, `--profile build build` still works and tags your own build with those names. The Compose file is the only part of the checkout this needs.

The UI is then at `http://127.0.0.1:4317` on the host and asks for the token.

### Separate UI

The `ui` profile runs the UI in a container of its own (the `ui` image, which runs `aiws control ui`) that forwards the
API to `control`, see [Separate UI](Configuration#separate-ui). Set `AIWS_CONTROL_UI=off` so the service serves no UI,
and a shared `AIWS_CONTROL_PROXY_SECRET` so it counts each browser on its own, in `.env`:

```bash
echo "AIWS_CONTROL_UI=off" >> .env
echo "AIWS_CONTROL_PROXY_SECRET=$(openssl rand -hex 32)" >> .env
docker compose -f src/control-server/docker/compose.control.yaml --profile ui build ui
docker compose -f src/control-server/docker/compose.control.yaml --profile ui up -d control ui
```

`AIWS_UI_IMAGE` names a published UI image instead of the local build (`ghcr.io/demirmusa/aiws-control-ui:<tag>`, pulled
with `--profile ui pull ui`). The image has no shell, so Compose runs no health check in it; its `/healthz` answers
while the UI server runs.

The UI is then at `http://127.0.0.1:4318` (`AIWS_UI_PORT`); stop or restart the `ui` container without touching the
service.

## Environment variables

| Variable | Purpose |
|---|---|
| `AIWS_CONTROL_TOKEN` | API token. Required |
| `AIWS_CONTROL_IMAGE` | Server image Compose runs. Default `aiws-control:local` (the local build) |
| `AIWS_CONTROL_DOCKER_IMAGE` | Worker image for task runs. Default `aiws-control-worker:local` (the local build) |
| `AIWS_WORKSPACE_ROOT` | Absolute host path that holds your project folders. Required. Compose also makes it the projects root (`AIWS_CONTROL_PROJECTS_ROOT`), so repositories cloned from a URL land there, and puts task worktrees in its `.aiws-worktrees` folder (`AIWS_CONTROL_WORKTREES_ROOT`, see [Task worktrees](#task-worktrees)) |
| `AIWS_GITHUB_TOKEN` | GitHub access for the API and for the service's own Git over HTTPS (fetch, push, clone). The image has no `gh` and no credential helper, so a token (or a GitHub App) is the only way. See [Git credentials](GitHub-Integration#git-credentials) |
| `AIWS_GITHUB_APP_ID`, `AIWS_GITHUB_APP_PRIVATE_KEY_FILE`, `AIWS_GITHUB_APP_INSTALLATIONS` | GitHub App authentication instead of (or next to) the token; mount the private key as a secret file, see below and [GitHub App](GitHub-Integration#github-app) |
| `AIWS_GITHUB_WEBHOOK_SECRET_FILE` | GitHub webhook deliveries: the path of a mounted secret file holding the webhook secret. The service must be reachable from GitHub over HTTPS; see [Webhooks](GitHub-Integration#webhooks) |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` | The installation's provider credentials, forwarded to workers by name. With sign-in, a team's own keys replace them for its projects' runs, see [Team provider credentials](Security#team-provider-credentials) |
| `COPILOT_GITHUB_TOKEN` | GitHub Copilot (fine-grained token with Copilot Requests permission) |
| `AIWS_CONTROL_DOCKER_NETWORK` | Network the workers join. Default: the Compose project's network, `<project>_default` (`aiws-control_default` unless you pass `-p`) |
| `AIWS_CONTROL_AGENT_URL` | URL workers use to reach the control API |
| `AIWS_CONTROL_SKILLS_VOLUME` | The service's data volume; workers mount their skill snapshots and run input from it |
| `AIWS_GIT_USER_NAME`, `AIWS_GIT_USER_EMAIL` | Commit identity of the service where neither the repository nor the user has one. Default `AI Agent Workspace <aiws@localhost>`; see [Commit identity](#commit-identity) |
| `AIWS_CONTROL_BROWSE_ROOTS` | Roots of the folder picker. Limit it to the project roots you mean to expose |
| `AIWS_CONTROL_PUBLIC_URL`, `AIWS_AUTH_*`, `AIWS_GITHUB_OAUTH_CLIENT_ID`, `AIWS_GITHUB_OAUTH_CLIENT_SECRET` | Multi-user sign-in with an identity provider or GitHub; empty keeps single-user mode. See [Configuration](Configuration#sign-in) |
| `AIWS_CONTROL_TRUSTED_PROXIES` | The reverse proxy in front of the service, so that wrong-token limits count its clients one by one. Empty by default; see [Security](#security) for the value |
| `AIWS_CONTROL_UI`, `AIWS_CONTROL_PROXY_SECRET`, `AIWS_UI_PORT` | The [separate UI](#separate-ui): `off` leaves the UI out of the service, the secret shared with the `ui` container, and the host port of that container (default 4318) |

To act as a GitHub App, keep the private key in a file outside the repository and mount it as a Compose secret with a
small override file next to your `.env`, for example `compose.github-app.yaml`:

```yaml
services:
  control:
    secrets: [github-app-key]
    environment:
      AIWS_GITHUB_APP_PRIVATE_KEY_FILE: /run/secrets/github-app-key
secrets:
  github-app-key:
    file: /srv/aiws/github-app.private-key.pem
```

Set `AIWS_GITHUB_APP_ID` (and optionally `AIWS_GITHUB_APP_INSTALLATIONS`) in `.env` and start with both files:
`docker compose -f src/control-server/docker/compose.control.yaml -f compose.github-app.yaml up -d control`. The key
stays in the server container; worker containers never receive it.

A [webhook secret](GitHub-Integration#webhooks) is mounted the same way: add a `github-webhook-secret` secret and set
`AIWS_GITHUB_WEBHOOK_SECRET_FILE: /run/secrets/github-webhook-secret`. GitHub must then reach the service over HTTPS,
for example through a reverse proxy that forwards `/api/code-hosts/github/webhook` to port 4317.

The sample Compose file forwards API keys to workers. It does not mount subscription sign-in files from the host. OpenCode credentials depend on the provider you select; `OPENCODE_API_KEY` is not a universal key.

## Create a project

On first start the Compose environment selects Docker execution and the worker image. For existing data or a custom setup, set them explicitly:

```bash
export AIWS_CONTROL_URL=http://127.0.0.1:4317
aiws control settings set --execution-mode docker --docker-image aiws-control-worker:local
aiws control projects create 'Server project' --path /srv/projects/my-app
```

Or let the service clone the repository into `AIWS_WORKSPACE_ROOT` with `AIWS_GITHUB_TOKEN` (a private repository works the same; the token never reaches the clone's configuration). The new project dialog offers the same as **Clone from URL**, with a picker of the repositories the token can reach:

```bash
aiws control projects create 'Server project' --clone https://github.com/acme/my-app.git
```

Without `aiws` on the host, run the same command inside the service container, which already has the token:

```bash
docker compose -f src/control-server/docker/compose.control.yaml exec control aiws control settings set --execution-mode docker --docker-image aiws-control-worker:local
```

## Paths must match

The project folder must be visible **at the same absolute path** on the Docker host and inside the service container. Workers are sibling containers, so their bind mounts are resolved by the Docker daemon on the host, not inside the service container.

- `/srv/projects` on the host must be `/srv/projects` in the service container.
- Task worktrees are in that folder too (`/srv/projects/.aiws-worktrees`), for the same reason.
- Inside the worker the project, or the task's worktree, is mounted at `/workspace`.
- Workers run as the `node` user (UID 1000) with the root group (GID 0) added. On Linux your project folders must be writable for that user.
- The service runs as root with umask `0002`, so what it creates there (clones, task worktrees, their Git folders and branches) is writable for the root group, and so for the workers.
- Git refuses to work in a repository another user owns ("detected dubious ownership"), and your project folders
  belong to UID 1000, not to the service's root. The service therefore runs each of its Git commands with
  `safe.directory` set to that one folder, only when the folder is a repository's top level (it holds `.git`); it never
  sets `safe.directory=*` and changes no Git configuration file. The repository's own configuration cannot run code in
  these commands, see [Security](Security#the-services-git-in-a-repository-an-agent-wrote-to). Git commands you run
  yourself in the service container (`docker compose exec`) still need `git config --global --add safe.directory
  <path>`.
- Host paths containing a comma, a quote or a line break are rejected.

## Task worktrees

With **Run tasks in separate Git worktrees** on (the default for Git projects), every task gets its own worktree folder, and its worker mounts that folder at `/workspace`. The daemon must be able to bind mount it, like the project folder, so Compose keeps worktrees in the workspace root, not in the `control-data` volume:

```text
$AIWS_WORKSPACE_ROOT/
  my-app/                                  the project (main checkout)
  .aiws-worktrees/<project>/<task>/        one worktree per task (AIWS_CONTROL_WORKTREES_ROOT)
```

- The folder names are the first eight characters of the project and task IDs.
- A worker also mounts the repository's `.git` folder at `/run/aiws/git`, so Git works inside the container: `GIT_DIR` is the worktree's own folder in it (`/run/aiws/git/worktrees/<task>`) and `GIT_WORK_TREE` is `/workspace`.
- The service removes a worktree once its work reached the main branch, as on a native install.
- A task that got its worktree before this setting existed has it in the volume (`/data/wt/...`), which the daemon cannot mount: the run fails with `bind source path does not exist: /data/wt/...`. Cancel the task and move it back to **Ready**: that drops the old worktree and branch, and the next run creates a new worktree under `.aiws-worktrees`.
- A native service keeps worktrees in `wt` in its data directory. Set `AIWS_CONTROL_WORKTREES_ROOT` (or `aiws control serve --worktrees-root`) there only when the daemon cannot see the data directory.

## Commit identity

The service commits a task's work before it delivers it (and merges main into the task branch when needed), so Git needs a `user.name` and `user.email`. The image sets `AI Agent Workspace <aiws@localhost>` at Git's system level, the lowest precedence: a repository's own identity (`git config user.name` in the clone) or one in the container user's global config always wins.

To use another default, set `AIWS_GIT_USER_NAME` and `AIWS_GIT_USER_EMAIL` for the service; the container writes them to its system Git configuration when it starts. A container that runs as another user, as the [Helm chart](Kubernetes-Deployment) does (user 1000), writes them to the global configuration in its `HOME` instead, which also ranks below a repository's own. Workers keep the image's default; an agent that commits in a worker uses the repository's identity when it has one.

## Network

Workers join the Compose project's network (`<project>_default`, so `aiws-control_default` unless you pass `-p`) and reach the API at `http://control:4317` to ask questions and report completion.

- If you put the workers on another network, update `AIWS_CONTROL_DOCKER_NETWORK` and `AIWS_CONTROL_AGENT_URL` together.
- With a native service that starts Docker workers, set `AIWS_CONTROL_AGENT_URL=http://host.docker.internal:<port>`. The service accepts that host name in the `Host` header (otherwise its DNS rebinding check answers 403 "Unexpected Host header"), so no `AIWS_CONTROL_ALLOWED_HOSTS` entry is needed. Docker Desktop forwards `host.docker.internal` to the host's loopback, so a service on `127.0.0.1` works there. On a Linux host it does not: the service must listen on an address the container can reach, such as the Docker bridge.

## Skills volume

Skill snapshots reach the worker through a read-only mount at `/run/aiws/skills`. `AIWS_CONTROL_SKILLS_VOLUME` names the service's data volume (default `aiws-control_control-data`); the worker mounts the `runs/<runId>/skills` subfolder of it. If you rename the data volume, set this variable to the new name.

With a native service and Docker workers and no volume variable, the local skills folder is bind mounted, so Docker Desktop must share that folder.

## How a worker runs

Each run is one container:

- named `aiws-control-<runId>` and removed on exit (`--rm`),
- `--cap-drop=ALL` and `no-new-privileges`,
- user 1000 (the image's `node` user) whatever the image says (`--user 1000:1000`), with the root group added (`--group-add 0`), to write what the service created,
- the project's [worker image and limits](Configuration#worker-image-and-resources): by default the image above, limited to 2 CPUs, 4 GiB memory and 512 PIDs, and stopped after 24 hours,
- no Docker socket,
- project at `/workspace`, read-only during planning and AI drafting,
- skills and run input mounted read-only.

Pause maps to `docker pause` and `docker unpause`; stop removes the container. If the control service dies, its watchdog removes the worker; if the PTY host that ran `docker run` dies, the service removes it.

## Security

- The HTTP port is published on the host's **127.0.0.1** only. For remote access use SSH port forwarding or a TLS reverse proxy.
- **Requests from the host are not local to the service.** Docker's port publishing hands the host's connections to the
  container from the Compose network's gateway address (such as `172.18.0.1`), not from loopback, and adds no
  forwarding header. The service therefore does not count the host's browser and CLI as [local
  requests](Security#control-center), which are never refused: they share one wrong-token counter, and a program on the
  host that sends wrong tokens can get the host's own requests refused for a while. The CLI inside the container
  (`docker compose -f src/control-server/docker/compose.control.yaml exec control aiws control ...`) talks to the service
  on the container's loopback and is never refused. `AIWS_CONTROL_TRUSTED_PROXIES` does not change this: without an
  `X-Forwarded-For` header there is no other client to name.
- **Behind a reverse proxy on the host** (the TLS proxy for remote access), every client of the proxy arrives from that
  same gateway address, so one client's wrong tokens refuse all of them. Set `AIWS_CONTROL_TRUSTED_PROXIES` in `.env` to
  the gateway address alone, and Compose passes it on; the service then counts each client by the address the proxy
  adds to `X-Forwarded-For` ([Exposing the service](Security#exposing-the-service)). Read the address with
  `docker network inspect aiws-control_default --format '{{(index .IPAM.Config 0).Gateway}}'`, or from an
  `auth.token-failed` record in the audit log. List only that address, never the network's range: the range holds the
  workers, which could then name any client. A proxy that runs as a container on the Compose network connects from its
  own address instead; give it a fixed one and list that. Compose leaves the value empty: the gateway address depends on
  the network Docker creates, and once it is listed every program on the host can name any client, so the limit no
  longer holds them. A native install allows the host's programs the same (they are local there and never refused), so
  with a proxy that is a fair price; without one it buys nothing.
- The service container has access to the Docker socket, which is effectively high privilege on the host. Use a trusted, preferably dedicated host.
- The control token grants file access and command execution. Give it only to operators you trust. There are no roles yet.
- For several people, turn on [sign-in](Security#sign-in-multi-user-mode) behind the TLS reverse proxy instead of sharing the control token; the token then stays with the CLI and automation.
- Workers never receive the control token. Each worker process gets a run token that reaches only its own run (ask, reply, session, complete, its prompt) and stops working when the process or the run ends. See [Run tokens](Security#run-tokens).

More in [Security](Security).

## Limits

- Provider session history lives on the machine where the provider ran. Resuming a host session from a Docker worker is not supported.
- Multiple Claude Code accounts work only with native execution.
- The Compose example assumes a Linux Docker host. On Windows, a native service or the desktop app with Docker workers is the more direct start; verify Docker Desktop's path sharing and container permissions yourself.

## Logs, stop and backup

```bash
docker compose -f src/control-server/docker/compose.control.yaml logs -f control
docker compose -f src/control-server/docker/compose.control.yaml down
```

`down` does not delete the persistent `control-data` volume. Back up the data directory while the service is stopped and include its `runs/` folder.

## Troubleshooting

| Symptom | Check |
|---|---|
| Mount error when a task starts | Are host and service paths identical? Does the folder exist on the daemon host? Can the worker UID write to it? A path under `/data/wt` is a worktree in the volume; see [Task worktrees](#task-worktrees) |
| Delivery fails with `Author identity unknown` | The service image is older than the [commit identity](#commit-identity) default; set `user.name` and `user.email` in the repository |
| Worker cannot reach the question API | Docker network and `AIWS_CONTROL_AGENT_URL`; a host loopback address belongs to the container itself |
| `aiws control ask` not found in a task | The worker image must be built from the `worker` target: `aiws-control-worker:local` or `ghcr.io/demirmusa/aiws-control-worker` |
| `docker pull` from `ghcr.io` is denied | The package is still private; see [Published images](#published-images) |
| GitHub errors | `AIWS_GITHUB_TOKEN` is set on the service and has repository and Projects access |
| Pushing a task branch fails with `could not read Username` or `Authentication failed` | `AIWS_GITHUB_TOKEN` is set and may write the repository's contents; the remote is an `https://github.com/...` URL (SSH remotes need a key in the container) |

## Related pages

- [Installation](Installation)
- [Kubernetes Deployment](Kubernetes-Deployment)
- [Configuration](Configuration)
- [Security](Security)
- [AI Providers](AI-Providers)
- [GitHub Integration](GitHub-Integration)
- [Troubleshooting](Troubleshooting)

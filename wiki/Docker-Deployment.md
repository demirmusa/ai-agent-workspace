You can run the control center as a container on a server and let each task run in its own short-lived worker container. This page covers the Compose setup shipped in the repository. For a single workstation the native install in [Installation](Installation) is simpler.

## What gets built

`src/control-server/docker/Dockerfile.control` produces two images. Both are built from a source checkout, not from the npm package. You can pull them ready-made (see [Published images](#published-images)) or build them yourself.

| Target | Local build | Published image | Contains | Role |
|---|---|---|---|---|
| `server` | `aiws-control:local` | `ghcr.io/demirmusa/aiws-control` | Control API and web UI (production UI bundle included) | The long-running service |
| `worker` | `aiws-control-worker:local` | `ghcr.io/demirmusa/aiws-control-worker` | Codex, Claude Code, OpenCode, GitHub Copilot CLI and the `aiws` CLI | One container per task run, removed when the run ends |

## Published images

The [Container images workflow](https://github.com/demirmusa/ai-agent-workspace/blob/main/.github/workflows/container-images.yml) publishes both images to the GitHub Container Registry for `linux/amd64` and `linux/arm64`.

| Tag | Published when | Use |
|---|---|---|
| `X.Y.Z` (for example `0.2.0`) | A release tag `vX.Y.Z` is pushed | Production: pin an exact release |
| `X.Y`, `X` | The newest release of that line (`X` from 1.0 on) | Follow patch or minor releases |
| `latest` | The newest release | Quick tries |
| `edge` | Every push to `main` | The newest unreleased code |
| `sha-<commit>` | Every published build | An exact, immutable build |

Pull a release:

```bash
docker pull ghcr.io/demirmusa/aiws-control:0.2.0
docker pull ghcr.io/demirmusa/aiws-control-worker:0.2.0
```

Use the same tag for the server and the worker: the worker carries the `aiws` CLI that talks back to the server.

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

The desktop app is not containerized. It runs on your machine and can connect to the containerized service through `AIWS_CONTROL_URL`.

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

To use the published images instead of building, name them before the same commands and pull instead of build:

```bash
export AIWS_CONTROL_IMAGE=ghcr.io/demirmusa/aiws-control:0.2.0
export AIWS_CONTROL_DOCKER_IMAGE=ghcr.io/demirmusa/aiws-control-worker:0.2.0
docker compose -f src/control-server/docker/compose.control.yaml --profile build pull
docker compose -f src/control-server/docker/compose.control.yaml up -d control
```

`AIWS_CONTROL_IMAGE` selects the server image and `AIWS_CONTROL_DOCKER_IMAGE` the worker image the service starts for each run; without them Compose uses the local builds. With the variables set, `--profile build build` still works and tags your own build with those names. The Compose file is the only part of the checkout this needs.

The UI is then at `http://127.0.0.1:4317` on the host and asks for the token.

## Environment variables

| Variable | Purpose |
|---|---|
| `AIWS_CONTROL_TOKEN` | API token. Required |
| `AIWS_CONTROL_IMAGE` | Server image Compose runs. Default `aiws-control:local` (the local build) |
| `AIWS_CONTROL_DOCKER_IMAGE` | Worker image for task runs. Default `aiws-control-worker:local` (the local build) |
| `AIWS_WORKSPACE_ROOT` | Absolute host path that holds your project folders. Required. Compose also makes it the projects root (`AIWS_CONTROL_PROJECTS_ROOT`), so repositories cloned from a URL land there |
| `AIWS_GITHUB_TOKEN` | GitHub access for the API and for the service's own Git over HTTPS (fetch, push, clone). The image has no `gh` and no credential helper, so a token (or a GitHub App) is the only way. See [Git credentials](GitHub-Integration#git-credentials) |
| `AIWS_GITHUB_APP_ID`, `AIWS_GITHUB_APP_PRIVATE_KEY_FILE`, `AIWS_GITHUB_APP_INSTALLATIONS` | GitHub App authentication instead of (or next to) the token; mount the private key as a secret file, see below and [GitHub App](GitHub-Integration#github-app) |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` | Provider credentials, forwarded to workers |
| `COPILOT_GITHUB_TOKEN` | GitHub Copilot (fine-grained token with Copilot Requests permission) |
| `AIWS_CONTROL_DOCKER_NETWORK` | Network the workers join |
| `AIWS_CONTROL_AGENT_URL` | URL workers use to reach the control API |
| `AIWS_CONTROL_SKILLS_VOLUME` | Volume that carries skill snapshots to workers |
| `AIWS_CONTROL_BROWSE_ROOTS` | Roots of the folder picker. Limit it to the project roots you mean to expose |
| `AIWS_CONTROL_PUBLIC_URL`, `AIWS_AUTH_*`, `AIWS_GITHUB_OAUTH_CLIENT_ID`, `AIWS_GITHUB_OAUTH_CLIENT_SECRET` | Multi-user sign-in with an identity provider or GitHub; empty keeps single-user mode. See [Configuration](Configuration#sign-in) |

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
- Inside the worker the project is mounted at `/workspace`.
- Workers run as the `node` user. On Linux the project folder must be writable for that UID/GID.
- Host paths containing a comma, a quote or a line break are rejected.

## Network

Workers join the Compose network `aiws-control_default` and reach the API at `http://control:4317` to ask questions and report completion.

- If you put the workers on another network, update `AIWS_CONTROL_DOCKER_NETWORK` and `AIWS_CONTROL_AGENT_URL` together.
- With a native service that starts Docker workers, set `AIWS_CONTROL_AGENT_URL=http://host.docker.internal:<port>`. The service accepts that host name in the `Host` header (otherwise its DNS rebinding check answers 403 "Unexpected Host header"), so no `AIWS_CONTROL_ALLOWED_HOSTS` entry is needed. Docker Desktop forwards `host.docker.internal` to the host's loopback, so a service on `127.0.0.1` works there. On a Linux host it does not: the service must listen on an address the container can reach, such as the Docker bridge.

## Skills volume

Skill snapshots reach the worker through a read-only mount at `/run/aiws/skills`. `AIWS_CONTROL_SKILLS_VOLUME` names the service's data volume (default `aiws-control_control-data`); the worker mounts the `runs/<runId>/skills` subfolder of it. If you rename the data volume, set this variable to the new name.

With a native service and Docker workers and no volume variable, the local skills folder is bind mounted, so Docker Desktop must share that folder.

## How a worker runs

Each run is one container:

- named `aiws-control-<runId>` and removed on exit (`--rm`),
- `--cap-drop=ALL` and `no-new-privileges`,
- limited to 2 CPUs, 4 GB memory and 512 PIDs,
- no Docker socket,
- project at `/workspace`, read-only during planning and AI drafting,
- skills and run input mounted read-only.

Pause maps to `docker pause` and `docker unpause`; stop removes the container. If the control service dies, its watchdog removes the worker; if the PTY host that ran `docker run` dies, the service removes it.

## Security

- The HTTP port is published on the host's **127.0.0.1** only. For remote access use SSH port forwarding or a TLS reverse proxy.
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
| Mount error when a task starts | Are host and service paths identical? Does the folder exist on the daemon host? Can the worker UID write to it? |
| Worker cannot reach the question API | Docker network and `AIWS_CONTROL_AGENT_URL`; a host loopback address belongs to the container itself |
| `aiws control ask` not found in a task | The worker image must be built from the `worker` target: `aiws-control-worker:local` or `ghcr.io/demirmusa/aiws-control-worker` |
| `docker pull` from `ghcr.io` is denied | The package is still private; see [Published images](#published-images) |
| GitHub errors | `AIWS_GITHUB_TOKEN` is set on the service and has repository and Projects access |
| Pushing a task branch fails with `could not read Username` or `Authentication failed` | `AIWS_GITHUB_TOKEN` is set and may write the repository's contents; the remote is an `https://github.com/...` URL (SSH remotes need a key in the container) |

## Related pages

- [Installation](Installation)
- [Configuration](Configuration)
- [Security](Security)
- [AI Providers](AI-Providers)
- [GitHub Integration](GitHub-Integration)
- [Troubleshooting](Troubleshooting)

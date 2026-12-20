AIWS is installed from source: clone the repository and start it. On Windows one script does everything; on macOS and Linux it is four commands.

## Requirements

| Requirement | Notes |
| --- | --- |
| [Node.js](https://nodejs.org/) 22.13 or newer | Includes npm. Check with `node --version`. |
| [Git](https://git-scm.com/) | Needed for cloning and for task branches and worktrees. |
| [Rust toolchain](#rust-toolchain) (rustup) | The build compiles the native `aiws` binary from source with cargo. Check with `cargo --version`. |
| At least one agent CLI, signed in | For example Claude Code (`claude`) or Codex (`codex`). See [AI Providers](AI-Providers). |
| [GitHub CLI](https://cli.github.com/) (`gh`), optional | Only for the [GitHub integration](GitHub-Integration). |
| Build tools, Linux only | Python 3, `make` and a C++ compiler, for the native terminal module (`node-pty`). |

AIWS runs the agent CLI that is installed on your machine under your own account. Sign in to it once in a normal terminal (run `claude` or `codex` and follow its login) before you start your first task.

## Rust toolchain

Part of `aiws` (the commands agents and workers run inside a task) is a native binary written in Rust. There are no prebuilt binaries: every build compiles it from the sources in `rust/` with cargo, so the Rust toolchain must be installed before you build.

1. Install rustup from [rustup.rs](https://rustup.rs) (on Windows, `rustup-init.exe`; on macOS and Linux, the `curl` command shown there).
2. On Windows, the default host toolchain (MSVC) needs the Visual Studio C++ build tools. Without them, use the GNU toolchain, which needs no C compiler: `rustup default stable-x86_64-pc-windows-gnu`. On the first build with it, the build installs rustup's `llvm-tools` component for the Rust release AIWS uses (about 97 MB to download, 790 MB on disk): its `llvm-ar` serves as the dlltool that Windows libraries link with, which the GNU toolchain lacks. `rustup component remove llvm-tools --toolchain <release>-x86_64-pc-windows-gnu` removes it; the next build installs it again.
3. Open a new terminal and check `cargo --version`.

The Rust release AIWS uses is named in `rust/rust-toolchain.toml`; rustup downloads it on the first build. Without cargo the build stops with a message that points here, and the previous build (if any) keeps working.

A package made with `npm pack` (see [Development](Development)) carries no binary either: its install script builds it with cargo. npm 11 runs an installed package's scripts only when they are allowed and otherwise warns that the postinstall is not covered by `allowScripts`, so allow it by name:

```bash
npm install -g --allow-scripts=ai-agent-workspace ./ai-agent-workspace-<version>.tgz
```

## Windows

```powershell
git clone https://github.com/demirmusa/ai-agent-workspace.git
cd ai-agent-workspace
.\run.ps1
```

`run.ps1` does the following, in order:

1. Checks that Node.js 22.13+ and npm are available.
2. Installs dependencies (`npm install` in `src`).
3. Links the `aiws` command globally (`npm link`), so agents can ask you questions and report results.
4. Builds the project, including the native `aiws` binary (with cargo).
5. Opens the desktop app. The first start downloads the Electron binary.

Run the same script again after `git pull` to update. It can be called from any directory and does not touch your Git history or application data.

| Command | Effect |
| --- | --- |
| `.\run.ps1` | Install, link, build and open the desktop app |
| `.\run.ps1 -NoDesktop` | Install, link and build only |
| `.\run.ps1 -Install` | Install, link and build, then add an **AI Agent Workspace** shortcut to the Start Menu and the desktop. Open the app from there and pin it to the taskbar (right-click its taskbar icon, **Pin to taskbar**). Run it again after pulling new code to rebuild. |
| `powershell -ExecutionPolicy Bypass -File .\run.ps1` | Use this if PowerShell refuses to run scripts |

## macOS and Linux

```bash
git clone https://github.com/demirmusa/ai-agent-workspace.git
cd ai-agent-workspace/src
npm install
npm link
npm run desktop
```

`npm run desktop` downloads Electron on first use, compiles the sources and opens the window. `npm link` is not needed to open the window; it puts `aiws` on your `PATH` for you and for the agents' commands the native binary hands to the TypeScript CLI, such as `aiws control complete`. In a native run the agent's `aiws` is the native binary, which the service puts first on the run's `PATH`.

## Browser instead of the desktop app

The same interface runs in a browser against a local server:

```bash
cd src
npm install
npm run build
npm link
npm run control
```

Open <http://127.0.0.1:4317>. You can also start the server directly and choose the address and data directory:

```bash
aiws control serve --host 127.0.0.1 --port 4317 --data-dir /path/to/control-data
```

Differences from the desktop app:

- The desktop app starts its own private server on a free port and stops it (and its agents) when you quit. The browser server keeps running until you stop the command.
- Closing the desktop window minimizes the app to the system tray, where agents and GitHub polling continue. Use the exit item in the tray menu to stop everything, including running agents.
- In the browser, the folder picker lists folders of the machine that runs the server, not of the machine running the browser.

## Connect the desktop app to another service

The desktop app shows one AIWS service at a time. By default that is **This computer**, the service the app starts itself. To use a service that runs elsewhere (a server, a [Kubernetes](Kubernetes-Deployment#connect-the-desktop-app) or [Docker](Docker-Deployment) deployment), open **Settings → General → Connections**:

1. **Add connection**: a name, the address, and a token. On a multi-user service the token is your [personal API token](Security#api-tokens); on a single-user one it is the service's `AIWS_CONTROL_TOKEN`. A service on your own computer without a control token needs none.
2. **Test connection** checks that the address answers, is an AIWS control service, serves the UI and accepts the token. A service started without its UI (`aiws control serve --no-ui`, `AIWS_CONTROL_UI=off`, the Helm chart's `ui.mode: none`) answers only its API, and the test says so: connect to the address of its UI server (`aiws control ui`) instead. While the window shows another service, testing an address that is not saved in the app asks first in a system dialog.
3. **Save**, then **Use**. The app asks in a system dialog before it saves, removes or switches a connection, and every window reloads on the new service.

The tray menu's **Connection** submenu switches the same way (the tray menu follows the interface language). The service on this computer keeps running in the background while the windows show another one, so its agents, schedules and GitHub polling continue. Switch back to **This computer** to see them.

Rules the app enforces:

- **https for other computers.** Plain http is accepted only for this computer's own addresses (`127.0.0.1`, `localhost`, `::1`), which is what `kubectl port-forward` gives you. A connection to another computer over plain http needs **Allow unencrypted HTTP to another computer**; the token, the session and the pages then travel the network in clear text.
- **The token stays in the app.** It is stored encrypted with the operating system's key store (Windows DPAPI, macOS Keychain, the Linux secret service) in `desktop-connections.json` in the data directory, sent only to the address it was saved for, and never given to the page. Changing the address of a connection to another server removes its token. Without a key store (a Linux desktop without a keyring, where Electron would only obscure the token with a built-in key) a connection can be saved without a token only.
- **Self-signed certificates.** For a service with a self-signed certificate (minikube's Ingress, for example), **Test connection** shows the certificate and its SHA-256 fingerprint. **Trust this certificate** pins that fingerprint for that connection: only that certificate, on that host, is accepted; certificate checks stay on for everything else. The pin applies to every port of that host, because Electron does not tell the app the port of a certificate check. When the service gets a new certificate, test and trust again.
- **No sign-in inside the app.** OIDC and code host sign-in pages open on another site, which the app window does not navigate to. To use a multi-user service, sign in once in a browser, create a personal API token (account menu → **API tokens**) and enter it in the connection.

### AIWS_CONTROL_URL

`AIWS_CONTROL_URL` (with `AIWS_CONTROL_TOKEN`), set before the app starts, still works and wins over the saved connections: the app then starts no service of its own and has no tray icon, and **Settings → General → Connections** shows the variable as the connection in use and offers no switch. Start the app without the variable to use the saved connections. The example connects to a service in a cluster through `kubectl port-forward` on port 14317 ([Kubernetes Deployment](Kubernetes-Deployment#connect-the-desktop-app)); use the address of the service you want, such as `https://aiws.example.com`:

```powershell
$env:AIWS_CONTROL_URL = 'http://127.0.0.1:14317'
$env:AIWS_CONTROL_TOKEN = '<token>'
npm run desktop
```

## Docker

The control server and agent workers can also run in containers on a Linux host; the images build the native `aiws` binary themselves, so the host needs no Rust toolchain, and an optional third image serves the web UI on its own. See [Docker Deployment](Docker-Deployment). In a Kubernetes cluster, the Helm chart runs the server and every task turn as a Job: see [Kubernetes Deployment](Kubernetes-Deployment).

## Verify the installation

```bash
aiws --help
aiws control projects list
```

The second command needs the app (or `aiws control serve`) to be running; it finds the local service on its own.

## Optional: let your agents manage AIWS

AIWS ships a skill that teaches Claude Code and Codex to manage projects and tasks through the CLI:

```bash
aiws agent-skills install
aiws agent-skills status
```

See [Agents, Skills and Workflows](Agents-Skills-and-Workflows).

## Updating

```bash
git pull
```

Then run `.\run.ps1` again on Windows, or `npm install && npm run desktop` in `src` on other systems. Your data in `~/.aiws` is kept.

## Uninstalling

Quit the app, run `npm unlink -g ai-agent-workspace`, and delete the cloned folder. Your projects' own folders are never modified by uninstalling. Application data lives in `~/.aiws`; delete that folder too if you want to remove tasks, settings and history. See [Configuration](Configuration).

## Related pages

- [Quick Start](Quick-Start)
- [AI Providers](AI-Providers)
- [Troubleshooting](Troubleshooting)
- [Configuration](Configuration)

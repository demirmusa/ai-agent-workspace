How the repository is organized, how to build and test it, and the rules every change follows. The source of this wiki is the `wiki/` folder of the repository.

## Repository layout

The application is a single npm package that lives in `src/`. The root `package.json` is a private wrapper that forwards commands there.

```text
src/
  cli/              aiws CLI entry point and commands (commands/control = aiws control)
  desktop-app/      Electron main process, tray, IPC, preload
  control-server/   Control service
    http/           request guards, static assets, SSE, routes/*
    service/        tasks, runs, delivery, questions, conversations, code host sync, change detection and webhooks
    ai-providers/   one IAIProvider class per provider, registered in AIProvidersService
    execution-backends/  where agents run: one ExecutionBackend class per execution mode (native, docker), registered in ExecutionBackendsService
    plugins.ts      PluginManager (+ plugin-manifest, plugin-archive, plugin-runtime)
    code-hosts.ts   code host extension point (repositories, work items, comments, pull requests)
    docker/         server/worker/UI Dockerfile and Compose
    helm/           Helm chart aiws-control (Kubernetes Deployment)
  plugins/          server code of built-in plugins compiled with AIWS (github: the GitHub code host)
  control-ui/       Browser/Electron UI, classic scripts (no build step to edit; bundled for production)
    index.html      load order of every script and stylesheet
    styles.css      theme tokens only
    styles/         one stylesheet per component
    app/            application shell, one file per feature, main.js last
    plugin-host/    plugin extension points
  shared/           config, core helpers, git, github (used by CLI and server)
    contract/       native-contract.json: the constants TypeScript and the Rust binary share
  scripts/          build steps (build-native.mjs: the Rust binary; build-cli.ts, build-ui.ts: the bundles)
  native/bin/       the Rust binary npm run build puts here (build output, not in Git)
  runtime/          Docker runtime preparation for the Actions runner
  templates/        generated repository integration files
  assets/           shipped runtime, workflows, agent skills, built-in plugins
rust/               the native aiws binary: Cargo workspace, crates/ (aiws, aiws-contract, aiws-client, aiws-worker, aiws-ui)
examples/plugins/   installable example plugins
.github/workflows/  container image publishing (container-images.yml), Helm chart checks (helm-chart.yml), Rust checks (rust.yml)
media/              demo video and screenshots used by the README and this wiki
wiki/               source of this wiki
```

Each area keeps its tests in its own `tests` folder. `src/dist` is build output; never edit it by hand.

## Build and run

Node.js 22.13 or newer and the Rust toolchain ([rustup](https://rustup.rs), see [Native binary (Rust)](#native-binary-rust)) are required.

```bash
cd src
npm install
npm run build          # native binary (cargo) + clean + tsc + CLI bundle + UI bundle
npm link               # puts aiws on PATH
npm run desktop        # build and open the Electron app
npm run control        # serve the built API + UI on http://127.0.0.1:4317
```

On Windows, `.\run.ps1` from the repository root does install, link, build and start in one step (`-NoDesktop` skips the app).

The UI needs no build step while you edit it: change a file in `src/control-ui` and reload the window. Server and CLI changes need `npm run build`.

### UI bundle

`index.html` loads about 115 stylesheets and 210 classic scripts. For production, `npm run build` ends with `scripts/build-ui.ts`, which reads `index.html` and writes `src/dist/ui-bundle`:

- `ui.js`: the local scripts in `index.html` order, each minified with esbuild and joined into one strict classic script. They stay classic scripts, not modules, so their top-level declarations still share one global scope. A top-level name declared in two files fails the build.
- `ui.css`: the local stylesheets in `index.html` order, minified and joined.
- `ui.js.map`, `ui.css.map`: index source maps with one section per file, so DevTools shows and steps through the original files.
- `index.html`: the page with each run of files replaced by its bundle, and every local file it names (the bundles, icons, vendor files) stamped with its content hash (`/bundle/ui.js?v=<SHA-256>`). The build is the only code that reads the page's script and stylesheet tags (`scripts/ui-bundle.ts`).
- `manifest.json`: its `version`, the files of each bundle, and in `hashes` the SHA-256 (base64url, no padding) of the source `index.html`, of every bundled file and of every other local file the built page names, keyed by page URL (`/index.html`, `/app/main.js`, `/icons/aiws.svg`, `/vendor/xterm.js`).

Vendor files (`/vendor/`: xterm, Monaco, EasyMDE, marked, DOMPurify), plugin files and plugin themes stay separate. A vendor file, an inline style or a tag with other attributes ends a run of local files, so a page that interleaves them gets more than one bundle (`ui-2.js`), each where its first file was. Only `index.html` lists the files; the build and the UI tests read it through `scripts/ui-bundle.ts`.

The terminal and Markdown libraries live in inert templates so version stamps still follow the build. Their first use loads the group once. A terminal keeps receiving its replay and live output while it loads. A description remains editable and transfers its text and selection to EasyMDE. Monaco loads only when opening a text file, and marked with DOMPurify when a Markdown file is first shown rendered. The loader in `ui-common.js` lets pending scripts finish before installing Monaco's AMD loader and asks AMD for subsequent libraries.

Opening the board without a terminal or editor skips seven requests. Together these files measure 1,115,057 bytes on disk and 314,264 bytes using Node 26.13 gzip defaults per file. This comparison excludes HTTP headers and assumes an empty browser cache.

The service (`npm run control`, the desktop app, the Docker image) and the separate UI server (`aiws control ui`, in Rust) serve the bundles and their source maps under `/bundle/` from `dist/ui-bundle` and apply one rule to the page, without parsing it (`control-server/http/ui-bundle.ts`): the built `index.html` is served as it is at `/` while `manifest.json` has the version the server knows (`staticAssets.bundleManifestVersion` of the shared contract) and every file named in its `hashes` still has that hash; otherwise the source `index.html`, which names the separate files. An edited file, an updated icon or vendor file, any edit of `index.html` (a file added or moved there included) or a missing built page makes the next page load name the separate files again until the next build. So editing stays build-free, and a stale bundle is never served; `/bundle/index.html` and other files there the manifest does not list answer 404, so a stale built page cannot be fetched either. A stamped URL is cached for good, an unstamped one is revalidated (`no-cache`) at every load. Only the source page, in that fallback, is stamped at serve time: the Node.js server stamps it with each file's size and modification time. The Rust UI server applies the same rule from the same files (it hashes each file the manifest names and compares) and in the fallback serves the source page unstamped: every file is then revalidated at each load, slower but never stale. `AIWS_UI_BUNDLE=off` serves the separate files even when the bundle is current. `startControlServer` with its own `staticDir`, as the tests use it, serves a bundle only when it is also given `uiBundleDir`.

### CLI bundle

Every `aiws` command of the TypeScript CLI is a new Node.js process, and some run often: agents call `aiws control` commands during a run (those of the [native binary](#native-binary-rust) start no Node.js process), and the service starts through `aiws control serve`. So the command starts with as little code as possible:

- Registering the commands (names, options, help) loads only what the help text needs. An action imports its implementation when it runs (`await import('./init.js')`), so `aiws --help` or `aiws control tasks list` loads no setup, Docker or server code. Do the same in a new command: a module that is large or pulls in a heavy dependency (the server, zod, YAML, prompts) is imported inside the action, not at the top of the file that registers it. A constant the help text shows belongs in a module without such imports (for example `shared/config/agent-providers.ts`). The same holds for what such a module imports: the CLI reads registries such as the execution backends for option choices, so a backend loads its heavy parts (the Kubernetes client with HTTP, TLS and the YAML parser) when it first needs them, not at the top of its module.
- After tsc, `scripts/build-cli.ts` bundles `cli/index.ts` with esbuild into `dist/cli/index.js` (the package's `bin`), with one chunk per lazily imported part next to it. Dependencies in `node_modules` stay outside the bundle and load only when the code that needs them runs. The modules in its `SEPARATE` list are loaded from tsc's output, not copied into the bundle: the server module (`control-server/server.ts`), which finds its files next to its own module, and the logger.
- `SEPARATE` must also list every module with process-wide state (a singleton, a cache, a registry, a class used with `instanceof`) that both the CLI and the server import. `aiws control serve` loads the server from tsc's output, and the server imports such a module from there; if the bundle carried its own copy too, the process would hold two of them: two registries or caches that do not see each other's entries, and two classes, so `instanceof` fails for objects made by the other side. That is why the logger is listed: the entry point's error handler recognizes an `AiwsError` thrown by the server.

A plain `tsc` leaves the unbundled `dist/cli/index.js`, which works the same, only starts slower.

### Native binary (Rust)

The commands workers and agents run inside a task run (`aiws control transfer`, `ask`, `complete`, `reply`, `session`) and the separate UI server (`aiws control ui`) move to a native `aiws` binary written in Rust, so a worker needs neither Node.js nor the package for them, a waiting `aiws control ask` holds a few MB instead of a Node.js process, and the UI server holds about 7 MB instead of 70. It lives in `rust/`, outside the npm package:

- `crates/aiws`: the binary. It takes the same command lines as the TypeScript CLI. `aiws --version` prints the version of `src/package.json`; the hidden `aiws __native-commands` prints the commands it implements. Every other command line goes to the TypeScript CLI (below).
- `crates/aiws-contract`: the shared constants, generated at build time from `src/shared/contract/native-contract.json` and `src/package.json` (its version and `bin.aiws`, the TypeScript CLI's entry).
- `crates/aiws-client`: how the binary reaches the service: the control URL (`--url`, `AIWS_CONTROL_URL`, the local service lock, the default), the credential (`AIWS_CONTROL_TOKEN`, or the file `AIWS_CONTROL_TOKEN_FILE` names, waited on for a new token after a 401), the requests with the `x-aiws-client: cli` header and the error messages of the TypeScript client. The operator commands keep the TypeScript copy (`control-endpoint.ts`, `cli/commands/control/client.ts`) until they move; both take their names, limits and timeouts from the contract.
- `crates/aiws-worker`: the worker commands the binary owns: `aiws control ask`, `reply`, `session`, `complete` (with the operator's `runs complete <id>`, which sends the same completion) and `transfer download|upload`. `complete` in a workspace `transfer download` filled uploads the result first. `ask --image` checks the size before reading and while encoding base64 directly into a single retryable JSON buffer. On Windows GNU with a release build, posting an image to a loopback test service used 7 MiB peak working set for 1 KiB in both versions and 20.3 MiB for 10 MiB (57.1 MiB on `1d894bc`).
  - The transfer streams everything through files in a private temporary folder, removed when the command ends however it ends: the run input archive and the source bundle are written while they arrive, the result bundle is sent from its file with its length. Bundles, the clone and the worker's last commit use the `git` program, as the TypeScript CLI did, with the settings that always hold (no hooks, no fsmonitor, no `ext::` transport, no submodule recursion, no prompts); the service's fuller guard (`git-safety.ts`) protects rights a worker's Git does not have, since it runs as the agent.
  - The ZIP writer in `archive/write.rs` serves both run input downloads and offline plugin packing. The hidden `control transfer pack` command takes checked file metadata from `shared/core/zip-archive.ts` on standard input. Both this command and the UI skip local service discovery. With a fresh synthetic service lock, packing an empty ZIP on Windows took 7 ms (median of five calls, formerly 336 ms with the process lookup). The writer reads and deflates one file at a time, writing CRC and size descriptors after each entry. The service redirects standard output to a private temporary ZIP and only starts sending once the writer succeeds and the run and its credential are checked again. Completion, cancellation, disconnect and packing errors remove that file. The offline plugin command still returns its archive as a buffer.
  - For four random 32 MiB files in a synthetic run, preparing the ZIP took 2,395 ms on `1d894bc` and 759 ms with the native writer. Node peak RSS was 489 and 73 MiB respectively, with a separate sample of the native process peaking at 6.6 MiB. Maximum event loop delay went from 2,401 to 17 ms. Four 1 KiB files took 1 and 14 ms respectively, including process startup. These are medians of three runs per version on Windows with Node 26 and the Cargo release build. They cover `RunTransfer.input` before network transfer, with input files prepared in advance. The tradeoff is a temporary file about the size of the compressed input until the download ends.
  - The Rust ZIP reader (`archive.rs`) validates worker inputs and plugin archives. Workers read a file under `transfer.runInputLimits` and extract into new paths, cleaning up on failure. The hidden offline `control transfer unpack` command accepts the bounded plugin ZIP on stdin and streams names, execute flags and contents back to the installer. This keeps decompression off the service event loop and leaves `pluginRelativePath` and top-level folder handling with the installer. Both callers check declared sizes before inflation, stop at the declared size and verify CRC-32. The vectors `archive-paths.json` and `zip-archives.json` exercise the native reader and installer.
  - On Windows (Node 26, release build), decoding a plugin with four random 8 MiB files took 168 ms, up from 120 ms with synchronous zlib. The longest gap between 1 ms timer callbacks dropped from 121 to 16 ms. With four 1 KiB files the median went from 1 ms to 24 ms. These are medians of three local calls, including process startup and pipe transfers.
- `crates/aiws-ui`: the separate UI server, `aiws control ui` (below).

A waiting `ask` requests `/api/questions/:id?poll=1` once per second. A pending reply carries the run status, so the worker only requests a separate run record from older controllers. The service uses the records the permission check already touched and avoids counting or loading a page for a single question. On loopback with a synthetic run token (Node 26, Windows), a batch of 100 pending polls took 75 to 40 ms for a 16-character question and 62 to 32 ms for 20,000 characters (before and after, medians of three batches). Uncompressed response bodies per poll fell from 542 and 20,532 bytes respectively to 56 bytes each.

The HTTP client is `ureq` 3, a small blocking client: a worker command makes a few requests one after another, so it needs no async runtime, and the release binary stays about 1 MB. TLS uses the operating system: `native-tls` (SChannel) on Windows and rustls with the `ring` provider and the platform verifier elsewhere, so an `https` controller with an internal CA works; it never uses a proxy from the environment, as Node's `fetch` does not. A token from `AIWS_CONTROL_TOKEN_FILE` that the service refuses is replaced at most once per request. The local service lock counts while its process runs: Linux reads `/proc`, macOS and other Unix systems ask `ps -p`, Windows `tasklist` (the standard library has no such call and the workspace has no unsafe code), and a lock older than `serviceLockStaleMs` never counts.

There are no prebuilt binaries: everyone builds the binary from source with cargo, so building AIWS needs [rustup](https://rustup.rs). `rust/rust-toolchain.toml` names the Rust release (1.100.1) with rustfmt and clippy, and rustup installs it the first time cargo runs in `rust/`. On Windows either host toolchain works: the default MSVC one needs the Visual Studio C++ build tools, the GNU one (`rustup default stable-x86_64-pc-windows-gnu`) needs no C compiler, because no crate compiles C code there.

#### Windows GNU host

The Windows bindings under tokio, mio, socket2 and schannel (windows-sys 0.61) link Windows functions as raw-dylib, so rustc needs a dlltool, and the one rust-mingw ships needs the MinGW assembler, which rustup does not ship. `cargoEnv` in `scripts/build-native.mjs` owns the setup that `npm run build`, the package's install and CI's GNU job use: when `rustc -vV` names a `*-windows-gnu` host, it installs rustup's `llvm-tools` component for the toolchain in use (about 97 MB to download, 790 MB on disk; once), links (across drives copies) its `llvm-ar.exe` as `rust/target/llvm-dlltool.exe` (llvm-ar acts as llvm-dlltool under that name) and adds `-Cdlltool=<that path>` to `CARGO_TARGET_X86_64_PC_WINDOWS_GNU_RUSTFLAGS` (or to `RUSTFLAGS` or `CARGO_ENCODED_RUSTFLAGS` when one is set, since cargo then ignores the target's flags; a path with a space goes into `CARGO_ENCODED_RUSTFLAGS`). The install needs rustup and, the first time, a network connection; without them, or to use another raw-dylib-capable dlltool, name it yourself with `-Cdlltool=<path>` in the rustflags cargo reads, and the setup is skipped. `rust/.cargo/config.toml` makes rust-lld the linker of that target: with GNU ld the program crashes before `main`, because ld places the raw-dylib imports of two crates wrongly. `tests/ui.rs` of `crates/aiws` starts the UI server and a TLS handshake, so such a binary fails the tests. `llvm-tools` is not in `rust-toolchain.toml`, so Linux, macOS, MSVC and the container images never download it; `rustup component remove llvm-tools` in `rust/` removes it (the next build on the GNU host installs it again).

`npm run build` starts with `scripts/build-native.mjs`, which runs `cargo build --release --locked -p aiws` in `rust/` and copies the binary to `src/native/bin/aiws(.exe)` (not in Git). It runs before `clean`, so when it fails the previous build stays usable. Without cargo it stops with the Rust toolchain requirement and a link to [Installation](Installation#rust-toolchain); it also finds cargo in rustup's folder (`CARGO_HOME`, else `~/.cargo/bin`) when a terminal opened before rustup was installed lacks it on `PATH`. When the binary is running (on Windows an agent's `aiws` cannot be overwritten then), the old file is renamed aside and removed by a later build. `AIWS_NATIVE_BIN=<path>` makes the build skip cargo and the CLI run that binary instead.

```bash
cd rust
cargo build --release   # target/release/aiws(.exe); npm run build does this and copies it
cargo test
```

On a Windows GNU host, plain `cargo` in `rust/` needs the dlltool variable first; `--print-env` sets the tool up and prints it (`NAME=value`, nothing on other hosts) without building:

```bash
# Git Bash, in rust/
export "$(node ../src/scripts/build-native.mjs --print-env)"
```

```powershell
# PowerShell, in rust/
node ..\src\scripts\build-native.mjs --print-env | ForEach-Object { $name, $value = $_ -split '=', 2; Set-Item "env:$name" $value }
```

**Git changes.** The controller launches Git with its repository safety checks. It streams the
NUL-delimited raw and numeric sections of a single diff into `control inspect diff`. Rust joins
renames, binary flags, untracked paths and conflicts and counts every file. The controller keeps
the first 2,000 paths in its locale order. `control inspect totals` uses the same parser for worktree
counts without keeping file records. Patch requests stop reading Git at the display limit.

**Session history.** After verifying the session identity and project scope, the controller sends changed
files on the visible page to one offline `control inspect history` process. Rust scans one bounded JSONL
tail at a time for turn state, timestamps and titles. The controller applies its shared public text and
date rules and keeps a summary only for the lifetime of that file verification. A changed identity, size
or timestamp invalidates it. No provider configuration or credentials are read by the native scan.
The project index expires on access after 30 seconds and keeps at most 12 projects within an estimated
48 MiB budget. It stores searchable prefixes of first messages. Visible rows and imports read the
full first message on demand when the prefix was truncated. External live sessions share one native
summary batch and one title lookup per scan. Their first messages use the same public display
limit as the history page. A provider's process registry takes precedence over the transcript
when it reports the activity of an owned session.

**Hand-over.** `nativeCommands` in the contract lists the command paths the binary owns: `control ask`, `control reply`, `control session`, `control ui`, `control complete`, `control request`, `control organize` (the two task changes a worker's token allows; the operator's `tasks update` stays TypeScript), `control transfer` and `control inspect` (whole groups) and `control runs complete` (one command of the `runs` group, whose other commands stay TypeScript). `cli/index.ts` finds the command words of the command line before it loads the command tree, reading through the options `aiws` and `aiws control` take before a command (`cli.rootOptions` and `cli.controlOptions` of the contract, which a test keeps equal to `program.ts` and `commands/control.ts`) and a `--`; the binary decides the same way, and both run the cases in `src/shared/contract/vectors/native-commands.json`. On a match the CLI runs the binary (`shared/core/native-binary.ts`, which also owns where the binary is) with the whole command line and the same standard streams, passes on SIGINT, SIGTERM and SIGHUP (on Windows a console Ctrl+C reaches the binary itself), and ends with the binary's exit code or signal. The TypeScript CLI owns nothing of such a command: a command moves whole and its TypeScript implementation is deleted in the same change; `aiws control --help` names the binary's commands from the contract. Any other command starts no process.

**Forwarding.** The binary hands every command line it does not own to the TypeScript CLI of its package (`node <package>/dist/cli/index.js`, the package being two folders above `native/bin`) with the same arguments, standard streams and exit code; on Linux and macOS the CLI replaces the binary's process. So `aiws` can be the binary for agents and workers:

- A native run puts the binary's folder first on the agent's `PATH` (`withNativeBinaryFirst`, applied by the native execution backend). An agent waiting in `aiws control ask` holds the binary (a few MB) instead of a Node.js process, and its other `aiws` commands still work.
- In the server and worker images `/usr/local/bin/aiws` links to `/app/native/bin/aiws`, so the Kubernetes Job and Docker workers run the binary's commands directly; the server image runs the rest through Node.js, and the worker image has no TypeScript CLI to forward to. The UI image holds the binary alone at that path and runs `aiws control ui`.
- The binary marks the CLI it starts with `AIWS_NATIVE_FORWARDED`; the CLI then refuses to hand a command back (a binary and a CLI from different builds would call each other forever) and removes the variable, so the processes it starts do not inherit it.

People still reach the TypeScript CLI through `npm link`; it hands the binary's commands over as above.

**Shared constants.** A value both sides need (the run input limits, header and variable names, ports, timeouts, the UI server's tables) is written only in `src/shared/contract/native-contract.json`. TypeScript reads it through `shared/contract/native-contract.ts`; the module that owns the concept re-exports it under its usual name (`RUN_INPUT_LIMITS` in `run-transfer-protocol.ts`, `CLIENT_HEADER` in `control-endpoint.ts`, `SECURITY_HEADERS` in `http/request.ts`). Rust gets one constant per value: `transfer.runInputLimits.files` becomes `aiws_contract::transfer::run_input_limits::FILES`, and an object whose keys are not names (`http.securityHeaders`) becomes a slice of pairs. `shared/tests/native-contract.test.ts` fails when a TypeScript file defines one of these values itself, and the `aiws-contract` tests fail when the constants differ from the file.

**Shared vectors.** Logic both sides implement is pinned by cases in `src/shared/contract/vectors/` that vitest and `cargo test` both run, not by prose: the command lines the binary owns (`native-commands.json`), and for the UI server how a request target becomes a path (`request-path.json`), the loopback `Host` check (`host-guard.json`), the client behind trusted proxies (`request-client.json`) and which paths go to the service (`service-paths.json`). Change a rule on one side, add its case there, and the other side's test fails until it agrees.

**UI server.** `aiws control ui` (`crates/aiws-ui`) serves the UI's files from the package (`control-ui/`, the bundle in `dist/ui-bundle`, vendor files from `node_modules`) with the service's headers, validators and gzip, and forwards the service's paths, the event stream and the voice WebSocket to the controller. Everything it shares with the combined service comes from the contract (`http`, `staticAssets`, `uiServer`) and the vectors above; `control-server/tests/control-ui-server.test.ts` runs the binary in front of the real service. It runs on hyper 1 with a single-threaded tokio runtime: one thread serves every connection, so a browser's open event stream, a WebSocket and a burst of API calls cost a few KB each instead of a thread, and it held 6.5 MB idle and 10 MB under load (page, event stream, 200 API calls) where the Node.js server held 70 and 95 MB. The binary grew from 0.95 to 1.5 MB. Both servers match explicit gzip codings with positive quality using `staticAssets.gzipPattern` (`vectors/gzip.json`). Requests for the same cached file version in the combined server share one read and gzip. In the separate UI server, static assets use one blocking task at a time so disk reads, hashing and gzip leave that network thread available. Plain HEAD requests for files other than the page use the file size, and gzip requests read the source only on a cache miss (the page needs its content hash). The client to the controller keeps up to eight idle connections and expires them with the pool timer. It uses hyper-util's pooled client with TLS from the operating system as above (hyper-tls on Windows, hyper-rustls elsewhere). On Windows a connection to a closed loopback port takes about 2 seconds to fail (Windows retries the SYN; Node.js turns that off with an ioctl the workspace's `unsafe_code = "forbid"` rules out), so a stopped local controller answers 502 after 2 seconds instead of at once.

On Windows with the GNU release build, 100 sequential gzip GETs of a warmed 8 MiB repeated-byte script on loopback took 242 ms on `1d894bc` and 19 ms with the lazy reads (median of three batches, Node 26 HTTP client). The same test with 8 KiB went from 17 to 27 ms per batch, including the cost of scheduling the blocking task. A health check sent 8 ms into the first gzip request for an 8 MiB random file took 215 ms before and 1 ms after in a single trial.

## Tests

```bash
cd src
npm run typecheck
npx vitest run control-server/tests cli/tests shared/tests
npm run test:server
npm run test:cli
npm run test:ui
```

UI tests (`src/control-ui/tests`) are slow. Run only the tests related to your change:

```bash
npx vitest run control-ui/tests -t "<test name>"
```

The UI tests run the separate files. To run the same tests against the production bundle, build first and point `AIWS_UI_TEST_BUNDLE` at it; a bundle older than the files fails the run:

```bash
npm run build
AIWS_UI_TEST_BUNDLE=dist/ui-bundle npx vitest run control-ui/tests/control-ui.test.ts -t "<test name>"
```

`shared/tests/native-binary.test.ts` builds the binary as `npm run build` does and runs the CLI entry with a contract that lists commands, so it checks the hand-over end to end. Without cargo it skips those tests and says so in their name; everything else runs without the Rust toolchain.

The Rust workspace has its own checks; run them in `rust/` when you change it or the contract:

```bash
cd rust
cargo fmt --all --check
cargo clippy --all-targets --locked -- -D warnings
cargo test --locked
```

`.github/workflows/rust.yml` runs them on Linux, Windows and macOS, and once more on Windows with the GNU host toolchain and no C compiler on PATH (so a crate that compiles C fails there as it would on a machine without Visual Studio), and builds the release binary for the six platforms: Linux x64 and arm64 (static musl, linked with [cargo-zigbuild](https://github.com/rust-cross/cargo-zigbuild)), Windows x64 and arm64 (MSVC) and macOS x64 and arm64. It only checks; nothing is published.

The Helm chart tests (`control-server/tests/control-helm-chart.test.ts`) render the chart and are skipped when `helm` is not on `PATH`; `.github/workflows/helm-chart.yml` runs them in CI together with `helm lint` and kubeconform. See [Kubernetes Deployment](Kubernetes-Deployment#checks).

Checks that need a logged-in provider or Docker are separate and are not part of `npm test`: `test:provider`, `test:pty`, `test:planning`, `test:draft`, `test:history`, `test:subagents`, `test:docker`. They can consume real quota.

## Rules for changes

The full rules are in [`AGENTS.md`](https://github.com/demirmusa/ai-agent-workspace/blob/main/AGENTS.md); `CLAUDE.md` imports the same file, so coding agents follow them too. The core idea: every concept has exactly one owner, and everything else reads it from there.

| Rule | In practice |
|---|---|
| No duplicated code | Shared helpers live in `src/shared/core/*` or the owning module. If you find a second copy, move it to one place and update the callers |
| Providers come from one place | Each AI provider is a single `IAIProvider` class under `src/control-server/ai-providers/`, registered in `AIProvidersService`. No `provider === 'claude'` branches or hand-written provider lists elsewhere; add the behavior to the provider class |
| Theme comes from one place | Colors, fonts, shadows and shared sizes are defined only in the theme block at the top of `src/control-ui/styles.css` (`:root` and `:root[data-theme=light]`). Components use those tokens only: no raw hex/rgb colors, no theme-specific component rules. A new color is added to both themes. Brand colors are the only exception |
| One stylesheet per component | Change a component's rule in its own file under `styles/`; do not override it from another file |
| One look per component | All windows open with `showModal` (`app/modal.js`) and the `.app-modal` frame. Menus and popovers carry the `popup-menu` class and use `AIWSUI.menuNavigate` for keyboard navigation |
| No duplicated front-end helpers | `esc`, `copyText` and menu navigation live in `ui-common.js` (`window.AIWSUI`). Translations go through `i18n.js` and `translations-en.js`. `AIWSI18n.template` does not escape: pass every value that enters HTML through `esc` |
| Classic scripts and load order | UI files share one global scope and load in the order listed in `index.html`, the only list of them; the production bundle joins them in that order. A file may use only what earlier files declared; place new files accordingly and never declare the same top-level name twice. Every script is strict code (`'use strict'` at its top or its wrapper's), because the bundle is one strict script |
| Plugins come from one place | Server code in `plugins.ts` and `plugin-*.ts`, UI extension points in `control-ui/plugin-host/*`. `app/*` only calls the host's hooks. Code hosts (GitHub and others) implement `code-hosts.ts`; the core reads `Project.connection` and `Task.workItem` and has no GitHub branches. When you add or change an extension point, update the [Plugins and Themes](Plugins-and-Themes) page (`wiki/Plugins-and-Themes.md`) and the `aiws-plugin-development` skill in the same change |
| Shared constants with Rust | A value TypeScript and the Rust binary both need lives only in `src/shared/contract/native-contract.json`; owner modules re-export it, Rust reads it through `aiws-contract`. A command moves to Rust whole, never half |
| Do not fix by layering | Change the original rule or behavior instead of appending an override, and delete what became dead |

If a change cannot follow one of these rules, fix it in the same change or explain why.

## Architecture in brief

| Area | Folder | Entry point |
|---|---|---|
| Control server | `src/control-server` | `startControlServer()` in `server.ts`; `http/` only wires requests to the `ControlService` facade (`service.ts`), which delegates to `service/*`. `ui: false` serves no UI; `aiws control ui` (`rust/crates/aiws-ui`) then serves it apart and forwards the service's paths (`isServicePath` in `http/static-assets.ts`, from `staticAssets.servicePathPrefixes` and `pluginAssetPattern` of the contract) |
| UI | `src/control-ui` | `index.html` loads classic scripts in order, ending with `app/main.js`; production serves them as one bundle (see [UI bundle](#ui-bundle)) |
| Desktop app | `src/desktop-app` | `main.ts` starts the control server in a utility process and opens windows on it, or on the connection `connections.ts` holds (the saved remote services and `AIWS_CONTROL_URL`); `connection-session.ts` applies a connection's token and trusted certificate to the window session and tests connections; `desktop-language.ts` holds the interface language the pages report, for the tray menu |
| CLI | `src/cli` | `index.ts` and `program.ts`; `commands/control` is the HTTP client behind `aiws control` |
| Shared code | `src/shared` | `config/`, `core/`, `git/`, `github/` |
| Runner runtime | `src/runtime`, `src/templates`, `src/assets` | `aiws init` and `aiws up` |

State lives in SQLite (`store.ts`) plus `settings.json` (see [Saves and broadcasts](#saves-and-broadcasts)); a terminal replay that has to be cut is cut by `replay-cut.ts`, which redraws the dropped part with `@xterm/headless`, the Agent Console's emulator without a window. Agent processes are started by `runner.ts`, which builds the provider's command line and hands it to the run's execution backend (see [Execution backends](#execution-backends)): the native backend runs it in the shared PTY host (`pty-hosts.ts` on the service side, `pty-host.ts` the host process; one for every terminal) or directly as a stream, the Docker backend in a worker container. One watchdog (`process-supervisor.ts`) ends what the service started outside the PTY host when the service dies. The UI talks to the server over HTTP, server-sent events and one WebSocket for voice. See [HTTP API](HTTP-API) and [Configuration](Configuration).

### Saves and broadcasts

The service keeps the state in memory, except the tasks, runs and questions that are not live (see below), and changes it in place. After a change it calls `ctx.changed(change)` (the broadcaster's `changed`, which also calls the store's `scheduleSave`): a save is scheduled 150 ms later and a state broadcast within 40 ms. Neither serializes the whole state again. The store's change journal (`StateChanges` in `control-server/state-changes.ts`) records which records changed, and the scheduled save writes only their rows (see [Relational storage layer](#relational-storage-layer)).

The broadcast does not read these marks. It first commits the pending save (`store.commitPending()`), and then sends the records the commits changed. TEMP triggers on the store's connection (`db/change-capture.ts`) note every insert, update and delete of a record's rows, its child rows included, in `temp.changed_rows`; after each commit the store takes the notes and hands them to `store.onCommit` listeners. A commit outside a broadcast (a retried save, a sweep that found an unmarked change) schedules a broadcast; a terminal save goes out with the next one. Records the tables refused are sent from memory with every broadcast until they are stored. Only catalogs users reorder note a record whose position alone changed. The patch (`http/state-patches.ts`) sends each changed record the audience may see as `upsert` and the others as `remove`, plus the records whose view changes without a write (a running run's active time, a task's journal summary). It keeps no copy of the records; only the small top-level values are compared with the text last sent. Records keep their place on the client and new ones are appended, as in the service; only projects, agents, skills, workflows and schedules, which users reorder, carry their `order` when a record of theirs moved. Server plugin events (`task.created`, `task.statusChanged`, `run.finished` and so on) come from the same notes, which keep each record's status and update time from before the first change. Full broadcasts keep the live state separate from historical updates (`records.<collection>.upsert`) and include creation and removal IDs even on the first broadcast after a stream opens. A task or project deletion flushes pending events before removing runs. A run that ends before its first broadcast emits both start and finish events. The state also carries `projectStats` (`db/project-stats.ts`): grouped SQL counts for tasks, milestones and distinct labelled tasks. A run-only commit refreshes only the number of running agents.

### Finding tasks, runs and questions

Converting a terminal without an assigned session ID checks the IDs of at most 100 recent sessions after the history scan. `WorkRecords.runSessionIds` overlays pending edits and deletions on the indexed run lookup. The `resumedSession` task query uses the provider and session ID for duplicate detection and continuation reuse. History file UUIDs are compared without regard to case. A task continuation uses the same index and checks the exact ID because providers can issue case-sensitive session IDs.

On Windows with Node 26, 100 lookups of 100 candidate IDs took 4.3 ms before and after with 30 runs, and fell from 281 ms to 4.5 ms with 3,000 runs. Finding the continuation among 3,000 tasks took 0.9 ms, down from 130 ms, and loaded one task. Medians of three freshly opened synthetic stores with one run per task, 1 KiB descriptions, one matching ID and no filesystem scan.

Service code never scans `state.tasks`, `state.runs` or `state.questions`. `work-records.ts` (`store.records`, `ctx.records` in the service) is the one owner of finding, adding and removing them: `task(id)`, `run(id)`, `question(id)`, `tasks({ projectId, statuses, archived, workItemNumber, withField, dependsOnAny, awaitingDelivery, awaitingSlot, … })`, `runs({ taskId, taskIds, ids, unfinished, startedSince })`, `questions({ taskId, taskIds, runId, status })`, `latestRun`, `runUsage` (SQL totals combined with unsaved runs), `has`, `addTasks`, `addRun`, `addQuestion` and `removeTasks`. Memory holds only the working set: the live records (`liveRecords`, below), read at startup by `db/work-queries.ts` `liveIds` with at most two indexed latest-run lookups per newly live task, plus the records taken since the last eviction. A query matches the records in memory in memory and asks the database (`db/work-queries.ts`) for the others; those it finds are read into memory (`StateTables.load`) and come back in collection order. A record that left memory while code still holds it comes back as the same instance (a `WeakRef` per id), and a record that `changed` names after it left (an edit after an await) comes back into memory, so the save writes it; a `full` change and an explicit `store.save()` bring back every record still held that differs from its rows, and each eviction compares the held records with what their rows held when they left: one edited without a mark is reported as a missed mark, read back and saved. After each save, and a second after records were read, `evict` drops every record that is neither live nor taken this turn. A record not stored yet, refused by the tables, or whose rows differ from it stays; one that differs without a mark is reported as a missed mark and saved first. A removed task, run or question that is not deleted yet is never read back; `removeTasks` finds the stored runs and questions of the tasks in the database, so their rows and replays go too, and store maintenance looks up a replay's run in memory or the database. Outside the change check a record looked up by id is also marked for the next save, so an edit nobody marked is still written. Under the change check (`VITEST`, `AIWS_DEBUG_STATE_DIFF=1`) the database also answers for the records in memory, and a record whose answer differs from the in-memory filter although nothing marked it is reported as a missed mark; at startup the working set is compared with `liveRecords` of the whole stored state. `ctx.busyRuns()` lists the runs that hold a workspace or a slot (unfinished, or with a process). A query reads every record it matches outside memory in full, so a loop that runs each second asks only for the records it can act on: the delivery tick reads the tasks `awaitingDelivery` (something to deliver and a delivery not yet settled), not every done task with its run, and the ready queue the continuations that hold a slot (`awaitingSlot`) and, while a ready task waits, the blocked open tasks that raise priorities (`priorityTasks`, kept until a commit changes tasks). Only `store.ts`, `state-view.ts` (which defines the live state) and `work-records.ts` read the arrays themselves.

### Live state and pages

Clients do not receive every record. The state view (`service/state-view.ts`, `liveRecords`) holds the live work: tasks that are not archived and are `ready`, `running`, `waiting`, `paused`, `review` or `completing`; runs that have not ended or still have a process, plus the latest run (and latest agent run) of each live task; pending questions; and the tasks and runs those belong to. `GET /api/state?all=1` and `ControlService.snapshot()` still hold everything, read from the database page reader (`allTasks`, `allRuns`, `allQuestions`) without bringing the records into memory. The same live set is the service's working set in memory (`store.state`); a task's run usage (`taskRunUsage`) sums the stored usage of the runs that are not in memory (`records.usageRuns`).

Everything else is read from the database a page at a time: `db/record-pages.ts` owns the SQL (keyset paging newest first with the id as the tie-breaker, `total`, the search through the `aiws_fold` and `aiws_task_key` functions registered on the connection, which fold text as the UI's `searchFold` does), `http/page-query.ts` parses the query parameters and narrows them to the caller's projects, and `store.pages()` commits the pending save before a read. The same pages serve `GET /api/tasks`, `/api/runs`, `/api/questions`, the CLI (`aiws control tasks|runs|questions list`, which follow `nextCursor`) and the plugin API (`tasks.query()`, `runs.query()`).

Concurrent calls to `refresh()` in one turn share a state read. Calls arriving during that read share a subsequent one so a write that just completed is reflected. Outdated revisions and responses spanning a stream disconnect are retried. With two bursts of 50 callers, the second while the first read was still in flight, a synthetic 8,216-byte response was fetched twice (16,432 bytes) instead of 100 times (821,600 bytes). A single refresh still reads once. The fixture used the UI refresh code with a simulated transport.

A new event stream establishes a new revision baseline even if the controller restarted at a lower revision. A state response from the previous connection cannot replace it. When project visibility or system access shrinks, the browser immediately drops restricted records, closes affected panes and editor models, and discards cached journal entries before calling plugins. A reconnect that supplied only journal deltas then reads a fresh authorized tail. Still-accessible editor drafts and the paging position of unaffected views survive.

Clocks and polling jobs share a timer per period through `AIWSUI.visibleInterval`. Hidden windows stop these timers and cancel queued renders. The live event stream still applies changes and sends notifications. A visible window redraws from current state and restarts the timers.

The sidebar reads terminal indicators from `projectTerminalStatus` and `shells` events. The UI fetches lists for the open project and task detail as needed. The All projects Terminal tab reads the open workspace's projects that have terminals. A reconnect refreshes workspaces already opened. Overlapping events share a follow-up read, and hidden tabs defer the read until visible.

On a board with 10 or 500 synthetic projects without terminals, the terminal prefetch step created 10 or 500 workspaces and sent as many list requests before this change. Both counts fell to zero. The step took 12.4 and 355.0 ms before, 0.23 and 0.22 ms after (median of three warmed runs on Windows using happy-dom with the UI workspace code, empty saved layouts and a simulated transport). These times exclude network latency and the rest of the board render.

A broadcast sends the changed records outside the live state as well (`StateBroadcaster` asks `ControlService.changedRecords` for their views), so a client keeps the records it loaded current. In the UI, `app/task-pages.js` owns everything that reads non-live records: the board's paged columns (backlog, failed, done and cancelled; the archive) with their "load more" buttons and counts, an opened task's runs and questions, tasks a card or link names (`loadTasksById`, `revealTask`), and the Live sessions list of up to eight distinct tasks that finished in the last 24 hours. The latter uses `recentTasks` to walk an index ordered by finish time, stopping once it has the requested number of visible tasks. They go into the same `state.tasks`, `state.runs` and `state.questions`, so selectors read whatever is loaded. A state read (`refresh()`) keeps them. The first state of a new event stream connection checks held ids against the database and refreshes the first pages. A project's Sessions tab asks for `links=1` when visible. The importer looks up provider and session id in indexed task and run fields, merges pending edits and includes task summaries on that page. The UI retrieves archived tasks on click and releases the session pages on navigation. On Windows with Node 26.13, a synthetic page linked through the last 30 managed runs of 3,000 completed tasks took 9,713 ms before and 8.4 ms after this change to reconcile. The corresponding times with 30 tasks were 21.6 ms and 10.8 ms. These are medians of three runs with a freshly reopened store, one run per task, 1 KiB each of description and reply, and no filesystem scan. The larger case loaded 30 tasks and zero runs in place of 3,000 tasks and 3,000 runs. Counts that must cover every task come from `projectStats` (sidebar, dashboard, column counts through each page's `total`).

The dashboard reads one aggregate response from `GET /api/dashboard` for the selected workspace, period and browser time zone. Current work, questions and project status counts come from the live state. Charts receive already grouped totals. The browser keeps one response, coalesces changes affecting the totals and cancels outstanding requests on navigation or range changes. Clock and journal updates alone do not refresh the dashboard. A single timeout tracks the next rolling expiry or local midnight while the dashboard is open. Closely spaced rolling expiries are grouped within a minute.

The list view, project columns and overview swimlanes use `app/task-window.js` for groups of 80 or more loaded tasks. It mounts the viewport with a five-row margin, retaining the ends for keyboard navigation and any focused or dragged row. A ResizeObserver measures real heights, including plugin badges. Prefix sums let the view find the visible range without scanning the whole group on scroll. Range selection, select all and ready queue reordering use the full filtered order. The page controls still decide which historical tasks are read.

In headless Chrome 159 on Windows, rendering and laying out a synthetic list of 3,000 loaded tasks took 190.5 ms with all 3,000 rows mounted and 1.7 ms with 24 mounted. A list of 30 tasks took 2.0 and 1.6 ms respectively, with every row mounted in both runs. Each number is the median of three warm draws in a 680 px workspace, using the list renderer and its styles with fixed task metadata. The test also scrolled to the midpoint and verified a task was present at the viewport. These figures exclude HTTP, state loading and other panels.

Board cards request the newest run and newest agent run per task with `/api/runs?taskId=…&latest=1`. The client also resolves a missing `currentRunId` directly. The task panel reads 50 runs and questions at a time. Its earlier-records button requests the previous pages, independently of the journal. Closing the last panel or floating console cancels pending reads and releases rows owned only by that detail. Cards, live records and other active views keep their rows. The timeline adds runs only for the selected time window and discards their prompts and replies after each page. Moving beyond the window cancels outstanding reads and replaces the cached bars.

On Windows with Node 26.13, a synthetic page of 50 completed tasks with 200 completed agent runs each and a 1 KiB reply per run returned 50 run pages (12,934,003 bytes) before this change and one page (64,710 bytes) after it. Median time fell from 356.3 to 3.7 ms. With two runs per task both returned one page, from 129,181 to 64,610 bytes and from 3.6 to 2.6 ms. These measurements cover the store query and JSON encode/decode on three freshly opened stores, excluding HTTP and browser rendering.

Every call to `changed` names what the code changed in place; the argument is required:

| Call | Means |
|---|---|
| `ctx.changed({ tasks: [task] })` | The task changed, with its runs and questions. Code that acts on one task uses this form |
| `ctx.changed({ runs: [run], projects: [projectId] })` | Exactly these records, by record or id. Every collection with ids (`projects`, `tasks`, `runs`, `terminals`, `questions`, `agents`, `skills`, `workflows`, `plannerMessages`, `schedules`) can be listed |
| `ctx.changed({})` | No record changed in place: only the journal (events, messages), a top-level value such as `settings`, or records that were added or removed |
| `ctx.changed({ full: true })` | Anything may have changed: the next save compares the whole state, and clients receive the newest journal page. Only for rare operations whose records are not known or whose journal entries were deleted: deleting tasks or a project, a test that edits the state directly, and the store after a failed write |

- Added, removed and reordered records need no mark: the save compares the ids.
- Top-level values that are not collections are small and always compared.
- The store's `scheduleSave(change)` takes the same argument. Its `changes.mark(change)` only records a change, without a save or a broadcast; typing into a terminal uses it.
- A run's growing terminal stream marks the run by itself.
- An explicit `store.save()` and the save on close compare everything.

A forgotten mark does not lose data. Each save also re-serializes a rotating 1/32 of the records, so an unmarked change is still written, and then broadcast, after at most 32 saves, and the save on close writes it. It is still a bug. In tests (`VITEST`) and with `AIWS_DEBUG_STATE_DIFF=1`, every save also runs the full comparison, uses its result, and reports each record that changed without a mark. In tests the report fails the run. A test that changes `store.state` directly marks the change itself with `store.scheduleSave({ ... })`, naming the records it pushed as well. Memory holds only the working set, so a test reads tasks, runs and questions through `store.records` (`tests/helpers/work-records.ts` `everyRecord` lists them all), not the state arrays.

The journal (events and task messages) is not part of the state: it lives in the database only (`store-journal.ts`, the store's `journal`). The service's `ctx.event` and `ctx.message` append to it; an entry gets its `seq` at once and waits in memory only until the next save, or until a read, which writes what waits first. Every reader asks the tables for what it needs: a task's or a run's entries (`eventsOf`, `messagesOf`), a page older than a cursor (`events`, `messages`), the entries after an SSE cursor (`since`). A state view carries only the newest page (`JOURNAL_PAGE`) and, on each task, its summary (`task.journal`: message count and newest events), read in batches for just the requested tasks. The journal caches at most one page, updates those summaries on append and invalidates them on deletion or retention. The broadcaster sends new entries to live clients as they are appended, with the cursor as the SSE `id`. An entry written by a save that rolls back waits again for the next one. Retention keeps the newest 200,000 events in the table. Deleting a task deletes its waiting entries at once and its stored journal in the save that deletes the task (`deleteTasks`), so a crash cannot leave a task without its journal. The SSE cursor carries an epoch of the service process: entries get their `seq` before they are written, so after a crash the same `seq` can name other entries, and a cursor of another process is never resumed.

The task information panel, its console and earlier agent sessions share the newest 300 events and 300 messages. “Load earlier entries” expands both journals by one page where available. Live output keeps the current window full. When new output moves the oldest entry past a page cursor, the next request uses that entry's id to continue within the same task. Expanded pages are released when the last view closes. The UI keeps up to eight small task journals warm alongside open views. An older completion or a reply needed for a run summary can be retrieved individually.

On Windows with Node 26.13, opening a synthetic journal with 10,000 events and 10,000 messages of 1 KiB each changed the first two response bodies from 23,137,782 to 694,262 bytes combined. Median store read and JSON round trip time across three fresh opens fell from 192.92 to 5.87 ms. With 30 entries of each kind, this took 1.05 and 0.94 ms respectively, with 69,282 and 69,302 bytes. These timings exclude HTTP and browser rendering.

Each open PTY run starts with the newest transcript page (200 records) and its selected subagent with 100. Older and latest controls replace that page. Live polling pauses when reading older output and stops for hidden consoles and completed PTYs. Native logs are read in 64 KiB blocks from the end, using the same public record filters as forward reads. When a single malformed row spans the page budget the reader scans only for a newline, one block at a time, to keep earlier and later records accessible.

With 10,000 synthetic 1 KiB user messages in a local JSONL file on Windows with Node 26.13, the initial transcript read went from 50 pages (12,010,978 bytes) to one (240,445 bytes). Median time to read and round-trip the JSON across three warm runs fell from 308.93 to 5.87 ms. At 30 messages the same measurement took 2.67 and 2.12 ms respectively, both 36,097 bytes. This measures the file reader and serialization, excluding agent discovery, HTTP and rendering.

A save that cannot store something does not stop the others. A record or journal entry the tables refuse is undone on its own savepoint, stays in memory and is written again by every following save, with a delay that doubles from one second up to a minute while anything is still refused; a save that fails as a whole is retried the same way. Each distinct problem is reported once (a process warning that names the record), not at every retry.

### Relational storage layer

`src/control-server/db/` holds the relational schema (version 2) of `control.db`. The layer stores no JSON: every field has a typed column or a child table, and the tables are `STRICT`, so other languages read and write them with plain SQL.

| File | Owns |
|---|---|
| `mapping.ts` | The mapping language and the codec. A record type is mapped once, in `aggregate<T>({ fields })`; the same definition gives the tables (`tableSql`), the rows (`encodeRecord`) and the record read back (`decodeRecord`). `Fields<T>` makes the compiler check that every field of the interface is mapped with the right type, and as optional or nullable exactly when the interface says so |
| `codecs/*.ts` | One mapping per record type: projects and workspaces, tasks, runs (project terminals share the `runs` table: no task, a `terminal_kind`), questions, planner messages, schedules, the catalog (agents, skills, workflows), the journals (events, task messages, audit), code host data and service data |
| `records.ts` | `Records<T>` reads and writes records. A read steps through the root and its child tables in key order and decodes each record from its own rows. `byKey` seeks child owners directly and checks a shared table's filter only for matching rows. SQLite returns arrays that fill a fresh `blankRow` (mapping.ts), copied from a flat template of nulls and numeric zeros. A read can also return a digest of each record's rows. Given the digest of a previous write or read, `put` skips unchanged parts. |
| `journal.ts` | Events and task messages, appended at the `seq` the store gave them and read a page at a time by that cursor through the `(task_id, seq)`, `(run_id, seq)` and `(project_id, type, seq)` indexes; each task's message count and newest events for the state view; the audit log, append-only with retention |
| `service-tables.ts` | The tables that are not records: `meta`, code host claims, remembered run script parameters (each value sealed on its own) |
| `schema.ts` | The table list, `createSchema`, connection settings and `ensureIndexes`, which installs missing indexes on earlier version 2 databases from the same mappings |
| `repositories.ts` | `openRepositories(db)`: one object with every table's reader and writer |
| `state-tables.ts` | `StateTables`: which part of `ControlState` goes to which table. It reads the state at startup and writes a save: for each record the save marked (or the rotating slice), `Records.put` with the digest of its last write, so a change to one task rewrites that task's root row and only the child tables whose part changed. Tasks, runs and questions keep the `position` they were stored at, and a new one is stored after the last; they are deleted only through `store.records.removeTasks` (a task with its runs and questions), never because they are missing from the arrays, and a removal whose save fails is done again by the next save. They leave memory through `evict` (the working set, above) and are read back with `load`; under the change check a stored task, run or question that left the array without either is reported. The other collections are held whole: reordered records update their `position`, and records that left the array are deleted. Deleted records take their child rows, runs and questions with them through the foreign keys. Top-level values (`generalWorkspace`, the code host watch, model catalogs) are rewritten when their content changed. A record whose project or task is already gone is not written. Each record is written on its own savepoint: one a column or constraint refuses is undone alone and the rest of the save is stored. The refused record keeps its last stored version on disk and its new one in memory, and every save writes it again until it can be stored; the journals are not part of the state (see below) |
| `backup.ts`, `migrate-v1.ts` | The [one-way v1 upgrade](Configuration#upgrading-to-the-relational-storage) first checks free disk space and creates `control.db.pre-v2` and `settings.json.pre-v2`. A write transaction checks SQLite's `data_version` against the backup, renames the old tables, creates the schema, converts and checks the data, drops the old tables and sets `user_version`. Built-in plugin migrations see the catalog and then separate batches of work records. The store derives missing labels from the new task tag rows. Journal entries retain their sequence numbers. A marker records any pending settings file update across crashes. An invalid record, unknown collection or unrecognized metadata aborts the transaction. Records missing their parent are named in the log and remain in the backup. |

Rules of the mapping:

- A list or a map is a child table (owner, `position`); a small struct is prefixed columns in its parent's row; a large or rarely read part (a run's execution snapshot, a task's conversation context) is a side table. Child rows go with their owner (`ON DELETE CASCADE`).
- An absent optional field and `null` stay apart: a nullable field that may also be absent has a `<column>_null` flag, an optional list, map or struct without a required column a `<name>_present` flag.
- Free-form data (plugin data, a connection's host fields, event data, audit details) is a value tree (`freeForm`): one row per value, array and object, at any depth, with its `node` number, its `parent` node, its `key` in an object or `position` in an array, its `type` (`null`, `boolean`, `number`, `string`, `array`, `object`) and `text_value` or `num_value`. It holds what JSON would: a number is a REAL (an f64, so every JavaScript number comes back exactly), a non-finite number is null, an undefined member is left out. An object is stored as its members; no rows is an empty object. A struct with known keys (`openStruct`) keeps them in typed columns and the rest, or a value that is not an object, in such a tree.
- A value the mapping cannot hold (a field it does not know, a wrong type, a bigint or a value that contains itself) throws `UnstorableValueError` with its path; nothing is dropped. Add the field to the interface and the mapping in the same change.
- A database created by this layer has a `records` view in place of the version 1 table, so a version that writes JSON records stops instead of running on the new tables.
- Terminal replays keep their version 1 tables (`terminal_chunks`, `terminal_replays`). The store writes them in the same transaction as the records. The hourly retention check seeks up to 500 replay IDs per page, reads screen sizes only for candidates and loads the resize history only for a cut. Database statistics combine each compressed row and any later chunks in SQL.
- Full saves and saves of terminal output share one transaction path. A failed `BEGIN` leaves the edits pending. Chunks stay in memory until `COMMIT` succeeds, so a retry can append any later output once. Trimming uses stored UTF-16 stream offsets and keeps the chunk that crosses the boundary, including when the text contains emoji.

`settings.json`, `auth.json` and `plugins.json` stay files.

## Execution backends

Where agents run is an execution backend: one class implementing `ExecutionBackend` (`src/control-server/execution-backends/types.ts`), registered in `ExecutionBackendsService` (`execution-backends/service.ts`). The registry is the only list of execution modes: settings validation, `AIWS_CONTROL_EXECUTION_MODE`, the execution mode list in **Settings → Execution** (`state.executionBackends`) and `aiws control settings set --execution-mode` read it. A backend's `name` is the English name the API and CLI show; its `label` is the Turkish source text that Settings → Execution translates through `AIWSI18n.text`, so a new backend adds its label's English entry to `src/control-ui/translations-en.js`. A run keeps the ID of the backend that started it in `Run.executionMode`. Built in are `native` (`native.ts`: the provider runs on this machine as the service's user), `docker` (`docker.ts`: each provider turn in its own `docker run --rm` worker container) and `kubernetes` (`kubernetes.ts`: each provider turn a Job in a cluster, see [Kubernetes workers](Configuration#kubernetes-workers)). `worker.ts` owns what every worker container gets, its paths and resource limits; Docker and Kubernetes read them from there.

| Part | What it does |
|---|---|
| `capabilities.host` | The agent runs on this machine as the service's user. Only then does a run keep the control token instead of a [run token](Security#run-tokens), resume or open host provider sessions, use provider accounts, get its session ID up front, take part in live sessions and share the main checkout's installed dependencies. |
| `capabilities.pause` | Runs can pause and resume; otherwise pausing is refused. |
| `capabilities.pty` | Runs can use an interactive terminal; otherwise every run streams its output. |
| `capabilities.maxConcurrent` (optional) | The highest [concurrency limit](Configuration#concurrency-limits) (global, team or project) the backend accepts; absent, 50 (`MACHINE_MAX_CONCURRENT`, one machine). Kubernetes allows 500. `executionBackends.concurrencyLimit(value, mode, subject)` validates every limit against it. |
| `capabilities.workloads` (optional) | The backend can list its workers (`workloads`). Only then do `GET /api/system/workers` and `GET /api/runs/:id/worker` answer (409 otherwise) and does the interface offer the workers screen. Kubernetes has it. |
| `agentPaths(run, project)` | The workspace, input folder (`prompt.md`, `agents.json`, `images/`) and skills folder as the agent sees them. Prompts, provider arguments (`LaunchContext.paths`), image attachments and the run's working directory use these. Docker: `/workspace`, `/run/aiws/input`, `/run/aiws/skills`. |
| `prepare(spec)` | Wraps the provider's command line and environment (`LaunchSpec`) into the command that starts on this machine: the provider itself (native) or `docker run ...`. |
| `launch(spec, prepared, callbacks)` | Starts it in stream or PTY mode and returns a `RuntimeHandle` (`stop`, `pause`, `resume`, terminal `input`/`resize`). Output and the end come back through the callbacks. `execution-backends/processes.ts` has the local primitives (`launchStream`, `launchPty`); a backend that drives a container passes a `ContainerControl`, so stop, pause and resume act on the container and the watchdog removes it if the service dies. |
| `reattach(spec, callbacks)` (optional) | After a service restart, attaches a run whose agent kept working elsewhere again, with a new run token. A backend without it loses its agents with the service: their runs are interrupted and continue as after any restart. When the service closes, a handle with `detach()` of such a backend is let go instead of stopped. |
| `cleanup(run)` (optional) | Removes what the backend kept for a run that ended for good (completed, failed, cancelled or interrupted). |
| `workloads(filter?)` (optional, with `capabilities.workloads`) | The backend's workers as they are now, leftovers no run follows included, or one run's (`{ runId }`): a `WorkloadsSnapshot` of `WorkerWorkload` records (`types.ts`; the shape is in [Workers](HTTP-API#workers)). `executionBackends.workloads(mode)` and `runWorker(run)` serve the two routes. Kubernetes lists its Jobs and pods by label, reads the events of workers that are not running and reuses the answer for one poll interval. |
| `assertRunFiles(dataDirectory)` (optional) | Refuses run files kept outside the data directory that cannot reach the agent (Docker with `AIWS_CONTROL_SKILLS_VOLUME` and a planning turn in a temporary folder). |

A backend whose workers share no disk with the service moves the workspace through the [workspace transfer](HTTP-API#workspace-transfer) endpoints (`service/run-transfer.ts`): the worker's init step runs `aiws control transfer download`, its finish step `aiws control transfer upload`. Such a backend reports `close` only once the finish step is over: until then the worker's run token can still upload a result after the run completed. `src/control-server/tests/control-run-transfer.test.ts` runs a task through a test backend of that kind up to the pull request. The Kubernetes backend is one: it talks to the cluster only through `KubernetesClient`, so `control-kubernetes-backend.test.ts` runs, streams, stops, fails and reattaches runs, and lists their workers, against a fake cluster. The real client (`kubernetes-client.ts`) makes the few API calls the backend needs over `node:http(s)` with the Kubernetes object types it reads, and `kubernetes-config.ts` finds the cluster and its credentials the way kubectl does (KUBECONFIG, `~/.kube/config`, the pod's service account; tokens, client certificates, exec credential plugins, `proxy-url`); `control-kubernetes-client.test.ts` covers both. There is no Kubernetes client library: its generated models and dependencies cost the service about 55 MB of memory.

A backend that runs workers reads what they get from `execution-backends/worker.ts`, the one owner of worker paths (`WORKER_PATHS`), the worker user (`WORKER_USER`) and the worker settings: `resolveWorker(settings, project)` merges a project's overrides (`Project.worker`) with the global defaults (`dockerImage`, `worker`) into `RuntimeOptions.worker` (image, CPU and memory requests and limits as Kubernetes quantities, process limit, run timeout). The same module validates the values and decides when a project's image needs a system administrator (`workerChangeNeedsSystem`, used by the `PATCH projects/:project` permission rule). Docker turns the spec into `docker run` flags, Kubernetes into the Job's resources and deadline; see [Worker image and resources](Configuration#worker-image-and-resources).

The core never compares execution mode IDs: it asks `executionBackends.capabilities(mode)` (an unregistered mode, such as a run of a removed backend, can do nothing) or the run's backend. To add a backend, implement `ExecutionBackend` and register it; `src/control-server/tests/control-execution-backends.test.ts` registers a remote test backend from a test, without touching the core, and runs, stops, restarts and reattaches runs through it.

## Adding a voice provider

Voice dictation sends microphone audio (16 kHz, mono, 16-bit PCM) from the browser to `/api/voice`, where `VoiceRelay` (`src/control-server/voice.ts`) forwards it to the selected provider's own speech service. To add a provider:

1. Find out how the provider's speech service works (address, authentication, audio format, message format) from its own client. Do not guess the protocol.
2. In `src/control-server/ai-providers/<provider>.ts`, write a `VoiceSource` (see `ai-providers/voice.ts`). `open(context, options, handlers)` connects and returns a `VoiceConnection` with `send(pcm)`, `finish()` and `close()`. Read the provider's login from `context.dir`, report text with `handlers.onTranscript(text, final)`, errors with `onError(message)` and the end with `onClose()`. Throw a `ControlError` when there is no valid login; its message is shown to the user.
3. Set `override readonly voice = voice;` on the provider class. The settings list, the UI and the relay pick it up from the provider registry; do not branch on the provider id anywhere else.
4. Test the protocol translation, for example against a fake WebSocket server. `src/control-server/tests/control-voice.test.ts` covers the relay with a fake `VoiceSource`.

The provider's credentials are read only on the server and never reach the browser.
## Adding things

- **A provider:** add one class under `src/control-server/ai-providers/` and register it; settings, model lists, detection, usage, the CLI and the UI read from the registry.
- **An execution backend:** add one class under `src/control-server/execution-backends/` and register it in `ExecutionBackendsService`; see [Execution backends](#execution-backends).
- **A UI feature:** a new file under `src/control-ui/app/` (and a stylesheet under `styles/`), placed in `index.html` after the files it depends on.
- **A built-in plugin:** a folder under `src/assets/plugins`; server code compiled with AIWS (such as a code host) goes under `src/plugins/<name>` and is listed in `src/plugins/index.ts`.
- **A code host:** implement `CodeHostProvider` (`src/control-server/code-hosts.ts`) and register it from a plugin's server code with `context.codeHosts.register`; see [Plugins and Themes](Plugins-and-Themes#code-hosts).
- **Sign-in and the request's principal:** `src/control-server/auth/` owns them (`authentication.ts`: sessions, CSRF, bootstrap and break-glass tokens, `RouteContext.principal`; `oidc.ts`: the OpenID Connect relying party). A code host signs people in through its `signIn` capability. Tests run against the mock provider in `control-server/tests/helpers/mock-oidc.ts`, with the shared setup of `control-server/tests/helpers/sign-in.ts`.
- **API tokens:** `src/control-server/auth/api-tokens.ts` owns personal and service tokens: creating (shown once), listing, revoking and verifying them (digest only, constant time). `Authentication.authenticate` verifies them as bearers next to the control token; `Permissions` narrows them by scope (`requiredScope`, `ACTION_SCOPES`) and `Access` carries the scopes to the state and the stream. `actingUser` and `actorOf` in `authentication.ts` name the person and the actor of a request for every principal. The UI is `control-ui/app/api-tokens.js`, the CLI `cli/commands/control/tokens.ts`; tests in `control-server/tests/control-api-tokens.test.ts`.
- **Users, teams and roles:** `src/control-server/auth/directory.ts` owns them: memberships (by hand, group mappings, the role for everyone), who may change them, and which team owns a project (`teamOf`; `project.teamId`, absent for the default team). `auth/store.ts` only stores teams in `auth.json`. Permission checks ask the directory instead of reading teams themselves. The UI is `control-ui/app/team-admin.js`.
- **Audit log:** `src/control-server/audit-log.ts` is the one writer (`AuditLog.record`); `store.ts` keeps the append-only `audit` table. The server runs every request inside `auditOrigin` with its principal and client, so a record names who did it and from where without passing them along. Service actions of the API are recorded centrally once the request succeeded, by the route's rule in `http/routes/audit-rules.ts`; sign-in, tokens and the directory record their own events through `service.audit`, code host triggers through `CodeHostSync`, and the writes delivery makes to a code host with the service's credential (push, pull request, branch deletion) through `TaskDelivery` in `service/delivery.ts`, with the service as the actor (`SERVICE_ORIGIN`). Never put audit records into the state or the journal. The UI is `control-ui/app/audit-log.js`, the CLI `cli/commands/control/audit.ts`; tests in `control-server/tests/control-audit.test.ts`.
- **An API route:** declare it in the module of its resource under `src/control-server/http/routes/` with `route(method, path, handler)`, where `path` is a pattern after `/api/` such as `tasks/:task/run` (`http/route-pattern.ts`; the router picks the most specific pattern). Then declare who may call it in `http/routes/permissions.ts` (`METHOD path` → permission). Name the path segment of a project, task, run, question or schedule `:project`, `:task`, `:run`, `:question` or `:schedule`: that is how a project action finds its project. A route without a permission is refused for everyone, and `control-server/tests/control-permissions.test.ts` lists it. Every route that is not a GET also needs an entry in `http/routes/audit-rules.ts`: a rule that says how the audit log records it, or `null` (`control-server/tests/control-audit.test.ts` lists a missing one). If a run token must reach the route, add it to the grant's routes in `run-tokens.ts`.
- **Permissions:** `src/control-server/auth/permissions.ts` is the one check every route and the event stream go through: what each project action needs (`PROJECT_ACTIONS`), what a principal may see (`Access`), and the filtered state and stream messages. `http/state-stream.ts` groups event stream listeners by their access, and builds one patch per group and broadcast. The UI hides and disables controls through `control-ui/app/access.js`, which reads `state.access`; give a new control that a viewer may not use a selector there.
- **An extension point:** `control-ui/plugin-host/*`, plus the documentation and skill updates mentioned above.

## Performance

The complete `GET /api/state?all=1` download flushes pending saves and opens one read-only SQLite snapshot. It returns committed tasks, runs and questions in collection order with the usual project visibility rules. It reads a batch at a time, waits for the network and releases the snapshot on completion, disconnect or the transfer deadline. An edit refused by storage is absent until a successful commit. The normal live endpoint and paged history remain the preferred reads for interactive clients.

An SSE connection receives a random `subscription` value on its initial state frame. Clients can narrow terminal output with `PUT /api/events` and a body like `{"subscription":"…","terminals":["run_123"]}`. The filter expires on disconnect. The normal permission check still applies. Clients that omit the request continue to receive every authorized terminal. The UI sends the IDs of its mounted views, waits for acknowledgement before reading replay and reconnects with the original feed if the proxy refuses the request. One shared heartbeat exists only while a client is connected. A closed connection releases its listener and the last listener releases its state comparison data immediately.

Performance work is measured before and after with the same tool and the same scenario, so the results of different changes can be compared.

### Isolated controller comparison

Build both revisions, then run the same `src/scripts/perf-workload.mjs` from each revision's built `src` directory.
Use an absolute path to the newer script on a revision that predates it. Pass the baseline's built `src` directory
as the last argument in both runs to include the cost of installing any new indexes at startup.

```bash
node --expose-gc --max-semi-space-size=4 scripts/perf-workload.mjs 100 /path/to/baseline/src
node --expose-gc --max-semi-space-size=4 scripts/perf-workload.mjs 20000 /path/to/baseline/src
```

The Controller performance workflow checks 100 and 10,000 records per collection on controller PRs. Run it manually for 100,000 and 1,000,000 and simulated worker output. The script measures full SQL grouping (`stats`), a committed tag edit plus counter refresh (`edit`), process CPU time in milliseconds, memory in MiB and serialized live response bytes. Set `AIWS_PERF_CHECK=1` for the PR budgets on the two small fixtures. These broad ceilings detect regressions on shared runners. Compare timing trends on the same machine.

For a soak run on a dedicated host, use the following from a built `src` folder. Use 259200 seconds for 72 hours. Each simulated worker appends one event per round. Every round commits the batch, checks the persisted sequence range before normal retention removes older output, then reads live state. This tests the controller callback load without starting containers or making network calls. Every 300 rounds the process logs memory to stderr. Allow disk space for the growing journal.

```sh
AIWS_PERF_WORKERS=10 AIWS_PERF_SECONDS=86400 node --expose-gc --max-semi-space-size=4 scripts/perf-workload.mjs 100
```

Each invocation creates a temporary home, repository and database. A fresh child opens the generated data with
scheduling disabled, uses the service directly without an HTTP listener, and closes it before the parent removes
the fixture. Omit the final argument to seed with the current build. Use the same Node version and OS throughout.

The December 2026 comparison used Windows, an i7-14700HX and Node 26.13.0. Each size has that many tasks, ended
runs, answered questions, events and messages **per collection**. One task is in review and owns every run and
question. Half the tasks are done and the remainder are in backlog. Each task has two tags, a 350-character
description, one message and one event. This exercises both long single-task histories and a wide board.

The table reports medians across three fresh processes per size and revision, alternating run order. The baseline
was `1d894bc` and the revised controller was `ac25dc9`. Time is in milliseconds unless otherwise marked.

| Measurement | 100 before | 100 after | 20,000 before | 20,000 after |
|---|---:|---:|---:|---:|
| Service constructor | 59.7 | 53.1 | 674.9 | 276.1 |
| Task objects retained at startup | 51 | 1 | 10,001 | 1 |
| First live state with JSON encoding | 3.33 | 2.24 | 381.4 | 67.8 |
| Warm live state with JSON encoding | 0.365 | 0.107 | 66.213 | 0.118 |
| Warm page of 50 done tasks in update order | 1.41 | 1.17 | 21.01 | 1.49 |
| Warm idle tick | 0.133 | 0.028 | 55.004 | 0.033 |
| SQLite read calls per warm idle tick | 7 | 0 | 7 | 0 |
| RSS after forced GC, MiB | 92.07 | 92.61 | 244.50 | 100.31 |
| JS heap after forced GC, MiB | 17.75 | 17.68 | 43.11 | 17.69 |
| Full project statistics recomputation | 0.34 | 0.20 | 217.25 | 56.26 |
| First dependency search | 3.69 | 0.75 | 742.74 | 13.55 |
| Task objects after search | 100 | 1 | 20,000 | 1 |
| Database pages including free pages, MiB | 1.01 | 1.09 | 27.65 | 33.57 |

Warm timings use the median of 11 calls within each process, or five for forced statistics recomputation.
The state measurement serializes `publicState(false)` without the journal. The idle probe counts synchronous
SQLite statement reads during consecutive calls to `tick()`. Scheduled maintenance, real agents, HTTP traffic
and browser rendering are outside this measurement. The memory sample precedes the search for `t1` with a limit
of ten. RSS is a point sample, so a sub-MiB difference in a small process should be treated as noise.

The new indexes consume extra disk space. Sharing a covering index between the board and project status counts
saved 0.82 MiB in the large case. The service reuses the most recent bounded SQL usage page until the run table or
working set changes. In-memory counters are added on every read. A full export, the first aggregation and a search
for arbitrary title substrings can still cost more as history grows.

**Scaling up to one million tasks.** A second Windows and Node 26.13.0 run compared `e2c7cdf` with
`6b09e16` on separate copies of the same generated databases. Each cell shows before → after in milliseconds
unless marked otherwise. This is one fresh process per revision and size, with repeated warm calls as above.
Forced grouping and committed edits used three repeats at one million records and
five at 100,000. The million-task copies had already applied normal retention to the generated event log,
leaving 200,000 events. Each process loaded one task and its latest run. Warm idle ticks made zero SQL reads.

| Measurement | 100 | 10,000 | 100,000 | 1,000,000 |
|---|---:|---:|---:|---:|
| Constructor including new indexes | 53 → 57 | 78 → 73 | 420 → 333 | 2,619 → 4,776 |
| First live response | 2.74 → 4.11 | 36.6 → 35.2 | 436 → 317 | 6,982 → 6,766 |
| Warm live response | 0.125 → 0.116 | 0.154 → 0.136 | 0.149 → 0.133 | 0.256 → 0.212 |
| Warm page of 50 done tasks | 1.42 → 1.46 | 1.64 → 1.30 | 3.08 → 1.13 | 75.34 → 2.34 |
| Dependency search for `t1` | 0.88 → 0.79 | 4.75 → 0.92 | 171.54 → 0.91 | 1,661 → 1.79 |
| Save one tag change and refresh counts | 0.72 → 0.45 | 26.01 → 0.47 | 559.58 → 0.43 | 7,198 → 1.34 |
| Full SQL grouping | 0.24 → 0.41 | 26.43 → 23.29 | 380 → 272 | 6,412 → 4,713 |
| RSS after GC, MiB | 90 → 92 | 99 → 100 | 104 → 100 | 160 → 100 |
| SQLite file including free pages, MiB | 1.09 → 1.10 | 17.61 → 17.82 | 173.85 → 175.87 | 1,763.27 → 1,763.27 |

At one million tasks, total process CPU for the measured operations fell from 52.1 to 22.1 seconds.
Installing the indexes costs an initial scan. With competing workloads a separate run of `885705a` took 17.6 seconds in the
constructor alone. A separate warm file-cache probe with the indexes installed measured startup at 623 ms
before the delivery change and 79 ms after. The delivery check seeks pending targets by status and still
examines saved worktrees to catch incomplete cleanup. The fixture had no worktrees. The first request
still groups two million tags and sums run usage. Repeated reads reuse these results.

A five-minute controller run with 100 simulated workers on 10,000 tasks committed 29,800 output events
in 298 batches. Sampled peak RSS was 99 MiB, final heap after forced GC 18.57 MiB and process CPU 2.75 seconds. These are
local event callbacks. They exclude agent execution, containers, cluster traffic and provider latency.

**Full export.** With a warmed service, an unrestricted request and a writable sink discarding the output,
the following compares `e2c7cdf` and `885705a`. The sample records RSS at each write. Network transfer,
slow clients and client-side JSON parsing are outside this test.

| Tasks | Output, MB | Time, ms | Largest write, bytes | Highest sampled RSS, MiB |
|---|---:|---:|---:|---:|
| 100 | 0.19 | 12 → 32 | 194,259 → 47,732 | 86 → 86 |
| 10,000 | 14.87 | 705 → 884 | 14,867,100 → 89,698 | 166 → 104 |
| 100,000 | 148.56 | 10,491 → 11,778 | 148,562,903 → 90,511 | 787 → 118 |

Streaming the complete `/api/state?all=1` response takes longer here and reduces controller memory.
The client still receives the whole export. Use live state and cursor pages for interactive views.

**Incremental project statistics.** The first request groups the database and enables connection-local TEMP
triggers in `db/project-stats.ts`. Each commit compares the original and final contributions of changed task IDs
to status, archive, milestone and distinct case-folded label counts. The triggers record the original labels only
when membership can change. SQLite rolls back these notes with a failed write or savepoint. The controller
consumes them after each task commit and reuses untouched parts of the published snapshot. Removing or
backdating the newest task can require a fresh maximum for that project. Reopening a store rebuilds the counts
from the current rows. No new permanent tables, indexes or migration are required.

The following isolated SQLite test used Windows, Node 26.13 and one project with ten milestones and three tags
per task, two equivalent under case folding. Each timed batch included 30 separate transactions, each followed
by change capture and a statistics read. The table shows medians in milliseconds from three fresh processes per
case compared with `e2c7cdf`. The first read includes installing the statistics triggers.

| Measurement | 100 before | 100 after | 50,000 before | 50,000 after |
|---|---:|---:|---:|---:|
| First read | 0.8 | 1.6 | 216.1 | 220.4 |
| 30 status, timestamp and milestone edits | 4.25 | 3.89 | 476.19 | 4.73 |
| 30 tag edits | 8.92 | 1.68 | 8,469.95 | 1.58 |

At 50,000 tasks the peak RSS increase over both batches and initial read fell from 49.61 to 30.77 MiB.
The main database remained 27,865,088 bytes and the WAL after the two batches remained 1,236,032 bytes.
These figures exclude HTTP serialization and UI work.

A second change bounds the initial label grouping by primary key. It processes about 4,096 tag rows at a time,
finishing the last task of each batch to count repeated labels just once. In a separate alternating run of the
same test against `13198ec`, the first read at 50,000 tasks fell from 240.8 to 192.0 ms and the peak RSS
increase from 30.89 to 10.88 MiB. With 100 tasks the first reads took 1.8 and 1.7 ms respectively.

**Board totals.** Once `projectStats` is available, pages that match its project, status and archive groups
reuse those counts. Private counters for session continuations keep both the board and API totals exact.
Search, ID, milestone, timestamp and other filters that need finer detail retain their SQL count. Opening a
page before the first state read does not trigger a full statistics build.

On Windows with Node 26.13 the median warm database page of 50 done tasks in update order took 85.30 ms
with a fresh count and 1.97 ms with the saved totals at one million tasks, excluding continuations. Including
continuations took 69.45 and 1.53 ms respectively. At 100 tasks these pairs took 0.94 and 0.91 ms, and
0.90 and 0.88 ms. The test alternated both count paths for eleven samples after three warmups, with half of
one project's tasks done. It includes reading task records and excludes HTTP encoding and journal summaries.

**Reopening the store.** Sparse indexes locate scheduled backlog tasks, unfinished runs and project terminals.
The first insertion into each of tasks, runs and questions looks up its last stored position once, including
rows outside the working set. A read-only session avoids those three scans.

On Windows with Node 26.13 a synthetic store with one million tasks, runs, questions and messages each and
200,000 retained events reopened in 96.1 ms compared with 1,555.6 ms before. On 100 tasks the corresponding
times were 18.7 and 19.6 ms. These are medians of three fresh processes timing `ControlStore` alone after a
warmup. The first open that installed the two indexes on the large fixture took 1,150.4 ms. The figures exclude
the first insertion, the first statistics read and any one-time deletion of events above the retention limit.

**Journal retention.** An exact unfiltered count skips the write and ordered scan when at most 200,000 events
remain. Above that limit, the store fixes the cutoff by sequence order, even with gaps, and removes the oldest
entries in batches of 8,192. Foreign keys remove their related fields in the same statement. An interrupted
startup can resume at the oldest remaining event. An enclosing transaction still owns all its batches.

In three isolated runs on Windows and Node 26.13 with synthetic 150-character events, median retention time
for one million events fell from 3,229 to 2,719 ms. The WAL measured immediately after retention and three
no-op checks fell from 234,086,072 to 35,003,552 bytes and the process peak RSS increase from 28.05 to
8.95 MiB. At 200,000 events the first check fell from 63.52 to 3.47 ms, at 100 from 0.29 to 0.21 ms.

**Optional task search index.** With `AIWS_CONTROL_TASK_SEARCH_INDEX=1` the store builds a contentless FTS5
trigram index in its own TEMP database. Each turn handles up to 500 tasks. The index has no stored positions
or source texts. It narrows selective queries to candidate row IDs. The original SQL predicate still checks the
exact substring, Turkish case folding, literal wildcards, project visibility, archive state and all other filters.
Queries with fewer than three characters or more than 500 candidates, queries during indexing and installations
without the required FTS5 support use the regular SQL path.

Connection-local triggers record changes to task keys, titles, descriptions, work item numbers and ordered
tags. Failed transactions roll back these notes. Search uses the regular predicate while changes are pending.
After a write on a different connection or a schema change, the next eligible query schedules a rebuild.
Closing the controller discards the index. Leaving the option unset avoids both the build and its triggers.

The following Windows and Node 26.13 probe read the first 50 done tasks in update order and the exact count
in one synthetic project. It compared the same query with and without the candidate filter, checking the entire
response for equality. Times are medians in milliseconds across three processes.

| Search | 10,000 off | 10,000 on | 100,000 off | 100,000 on |
|---|---:|---:|---:|---:|
| `IŞIK` (two matches) | 58.42 | 0.95 | 1,275.70 | 1.61 |
| `missing-örnek` | 61.20 | 0.61 | 1,706.02 | 1.56 |
| `sample` (all done tasks) | 28.44 | 27.88 | 802.25 | 793.91 |

The temporary index used 589,824 and 5,144,576 bytes respectively. The main database and WAL did not grow.
Building took 178.2 and 1,763.4 ms across 21 and 201 event-loop turns. The longest observed turn took 73.3 ms.
The fixture used repeated 350-character descriptions and two tags per task. Distinct text increases index size.
Full positional detail on the larger fixture would have added 49,614,848 bytes in a separate disk probe.

**Dashboard.** A separate test compared fetching and encoding all matching run pages of 200 records with a single
14-day dashboard aggregate. Across three fresh processes the median for 50,000 runs fell from 11,706 to 210 ms
and from 30,916,047 to 2,434 bytes. JS heap growth fell from 7.74 to 0.14 MiB. SQL grouping raised the server's
peak RSS increase from 19.37 to 26.69 MiB. With 100 runs, the first aggregate took 14.48 ms against 4.59 ms for
one page and returned 2,414 bytes against 61,531. These figures exclude the browser and network.

The dashboard now computes previous-period usage without loading snapshot details. SQLite materializes
timestamps once for the chart, the rolling week and older active runs. Completed-task totals use the existing
update-time index to avoid scanning all completed history. That range can include recent edits from unrelated
projects, which are filtered inside SQL before grouping.

On Windows with Node 26.13, a 14-day dashboard with eight projects and one run per task took 249.5 ms before
and 195.9 ms after this change at 50,000 tasks. The peak RSS increase fell from 23.80 to 21.27 MiB. At 100
tasks the times were 14.7 and 14.2 ms. These are medians of three fresh processes per revision. A separate
single run with one million tasks and runs outside the period took 534 and 15.6 ms. With all one million
runs inside the chart, the same two revisions took 6.48 and 4.66 seconds. The responses matched byte for
byte. Computing the exact median and grouped charts still depends on the volume inside the selected period.

**Rust scope.** The native worker commands, separate UI server and proxy, and ZIP reader and writer benefit from
avoiding a resident JS runtime or keeping large transfers off the controller event loop. Native process startup
adds latency on tiny archives. The controller still runs the HTTP API, scheduling, provider integrations,
embedded static route and JavaScript plugin host. SQLite owns relational filtering and aggregation. A complete
Rust rewrite would still need a compatible JavaScript plugin runtime and the desktop integration. No end-to-end
rewrite was benchmarked. The build and package installer compile the Rust workspace locally with Cargo.

### Snapshot

```bash
npm run perf:snapshot                                     # from the repository root or src/
npm run perf:snapshot -- --out before.json                # also save the JSON
npm run perf:snapshot -- --compare before.json after.json # what changed between two snapshots
```

The command runs the built script (`src/dist/scripts/perf-snapshot.js`), so build first; the desktop app runs from the same build. It prints the snapshot as JSON, then a short table:

- **Processes** of this installation by role, with count, private memory and working set: the Electron main, renderer, GPU and utility processes, the control service, the PTY host and its ConPTY console hosts, the watchdog, and helper PowerShell processes (the launcher of an agent CLI and the service's own scripts). The snapshot starts at the service that holds the data directory's lock (while it is down, at the desktop app's browser profile) and follows the process tree, so other Electron apps and other data directories are left out. Programs running inside terminals and runs (agent CLIs, shells, Git) are listed separately and are not part of the AIWS total. Windows reads `Win32_Process`, macOS and Linux read `ps`; private memory is reported on Windows and Linux.
- **Database**: `control.db` opened read-only, which takes no lock and is safe while the app runs. File and WAL size, page and free-page counts, the `auto_vacuum` mode, rows and bytes per table and per record collection (the bytes of its tables, shared tables split by rows), and the stored terminal replays: how many belong to task runs, to terminals or to nothing any more, how many are compressed rows (the rest are chunks of live runs), their stored bytes and the largest one.
- **Service metrics** from `GET /api/system/metrics`. When the service is not running, or runs a build without the endpoint, the snapshot says so and still reports processes and the database. A service started with `AIWS_CONTROL_TOKEN` needs the same variable for the snapshot.

`--compare` prints only the metrics that differ between the two snapshots, with the change and its percentage.

### Service metrics

`GET /api/system/metrics` uses the same authentication as the rest of the API and returns rolling numbers over the last minute:

| Field | Meaning |
|---|---|
| `eventLoopDelay` | p50, p99, max and mean of `monitorEventLoopDelay` over the last whole minute (since the start during the first minute). Each sample is the full 10 ms timer interval, so an idle loop shows about 10 ms, and about 15.6 ms on Windows, whose timers tick at that granularity; the rest is delay |
| `broadcasts` | State broadcasts per second and their duration: building the state view, the patch and sending it to clients |
| `statePatches` | The patch part of each broadcast, built only while a client listens |
| `saves`, `terminalSaves` | `ControlStore.save` and the save that writes only terminal output |
| `terminalBytes` | Terminal output relayed to clients, in UTF-8 bytes per second |
| `liveSessionScans` | Scans for agent sessions started outside the app, per minute, and their duration. A scan is reused for 10 seconds, or until a run or agent terminal of the service starts, exits or changes its session |
| `liveSessionDiscovery` | The part of those scans that asks the operating system which processes hold the session files, per minute, and its duration. Sessions of processes AIWS started need no such question, so a scan that finds nothing else skips it. A scan the Windows helper refuses during its backoff is not counted |
| `liveSessionHelperStarts` | Since the service started: how many times the Windows discovery helper (one PowerShell per service) started. It starts on the first scan and again only after it exited, failed, timed out or sat idle for 2 minutes. A helper that fails before its first answer is started again only after a backoff of 5 seconds, doubling with each further such failure up to 5 minutes, so this count grows slowly while PowerShell is unavailable |
| `ptys` | PTYs running now: project terminals and task runs in a native terminal |
| `memory` | `process.memoryUsage()` of the service |

Recording only adds numbers to preallocated per-second buckets, and the only timer is the one that closes each minute of the event-loop histogram. `AIWS_CONTROL_METRICS=off` turns the metrics off, and the endpoint then reports `"enabled": false`; this is how their own cost is measured. On Windows a terminal chunk costs about 80 ns to count, a timed operation about 140 ns, and the event-loop monitor about 0.05 ms per second.

### Control service memory and state size, December 2026

The table compares the service before the Rust and relational storage series (7eabaf2) with
d93e33e, including the controller's new `--max-semi-space-size=4` setting. Each cell shows the
median of three fresh Windows processes running Node 26.13.0, before → after.

| Backlog tasks | RSS (MiB) | Used JS heap (MiB) | Default state (bytes) | Build and encode state (ms) |
| ---: | ---: | ---: | ---: | ---: |
| 5,000 | 128.6 → 124.1 | 31.1 → 17.7 | 6,424,912 → 7,307 | 12.24 → 0.27 |
| 20,000 | 213.6 → 155.2 | 70.1 → 17.7 | 25,704,912 → 7,309 | 59.04 → 0.98 |

To repeat the comparison, seed a v1 ControlStore with one project and unarchived backlog tasks
with a 1,024-character ASCII description each, no runs or journal entries. Start ControlService
in a separate temporary home on a fresh copy for each trial. Allow v2 to migrate the copy.
Wait six seconds after construction, run GC twice with `--expose-gc`, read `process.memoryUsage()`,
then time `Buffer.byteLength(JSON.stringify(service.publicState(false)))` with `performance.now()`.
Check that `publicState(false, true)` returns the original task count before closing.

Backlog tasks are paged on demand, so the default response contains the project summary and no
task bodies for this workload. These numbers measure retained memory after startup and local
serialization. They exclude network time and do not predict peak migration memory, active runs,
full exports or the desktop workload below. The opt-in 512 MiB old-space setting also passed
the count check at both sizes. Measure larger histories before lowering container limits.

### First start on a v1 database

The v1 upgrade converts and verifies up to 500 work records or 4,194,304 source characters per batch,
allowing one larger record. It keeps the catalog in memory. The largest individual record and the size
of the catalog still affect peak memory.

| Backlog tasks | Peak RSS (MiB) | Startup including backup (ms) |
| ---: | ---: | ---: |
| 100 | 86.9 → 84.1 | 69 → 66 |
| 20,000 | 297.8 → 150.8 | 6,560 → 3,232 |

The figures compare `1d894bc` with the batched upgrade. Each cell is the median of three fresh Windows
processes running Node 26.13.0 with `--max-semi-space-size=4 --expose-gc`. Use the v1 schema and
`minimalProject` and `minimalTask` fixtures with a 4,096-character ASCII description, one tag per task
and no runs or journal entries. Seed a temporary database one row at a time in one transaction, close
the connection and collect garbage. Time construction of `ControlStore` with the built-in plugin
upgrades enabled, read `process.resourceUsage().maxRSS` and verify the task count in SQL. Peak RSS
includes fixture setup. Disk speed, concurrent workloads and garbage collection affect both measures.

### Replay maintenance and database statistics

These measurements compare `3ab0268` with the paged retention check and SQL statistics. Each cell
reports the median of three fresh Windows processes running Node 26.13.0 with
`--max-semi-space-size=4 --expose-gc`. Seed an isolated relational database with one project, one task
and the indicated number of completed runs. Give each run its own deflated one-character replay.
Open the store, collect garbage and time either `databaseStatistics(path)` or a full pass calling
`maintain()` until `more` is false. The heap delta is the change in `process.memoryUsage().heapUsed`
between the start and end of the operation. It excludes SQLite's own memory.

| Runs | Operation | Total time (ms) | Heap delta (MiB) |
| ---: | --- | ---: | ---: |
| 100 | Database statistics | 10.34 → 10.66 | 0.58 → 0.46 |
| 100 | Maintenance | 0.90 → 0.80 | 0.15 → 0.03 |
| 50,000 | Database statistics | 171.44 → 78.81 | 36.60 → 0.47 |
| 50,000 | Maintenance | 142.65 → 28.62 | 48.00 → 0.17 |

At 50,000 runs the longest maintenance call fell from 142.65 to 10.34 ms. This scenario measures
checking stored replays. Rendering or compressing an individual replay can add time.

### Reading records by key

Using the synthetic runs and Node options from the replay scenario, read all runs from a read-only
connection in batches of 500 keys via `openRepositories(db).runs.getMany(keys)`. Collect garbage before
starting and verify the number of returned records. The figures compare `10e02fb` with the direct
child lookups and row templates. Each cell is the median of three fresh processes. Memory measures the
increase in `process.resourceUsage().maxRSS` during the reads.

| Runs | Read time (ms) | Peak RSS increase (MiB) |
| ---: | ---: | ---: |
| 100 | 6.13 → 4.45 | 1.31 → 0.96 |
| 50,000 | 1,273.87 → 839.56 | 34.73 → 26.83 |

The same processes then computed a digest per run and task with two commands and two task tags.
This took about 8 ms for 100 pairs and 1.54 seconds for 50,000 pairs with both versions.

### Reference scenario

Every performance change measures this scenario before and after, on the same machine:

1. In the desktop app, open 8 project terminals:
   - 1 shell printing a steady log like a dev server, for example `while ($true) { "$(Get-Date -Format o) GET /api/items 200 12ms"; Start-Sleep -Milliseconds 100 }` in PowerShell
   - 3 Claude Code terminals actively working on a task
   - 4 idle shells
2. Open **All projects → Terminal** once.
3. Wait 5 minutes, then run `npm run perf:snapshot -- --out <name>.json`.
4. Open DevTools in the window (Ctrl+Shift+I), record 10 seconds in the **Performance** panel, and note the scripting and rendering time per second: the Scripting and Rendering totals of the summary divided by 10.

Compare the new snapshot with the one taken before the change with `--compare`.

### Terminal input latency

The terminal measures its own input latency when asked. In DevTools (Ctrl+Shift+I), run `AIWSTerminal.latency.start()`, type into one or more terminals, then run `AIWSTerminal.latency.stop()`. The result has one entry per run:

- `written`: from the keydown to the moment xterm has written the first live output that followed it (the echo, in a shell)
- `frame`: from the keydown to the start of the next frame after that write
- `samples`: the raw times in milliseconds

Each of `written` and `frame` gives the count, p50, p95 and max. Keys typed together before an echo share that echo. The measurement is off by default and costs one check per key while it is off. Measure at least 200 keys, both on an idle service and during the reference scenario.

A key travels this path: an HTTP `POST .../input` from `control-ui/terminal.js`, the PTY host (`pty-host.ts`), and back through `StateBroadcaster.terminal` as a `terminal` event on the SSE stream `/api/events`. The PTY host and the broadcaster both send a quiet terminal's first output chunk at once. Output that follows within their interval (10 ms in the PTY host, 16 ms in the broadcaster) goes out together in one message. A plain trailing timer is wrong here: on Windows a 16 ms timer fires after about 31 ms, because timers wake in steps of 15.6 ms. Before December 2026 the broadcaster used one, and it added 28-31 ms to every echo.

Three more delays sat outside the transport:

- **Chromium's deferral after input.** After a key press Chromium holds a page's network results (fetch, SSE and WebSocket alike) back until it has produced the next frame (the `DeferRendererTasksAfterInput` feature). Every echo waited up to a frame, 8 ms on average, even though the service had sent it in about 3 ms. The desktop app turns the feature off (`desktop-app/main.ts`). A browser tab keeps the deferral; the echo there arrives one frame later.
- **Saving a flood.** The store wrote a terminal's output since its last save as one database row, about once a second. A 50 MB `cat` produced a 25 MB row whose write blocked the service for about 600 ms, and every other terminal's keys and echoes waited for it. The store now keeps only the last replay's worth of a flood (see [Database size](Configuration#database-size)).
- **Parsing a flood.** All terminals of a window share its main thread, and xterm.js parses everything it has been given in slices of up to 12 ms. During a flood a key and its echo each waited for a slice. `terminal.js` now hands xterm a large write in pieces of 32,768 characters, one per task (`WRITE_PIECE`), and gives smaller output to xterm at once.

A WebSocket for terminal I/O would not have helped: in the same window a key's round trip over POST + SSE and over a WebSocket differ by about 0.5 ms, and both wait for the frame after a key press.

These numbers were measured in December 2026 on Windows 11, in an Electron window with the 8 terminals of the reference scenario:

- The before and desktop app idle and load cells each have 400 keys, from two interleaved rounds.
- Each `cat` cell has two runs. It shows the echo of keys typed into another terminal while the `cat` ran.
- The browser tab column is the same build with Chromium's deferral left on, measured in one round.

All times are in ms.

| keydown → echo written | before | after, desktop app | after, browser tab |
|---|---|---|---|
| idle p50 / p95 | 26.9 / 36.0 | 2.3 / 3.2 | 14.0 / 14.6 |
| reference load p50 / p95 | 26.6 / 31.1 | 2.2 / 3.0 | 13.9 / 14.7 |
| other terminal during a 50 MB `cat`, p50 / p95 | 30.6 / 278.5 | 3.9 / 6.8 | 11.1 / 16.9 |
| 50 MB `cat` written in xterm | 1429, 1460 | 1477, 1405 | 1543 |

### Startup

The page sets the performance mark `aiws:first-state` when the first state has arrived and rendered (the `firstState` promise in `app/live-state.js`). DevTools shows it in the Performance panel's Timings track, and `performance.getEntriesByName('aiws:first-state')[0].startTime` is the time from navigation start to the first rendered state. Startup changes are measured as the median of 5 cold starts of the desktop app (quit and start again), read from that mark.

### Series summary

The performance series of December 2026: Perf 1/9 (PR #29) added `perf:snapshot` and the service metrics above, and each later part measured its change before and after on the same machine. The numbers are the final ones, after review fixes, each from its own scenario.

| Part | Change | Measured | Before → after | PR |
|---|---|---|---|---|
| Perf 2/9 | xterm.js WebGL renderer | Reference scenario, DevTools time per second on the renderer main thread, mean of 3 runs; renderer process CPU | Scripting 14.3 → 8.4 ms/s; rendering 54.0 → 4.9 ms/s; renderer CPU 10.8–11.8 → 4.2–5.1 % of one core | #30 |
| Perf 3/9 | Cheap Windows live-session discovery | Sessions page open for 2 minutes (`perf:snapshot --compare`) | Live-session scan avg 603.2 → 99.1 ms, p99 634.7 → 106.9 ms; PowerShell processes started 20 → 1 | #31 |
| Perf 4/9 | Smaller control database (replay compaction, retention, vacuum) | A copy of a real 900 MB `control.db` | File 899.8 → 23.5 MB; stored replays 286.7 → 8.3 MB; reopen median about 56 → 49.1 ms | #32 |
| Perf 5/9 | One shared PTY host, no per-terminal watchdogs | Reference scenario (8 terminals), AIWS processes | Processes 33 → 10; private memory 575.8 → 263.9 MB; working set 1.1 GB → 334 MB | #38 |
| Perf 6/9 | Dirty records instead of re-serializing the whole state | `GET /api/system/metrics`, mean of 4 runs | Broadcast build p99 12.22 → 3.09 ms; save p99 29.0 → 17.6 ms; service RSS 178 → 125 MB | #42 |
| Perf 7/9 | Incremental Codex quota scan | 7 rollout files (about 47 MB), a scan with nothing changed | Bytes read 8,257,998 → 0; time about 14.5–16.8 → 0.5 ms | #33 |
| Perf 8/9 | Terminal input latency | keydown → echo written, p50 / p95, desktop app (see [Terminal input latency](#terminal-input-latency)) | Reference load 26.6 / 31.1 → 2.2 / 3.0 ms; another terminal during a 50 MB `cat` 30.6 / 278.5 → 3.9 / 6.8 ms | #56 |
| Perf 9/9 | Bundled UI scripts and styles | Desktop app start to `aiws:first-state`, median of 5 | Caches kept 293.6 → 191.8 ms; caches cleared 395.3 → 208.7 ms; requests per page load 250 → 13–20 | #34 |

## Packaging

The publishable package is prepared from `src`:

```bash
cd src
npm pack --dry-run
npm pack
```

`prepack` copies the root `README.md`, `LICENSE`, `examples/` and the Rust sources (`rust/` without `target`) into `src`, builds (which writes the UI bundle into `dist/ui-bundle`, part of the package) and runs the tests; `postpack` removes the copies. The package carries no binary: its `postinstall` (`scripts/build-native.mjs --postinstall`) builds it from the staged `rust/` with cargo on the installing machine, fails without the Rust toolchain, and removes the `target` folder afterwards. In the repository the same script does nothing on install; `npm run build` builds the binary there. The contract's build script finds `package.json` and the contract in both layouts: `src/` next to `rust/` in the repository, the parent of `rust/` in the package.

Docker images are built from the repository root:

```bash
docker compose -f src/control-server/docker/compose.control.yaml --profile build build
```

The build compiles the server and the UI bundle (`npm run build`) once on the build machine (`$BUILDPLATFORM`); only the server's production dependencies, with the native `node-pty`, are installed per target platform. The Rust binary is cross-compiled on the build machine in the `native` stage (`rust:<release>-bookworm`, the release of `rust/rust-toolchain.toml`): `cargo zigbuild` links a static musl binary for each target platform with zig, the same toolchain and versions `rust.yml` builds the Linux binaries with (a test keeps `ZIG_VERSION` and `CARGO_ZIGBUILD_VERSION` equal). It is copied to `/app/native/bin/aiws`; the package's build skips it there (`AIWS_NATIVE_BIN`). The images:

- `server`: Node.js, the server, the control UI, the docker CLI and the binary. The image uses the browser files staged for the UI and a target build of node-pty. It omits Monaco development files, other platforms' PTY binaries, desktop code, declarations and server source maps.
- `worker`: Node.js for the agent CLIs installed from npm, Git and the binary alone, without the TypeScript CLI: the binary owns every command a worker's run token allows, and any other command fails with the list of those it runs. It does not build on `server`.
- `ui`: `gcr.io/distroless/static-debian12`, the binary and the files `scripts/stage-ui.mjs` stages in the build stage: `control-ui` without its tests, `dist/ui-bundle`, and the vendor libraries and Monaco the contract lists (`staticAssets.vendor`, `staticAssets.monaco`). The binary serves the package it sits in, so these sit at `/app` as in the package.

A multi-platform build emulates only the `node-pty` build and the other `RUN` steps of the server and worker stages:

```bash
docker buildx build --platform linux/amd64,linux/arm64 --target server -f src/control-server/docker/Dockerfile.control .
```

### Releasing the images

`.github/workflows/container-images.yml` builds the `server`, `worker` and `ui` targets for `linux/amd64` and `linux/arm64` and pushes them to `ghcr.io/<owner>/aiws-control`, `ghcr.io/<owner>/aiws-control-worker` and `ghcr.io/<owner>/aiws-control-ui` with an SBOM, a `mode=max` provenance attestation and, in a public repository, a keyless cosign signature. It needs no secret beyond the workflow's own `GITHUB_TOKEN`.

Automatic publishing is turned off for now: the workflow has only the `workflow_dispatch` trigger, so nothing is published when `main` changes or a tag is pushed. Start it by hand under **Actions → Container images → Run workflow** (or `gh workflow run container-images.yml --ref <branch or tag>`) and choose the ref:

- A run on `main` publishes `edge` and `sha-<commit>`.
- A release is a tag `vX.Y.Z` equal to the `version` in `src/package.json`; the workflow fails on any other tag. Bump the version, merge to `main`, then push the tag and run the workflow on it:

  ```bash
  git tag v0.2.0 && git push origin v0.2.0
  ```

  This publishes `0.2.0`, `0.2`, `latest` and, from 1.0 on, the major tag. Set the Helm chart's `appVersion` (`src/control-server/helm/aiws-control/Chart.yaml`) to the same version, and raise its `version` when the chart changes; a test fails when `appVersion` and the package version differ.

To turn automatic publishing back on, restore the `push` trigger for `main` and `v*.*.*` tags next to `workflow_dispatch` (the comment at the top of the workflow shows it) and update the trigger check in `control-server/tests/control-container-images.test.ts`.

New packages are private; the owner makes them public once in the package settings. `control-server/tests/control-container-images.test.ts` keeps the workflow, the Dockerfile targets and the Compose image names in step. Users pull the images as described in [Docker Deployment](Docker-Deployment#published-images).

## Related pages

- [Installation](Installation)
- [CLI Reference](CLI-Reference)
- [HTTP API](HTTP-API)
- [Plugins and Themes](Plugins-and-Themes)
- [Security](Security)

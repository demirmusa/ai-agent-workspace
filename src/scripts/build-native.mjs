/**
 * Builds the native `aiws` binary (the Rust workspace) for this machine with cargo and puts it where
 * `shared/core/native-binary.ts` finds it: `native/bin/aiws(.exe)` in the package. There are no prebuilt binaries;
 * everyone builds from source, so the Rust toolchain is a requirement (wiki: Installation → Rust toolchain).
 *
 * - `npm run build` runs it first, before `clean`: when it fails, the previous build stays usable.
 * - The npm package runs it as `postinstall`: `scripts/prepare-package.mjs` stages the workspace into the package as
 *   `rust/`, and the build's `target` folder is removed afterwards. In the repository the workspace is `rust/` next to
 *   `src/` and `npm run build` builds it, so the install step does nothing there.
 * - With `AIWS_NATIVE_BIN` set, nothing is built: that binary is used instead (the container image builds its own).
 * - `--print-env` builds nothing and prints, as `NAME=value` lines, the variables cargo needs on this host (see
 *   `cargoEnv`), so CI (`>> $GITHUB_ENV`) and contributors' own `cargo test` and `cargo clippy` use the same setup.
 *
 * It runs before tsc, so it is plain JavaScript. The tests import `buildNativeBinary`, `findCargo`, `withRustflag`,
 * `llvmToolsError` and `linkOrCopy` from here.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const contract = JSON.parse(readFileSync(join(packageRoot, 'shared/contract/native-contract.json'), 'utf8')).nativeBinary;
const exe = process.platform === 'win32' ? '.exe' : '';
const TOOLCHAIN_HELP = 'https://github.com/demirmusa/ai-agent-workspace/wiki/Installation#rust-toolchain';
const GNU_HOST_HELP = 'https://github.com/demirmusa/ai-agent-workspace/wiki/Development#windows-gnu-host';

/** Where the build puts the binary: the path `nativeBinary()` resolves without `AIWS_NATIVE_BIN`. */
export const NATIVE_BINARY = join(packageRoot, ...contract.directory.split('/'), contract.name + exe);

/** The Rust workspace and whether it is the repository's (`rust/` next to `src/`) or staged into the npm package. */
export function nativeWorkspace() {
  const repository = resolve(packageRoot, '../rust');
  if (resolve(packageRoot, '../src') === resolve(packageRoot) && existsSync(join(repository, 'Cargo.toml'))) return { path: repository, staged: false };
  const staged = join(packageRoot, 'rust');
  return existsSync(join(staged, 'Cargo.toml')) ? { path: staged, staged: true } : null;
}

/** cargo from PATH, else from rustup's install folder (a terminal opened before rustup was installed lacks it on PATH). */
export function findCargo(env = process.env) {
  const folders = [...(env.PATH ?? '').split(delimiter), join(env.CARGO_HOME || join(homedir(), '.cargo'), 'bin')];
  return folders.filter(Boolean).map((folder) => join(folder, `cargo${exe}`)).find((file) => existsSync(file)) ?? null;
}

/** The workspace folder; throws when the sources are missing. */
function workspaceFolder() {
  const workspace = nativeWorkspace();
  if (!workspace) throw new Error(`The Rust sources of the native aiws binary were not found (rust/ next to ${packageRoot}).`);
  return workspace;
}

/**
 * cargo, the environment to run it with in `workspace` and what that environment adds for this host (`cargoEnv`);
 * throws with the toolchain requirement when cargo is missing.
 */
function cargoProcess(workspace) {
  const cargo = findCargo();
  if (!cargo) {
    throw new Error(`Building AIWS needs the Rust toolchain, and cargo was not found on PATH.\n`
      + `Install it with rustup (https://rustup.rs), open a new terminal and build again. See ${TOOLCHAIN_HELP}`);
  }
  // Windows spells the variable Path; one entry, with cargo's folder first, so its rustc and rustup are found too.
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH')), PATH: [dirname(cargo), process.env.PATH].filter(Boolean).join(delimiter) };
  const added = cargoEnv(workspace, env);
  return { cargo, env: { ...env, ...added }, added };
}

/**
 * The variables cargo needs on this host beyond the environment it has: none except on a Windows GNU host.
 *
 * There the Windows bindings (windows-sys 0.61 under tokio, mio, socket2 and schannel) link Windows functions as
 * raw-dylib, so rustc needs a dlltool, and the one rust-mingw ships needs the MinGW assembler, which rustup does not
 * ship. rustup's llvm-tools component has llvm-ar, which acts as llvm-dlltool when its file is named so; it is
 * installed for the toolchain in use, linked (else copied) as `llvm-dlltool.exe` into the target folder and named by
 * `-Cdlltool`. It works with the linker of `rust/.cargo/config.toml`, rust-lld; GNU ld places the imports of two
 * crates wrongly and the program crashes before main. When the rustflags cargo reads already name another dlltool
 * (`-Cdlltool=<path>`, a contributor's own), nothing is set up.
 */
function cargoEnv(workspace, env = process.env) {
  const rustc = (...args) => {
    const result = spawnSync('rustc', args, { cwd: workspace, env, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`rustc ${args.join(' ')} failed${result.error ? `: ${result.error.message}` : ''}. See ${TOOLCHAIN_HELP}`);
    return result.stdout.trim();
  };
  const host = /^host: (\S+)$/m.exec(rustc('-vV'))?.[1];
  if (!host?.endsWith('-windows-gnu')) return {};
  const dlltool = join(resolve(workspace, env.CARGO_TARGET_DIR || 'target'), 'llvm-dlltool.exe');
  const named = rustflags(env, host).flags.find((flag) => flag.startsWith('-Cdlltool='));
  if (named && named !== `-Cdlltool=${dlltool}`) return {};
  const sysroot = rustc('--print', 'sysroot');
  const llvmAr = join(sysroot, 'lib', 'rustlib', host, 'bin', 'llvm-ar.exe');
  if (!existsSync(llvmAr)) {
    const toolchain = basename(sysroot);
    console.error(`Native aiws binary: installing rustup's llvm-tools component for ${toolchain} (about 97 MB to download, 790 MB on disk): `
      + 'on the Windows GNU host it provides the dlltool that Windows libraries link with. Remove it with `rustup component remove llvm-tools`.');
    const added = spawnSync('rustup', ['component', 'add', 'llvm-tools', '--toolchain', toolchain], { cwd: workspace, env, stdio: ['ignore', 2, 2] });
    if (added.status !== 0 || !existsSync(llvmAr)) throw new Error(llvmToolsError(toolchain, added));
  }
  linkOrCopy(llvmAr, dlltool);
  return withRustflag(env, host, `-Cdlltool=${dlltool}`);
}

/**
 * Why rustup's llvm-tools component could not be installed, from the `spawnSync` result of `rustup component add`:
 * rustup is missing (cargo installed without it), or the install failed, usually for lack of a network connection.
 */
export function llvmToolsError(toolchain, result) {
  const own = 'Instead, a raw-dylib-capable dlltool of your own can be named with `-Cdlltool=<path>` in the rustflags cargo reads; '
    + `see ${GNU_HOST_HELP}`;
  if (result.error?.code === 'ENOENT') {
    return `The Windows GNU host needs rustup's llvm-tools component for ${toolchain}, and rustup was not found on PATH `
      + `(cargo seems to be installed without it). Install Rust with rustup (https://rustup.rs) and build again. ${own}`;
  }
  const reason = result.error ? `: ${result.error.message}` : result.status ? ` (exit code ${result.status})` : '';
  return `rustup could not install llvm-tools for ${toolchain}${reason}. The first build on a Windows GNU host downloads it, `
    + `so it needs a network connection; check the connection and build again. ${own}`;
}

/** The rustflags variable cargo reads (the first of CARGO_ENCODED_RUSTFLAGS, RUSTFLAGS and the host's that is set) and its flags. */
function rustflags(env, host) {
  const key = ['CARGO_ENCODED_RUSTFLAGS', 'RUSTFLAGS'].find((name) => env[name] !== undefined) ?? `CARGO_TARGET_${host.toUpperCase().replaceAll('-', '_')}_RUSTFLAGS`;
  return { key, flags: (env[key] ?? '').split(key === 'CARGO_ENCODED_RUSTFLAGS' ? '\x1f' : /\s+/).filter(Boolean) };
}

/**
 * `flag` added to the rustflags cargo reads: the first of CARGO_ENCODED_RUSTFLAGS, RUSTFLAGS and the host's target
 * rustflags that is set wins over the rest. A flag whose path has a space goes into CARGO_ENCODED_RUSTFLAGS (flags
 * separated by 0x1f), as the other two split on whitespace.
 */
export function withRustflag(env, host, flag) {
  const { key, flags: current } = rustflags(env, host);
  const flags = current.filter((item) => item !== flag);
  if (key === 'CARGO_ENCODED_RUSTFLAGS' || /\s/.test(flag)) return { CARGO_ENCODED_RUSTFLAGS: [...flags, flag].join('\x1f') };
  return { [key]: [...flags, flag].join(' ') };
}

/**
 * Makes `target` the same file as `source`: a hard link, or a copy across drives (with the source's modification time).
 * A target that is the same file, or has the source's size and modification time, is left alone, so a build after the
 * first reads neither file. Otherwise the new file is made under a temporary name next to it and renamed into place,
 * so concurrent builds never see a half-written file; when the rename fails (a concurrent build won, or rustc holds
 * the old file open) and the target now matches, that is fine.
 */
export function linkOrCopy(source, target) {
  const from = statSync(source, { bigint: true });
  // A copy's time is set through seconds as a float, so it can be off by a fraction of a millisecond.
  const sameTime = (a, b) => (a > b ? a - b : b - a) < 2000000n;
  const current = () => {
    try {
      const to = statSync(target, { bigint: true });
      return (to.ino !== 0n && to.ino === from.ino && to.dev === from.dev) || (to.size === from.size && sameTime(to.mtimeNs, from.mtimeNs));
    } catch {
      return false;
    }
  };
  if (current()) return;
  mkdirSync(dirname(target), { recursive: true });
  const next = `${target}.new-${process.pid}`;
  rmSync(next, { force: true });
  try {
    linkSync(source, next);
  } catch {
    copyFileSync(source, next);
    utimesSync(next, from.atime, from.mtime);
  }
  try {
    renameSync(next, target);
  } catch (error) {
    rmSync(next, { force: true });
    if (!current()) throw error;
  }
}

/** Builds the release binary and installs it at `NATIVE_BINARY`; returns that path. Throws with a readable message. */
export function buildNativeBinary({ removeTarget = false } = {}) {
  const workspace = workspaceFolder();
  const { cargo, env } = cargoProcess(workspace.path);
  // rustup picks the Rust release of rust/rust-toolchain.toml and installs it on first use. Progress and errors go to
  // the terminal; the JSON messages name the built executable wherever the target folder is configured to be.
  const result = spawnSync(cargo, ['build', '--release', '--locked', '-p', contract.name, '--message-format=json-render-diagnostics'], {
    cwd: workspace.path,
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw new Error(`cargo could not be started (${cargo}): ${result.error.message}`);
  if (result.status !== 0) throw new Error(`cargo build failed with exit code ${result.status ?? result.signal}. See ${TOOLCHAIN_HELP} for the requirements.`);
  const built = result.stdout.split('\n').flatMap((line) => {
    if (!line.startsWith('{')) return [];
    const message = JSON.parse(line);
    return message.reason === 'compiler-artifact' && message.target?.name === contract.name && message.executable ? [message.executable] : [];
  }).at(-1);
  if (!built) throw new Error('cargo build did not report the aiws executable.');
  install(built, NATIVE_BINARY);
  if (removeTarget && !process.env.CARGO_TARGET_DIR) rmSync(join(workspace.path, 'target'), { recursive: true, force: true });
  return NATIVE_BINARY;
}

/**
 * Puts the binary in place unless it is already the same file. On Windows a running executable (an agent waiting in
 * `aiws control ask`) can be neither replaced nor deleted, but it can be renamed: it is moved aside and removed by a
 * later build, once it has exited.
 */
function install(source, target) {
  const folder = dirname(target), name = basename(target);
  mkdirSync(folder, { recursive: true });
  for (const entry of readdirSync(folder).filter((item) => item.startsWith(`${name}.old-`))) {
    try {
      rmSync(join(folder, entry), { force: true });
    } catch {
      // Still running; a later build removes it.
    }
  }
  if (existsSync(target) && readFileSync(target).equals(readFileSync(source))) return;
  const next = `${target}.new-${process.pid}`;
  copyFileSync(source, next);
  try {
    renameSync(next, target);
  } catch (error) {
    if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
    renameSync(target, `${target}.old-${Date.now()}`);
    renameSync(next, target);
  }
}

const entry = process.argv[1] ? resolve(process.argv[1]) : '';
const self = fileURLToPath(import.meta.url);
if (process.platform === 'win32' ? entry.toLowerCase() === self.toLowerCase() : entry === self) {
  const postinstall = process.argv.includes('--postinstall');
  try {
    if (process.argv.includes('--print-env')) {
      for (const [name, value] of Object.entries(cargoProcess(workspaceFolder().path).added)) console.log(`${name}=${value}`);
    } else if (process.env[contract.pathEnv]) {
      console.log(`Native aiws binary: ${contract.pathEnv} names ${process.env[contract.pathEnv]}; not building one.`);
    } else if (postinstall && nativeWorkspace()?.staged === false) {
      // The repository: `npm run build` builds the binary.
    } else {
      console.log(`Native aiws binary: ${buildNativeBinary({ removeTarget: postinstall })}`);
    }
  } catch (error) {
    console.error(`\n${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}

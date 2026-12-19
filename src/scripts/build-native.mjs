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
 *
 * It runs before tsc, so it is plain JavaScript. The tests import `buildNativeBinary` and `findCargo` from here.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const contract = JSON.parse(readFileSync(join(packageRoot, 'shared/contract/native-contract.json'), 'utf8')).nativeBinary;
const exe = process.platform === 'win32' ? '.exe' : '';
const TOOLCHAIN_HELP = 'https://github.com/demirmusa/ai-agent-workspace/wiki/Installation#rust-toolchain';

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

/** Builds the release binary and installs it at `NATIVE_BINARY`; returns that path. Throws with a readable message. */
export function buildNativeBinary({ removeTarget = false } = {}) {
  const workspace = nativeWorkspace();
  if (!workspace) throw new Error(`The Rust sources of the native aiws binary were not found (rust/ next to ${packageRoot}).`);
  const cargo = findCargo();
  if (!cargo) {
    throw new Error(`Building AIWS needs the Rust toolchain, and cargo was not found on PATH.\n`
      + `Install it with rustup (https://rustup.rs), open a new terminal and build again. See ${TOOLCHAIN_HELP}`);
  }
  // rustup picks the Rust release of rust/rust-toolchain.toml and installs it on first use. Progress and errors go to
  // the terminal; the JSON messages name the built executable wherever the target folder is configured to be.
  const result = spawnSync(cargo, ['build', '--release', '--locked', '-p', contract.name, '--message-format=json-render-diagnostics'], {
    cwd: workspace.path,
    // Windows spells the variable Path; one entry, with cargo's folder first, so its rustc is found too.
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH')), PATH: [dirname(cargo), process.env.PATH].filter(Boolean).join(delimiter) },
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
    if (process.env[contract.pathEnv]) {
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

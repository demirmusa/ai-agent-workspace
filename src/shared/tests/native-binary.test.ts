import { spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NATIVE_CONTRACT } from '../contract/native-contract.js';
import { isNativeCommand, nativeBinary, withNativeBinaryFirst } from '../core/native-binary.js';
import { PACKAGE_ROOT, PACKAGE_VERSION } from '../version.js';
import { buildNativeBinary, findCargo, linkOrCopy, llvmToolsError, NATIVE_BINARY, withRustflag } from '../../scripts/build-native.mjs';

const src = fileURLToPath(new URL('../../', import.meta.url));
const { pathEnv } = NATIVE_CONTRACT.nativeBinary;
const cargo = findCargo();
/** The environment without PATH (Windows spells it Path) and without a binary named by AIWS_NATIVE_BIN. */
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^path$/i.test(key) && key !== pathEnv));

function run(args: string[], env: NodeJS.ProcessEnv, input = ''): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, args, { cwd: src, env, input, encoding: 'utf8', timeout: 60_000 });
}

describe('native binary location and command list', () => {
  it('is the package build output unless AIWS_NATIVE_BIN names another binary', () => {
    const { directory, name } = NATIVE_CONTRACT.nativeBinary;
    expect(nativeBinary({})).toBe(join(PACKAGE_ROOT, ...directory.split('/'), process.platform === 'win32' ? `${name}.exe` : name));
    // The build script writes the file this module reads.
    expect(nativeBinary({})).toBe(NATIVE_BINARY);
    expect(nativeBinary({ [pathEnv]: '/opt/aiws' })).toBe('/opt/aiws');
  });

  it('finds the command through the options before it, as the shared vectors say', () => {
    const vectors = JSON.parse(readFileSync(join(src, 'shared/contract/vectors/native-commands.json'), 'utf8')) as { commands: string[]; cases: Array<{ args: string[]; command: string | null }> };
    for (const { args, command } of vectors.cases) {
      const expected = command !== null;
      expect(isNativeCommand(args, vectors.commands), args.join(' ')).toBe(expected);
      // One command path alone: the line names it, or none.
      if (command) expect(isNativeCommand(args, [command]), args.join(' ')).toBe(true);
    }
    expect(isNativeCommand(['control', 'ask', 'x'])).toBe(NATIVE_CONTRACT.nativeCommands.includes('control ask'));
  });

  it('puts the binary\'s folder first on a native run\'s PATH, in the spelling the environment uses', () => {
    const folder = dirname(nativeBinary({}));
    expect(withNativeBinaryFirst({ Path: ['a', 'b'].join(delimiter), X: '1' })).toEqual({ Path: [folder, 'a', 'b'].join(delimiter), X: '1' });
    expect(withNativeBinaryFirst({})).toEqual({ PATH: folder });
    expect(withNativeBinaryFirst({ PATH: 'a', [pathEnv]: join('/opt', 'aiws', 'aiws') })[`PATH`]).toBe([join('/opt', 'aiws'), 'a'].join(delimiter));
  });
});

describe('npm run build and the npm package build the binary with cargo', () => {
  const manifest = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8')) as { scripts: Record<string, string>; files: string[] };

  it('builds it first, before clean, and on install of the package', () => {
    // A failed native build leaves the previous dist usable.
    expect(manifest.scripts.build).toMatch(/^node scripts\/build-native\.mjs && npm run clean && /);
    expect(manifest.scripts.postinstall).toBe('node scripts/build-native.mjs --postinstall');
    // The package carries the Rust sources, the script and the contract it reads, never a built binary or target.
    expect(manifest.files).toEqual(expect.arrayContaining(['rust', '!rust/target', 'scripts/build-native.mjs', 'shared/contract/native-contract.json']));
    expect(manifest.files.some((entry) => entry.startsWith(NATIVE_CONTRACT.nativeBinary.directory.split('/')[0]!))).toBe(false);
    expect(readFileSync(join(src, 'scripts/prepare-package.mjs'), 'utf8')).toContain("'examples', 'rust']");
  });

  it('adds the dlltool of a Windows GNU host to the rustflags cargo reads', () => {
    const host = 'x86_64-pc-windows-gnu';
    const flag = '-Cdlltool=D:\\aiws\\rust\\target\\llvm-dlltool.exe';
    const target = 'CARGO_TARGET_X86_64_PC_WINDOWS_GNU_RUSTFLAGS';
    expect(withRustflag({}, host, flag)).toEqual({ [target]: flag });
    expect(withRustflag({ [target]: '-Cdebuginfo=1' }, host, flag)).toEqual({ [target]: `-Cdebuginfo=1 ${flag}` });
    // Printed again into the same shell, it is not added twice.
    expect(withRustflag({ [target]: flag }, host, flag)).toEqual({ [target]: flag });
    // RUSTFLAGS and CARGO_ENCODED_RUSTFLAGS, once set, hide the target's rustflags from cargo.
    expect(withRustflag({ RUSTFLAGS: '-Cdebuginfo=1', [target]: '-Cx' }, host, flag)).toEqual({ RUSTFLAGS: `-Cdebuginfo=1 ${flag}` });
    expect(withRustflag({ CARGO_ENCODED_RUSTFLAGS: '-Ca\x1f-Cb', RUSTFLAGS: '-Cx' }, host, flag)).toEqual({ CARGO_ENCODED_RUSTFLAGS: `-Ca\x1f-Cb\x1f${flag}` });
    // A path with a space survives only in CARGO_ENCODED_RUSTFLAGS.
    const spaced = '-Cdlltool=C:\\Users\\A B\\llvm-dlltool.exe';
    expect(withRustflag({ [target]: '-Cdebuginfo=1' }, host, spaced)).toEqual({ CARGO_ENCODED_RUSTFLAGS: `-Cdebuginfo=1\x1f${spaced}` });
  });

  it('says why llvm-tools could not be installed: no rustup, or no network', () => {
    const missing = llvmToolsError('1.90-x86_64-pc-windows-gnu', { error: Object.assign(new Error('spawnSync rustup ENOENT'), { code: 'ENOENT' }) });
    expect(missing).toContain('rustup was not found on PATH');
    expect(missing).toContain('https://rustup.rs');
    const failed = llvmToolsError('1.90-x86_64-pc-windows-gnu', { status: 1 });
    expect(failed).toContain('rustup could not install llvm-tools for 1.90-x86_64-pc-windows-gnu (exit code 1)');
    expect(failed).toContain('needs a network connection');
    for (const message of [missing, failed]) {
      expect(message).toContain('`-Cdlltool=<path>`');
      expect(message).toContain('/wiki/Development#windows-gnu-host');
    }
  });

  it('links the dlltool into place through a temporary name and leaves a matching one alone', () => {
    const folder = mkdtempSync(join(src, 'node_modules', '.aiws-dlltool-'));
    try {
      const source = join(folder, 'llvm-ar.exe'), target = join(folder, 'target', 'llvm-dlltool.exe');
      writeFileSync(source, 'one');
      linkOrCopy(source, target);
      expect(readFileSync(target, 'utf8')).toBe('one');
      expect(readdirSync(dirname(target))).toEqual(['llvm-dlltool.exe']);
      // A copy with the source's size and modification time counts as current and is not read or replaced.
      rmSync(target);
      writeFileSync(target, 'two');
      utimesSync(target, statSync(source).atime, statSync(source).mtime);
      linkOrCopy(source, target);
      expect(readFileSync(target, 'utf8')).toBe('two');
      // A changed source replaces it.
      utimesSync(target, new Date(2000, 0, 1), new Date(2000, 0, 1));
      linkOrCopy(source, target);
      expect(readFileSync(target, 'utf8')).toBe('one');
      expect(readdirSync(dirname(target))).toEqual(['llvm-dlltool.exe']);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('fails with the Rust toolchain requirement when cargo is missing', () => {
    const empty = mkdtempSync(join(src, 'node_modules', '.aiws-no-cargo-'));
    try {
      const result = run(['scripts/build-native.mjs'], { ...baseEnv, PATH: '', CARGO_HOME: empty });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Building AIWS needs the Rust toolchain, and cargo was not found on PATH.');
      expect(result.stderr).toContain('https://rustup.rs');
      expect(result.stderr).toContain('/wiki/Installation#rust-toolchain');
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it('builds nothing when AIWS_NATIVE_BIN names the binary, or on install in the repository', () => {
    const named = run(['scripts/build-native.mjs'], { ...baseEnv, PATH: '', [pathEnv]: '/app/native/bin/aiws' });
    expect(named.status).toBe(0);
    expect(named.stdout).toContain(`${pathEnv} names /app/native/bin/aiws; not building one.`);
    const install = run(['scripts/build-native.mjs', '--postinstall'], { ...baseEnv, PATH: '' });
    expect([install.status, install.stdout, install.stderr]).toEqual([0, '', '']);
  });
});

/**
 * The CLI entry, bundled with a contract whose `nativeCommands` lists `control ask` and a `play` command: with Node as
 * the binary (AIWS_NATIVE_BIN), `play` is a script that runs the JavaScript given as its first argument.
 */
describe.skipIf(!cargo)('the CLI hands a native command to the binary (needs cargo; skipped without the Rust toolchain)', () => {
  let folder = '';
  let entry = '';
  let play = '';

  beforeAll(async () => {
    buildNativeBinary();
    folder = mkdtempSync(join(src, 'node_modules', '.aiws-native-cli-'));
    play = relative(src, join(folder, 'play.cjs'));
    writeFileSync(join(src, play), 'const script = process.argv[2]; process.argv.splice(1, 2); eval(script);\n');
    const contract = join(folder, 'native-contract.json');
    writeFileSync(contract, JSON.stringify({ ...NATIVE_CONTRACT, nativeCommands: ['control ask', play] }));
    entry = join(folder, 'index.mjs');
    await build({
      absWorkingDir: src,
      entryPoints: ['cli/index.ts'],
      outfile: entry,
      bundle: true,
      format: 'esm',
      platform: 'node',
      packages: 'external',
      logLevel: 'warning',
      plugins: [{ name: 'fixture-contract', setup: (bundle) => bundle.onResolve({ filter: /native-contract\.json$/ }, () => ({ path: contract })) }],
    });
  }, 600_000);

  afterAll(() => {
    if (folder) rmSync(folder, { recursive: true, force: true });
  });

  it('runs the binary with the whole command line and takes its output and exit code', () => {
    const help = run([entry, '-v', 'control', 'ask', '--help'], baseEnv);
    expect([help.status, help.stderr]).toEqual([0, '']);
    expect(help.stdout).toContain('Usage: aiws control ask [OPTIONS] <TEXT>');
    const failed = run([entry, 'control', 'ask', 'Which branch?'], { ...baseEnv, AIWS_RUN_ID: '' });
    expect([failed.status, failed.stdout, failed.stderr]).toEqual([1, '', '✗ Use --run or AIWS_RUN_ID when asking a question.\n']);
  });

  it('never hands a command back to a binary that forwarded it, and keeps that mark from the processes it starts', () => {
    const forwardedEnv = NATIVE_CONTRACT.nativeBinary.forwardedEnv;
    const result = run([entry, 'control', 'ask', 'x'], { ...baseEnv, [forwardedEnv]: '1' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('The native aiws binary handed this command to the TypeScript CLI, which hands it back: they come from different builds.');
    const script = `process.stdout.write(String(process.env.${forwardedEnv}))`;
    const other = run([entry, play, script], { ...baseEnv, [pathEnv]: process.execPath, [forwardedEnv]: '' });
    expect([other.status, other.stdout]).toEqual([0, 'undefined']);
  });

  it('passes arguments, standard input, output and error and the exit code through unchanged', () => {
    const script = "let input='';process.stdin.on('data',(chunk)=>input+=chunk).on('end',()=>{process.stdout.write(JSON.stringify({args:process.argv.slice(1),input}));process.stderr.write('to stderr');process.exit(7)})";
    const result = run([entry, play, script, 'two words', '--flag', ''], { ...baseEnv, [pathEnv]: process.execPath }, 'from stdin\n');
    expect(result.status).toBe(7);
    expect(JSON.parse(result.stdout)).toEqual({ args: ['two words', '--flag', ''], input: 'from stdin\n' });
    expect(result.stderr).toBe('to stderr');
  });

  it('starts nothing for any other command', () => {
    const result = run([entry, '--version'], { ...baseEnv, [pathEnv]: join(src, 'no-such-binary') });
    expect([result.status, result.stdout.trim()]).toEqual([0, PACKAGE_VERSION]);
  });

  it('says how to build a missing binary', () => {
    const missing = join(src, 'no-such-binary');
    const result = run([entry, 'control', 'ask', 'x'], { ...baseEnv, [pathEnv]: missing });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`The native aiws binary was not found at ${missing}.`);
    expect(result.stdout).toContain('npm run build');
  });

  it.skipIf(process.platform === 'win32')('passes a signal sent to it on to the binary and ends the way the binary ended', async () => {
    const ended = (handled: boolean) => new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string }>((resolve, reject) => {
      const script = `${handled ? "process.on('SIGTERM',()=>{process.stdout.write(' got SIGTERM');process.exit(3)});" : ''}process.stdout.write('ready');setInterval(()=>{},1000)`;
      const child = spawn(process.execPath, [entry, play, script], { cwd: src, env: { ...baseEnv, [pathEnv]: process.execPath } });
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
        if (stdout === 'ready') child.kill('SIGTERM');
      });
      child.once('error', reject).once('exit', (code, signal) => resolve({ code, signal, stdout }));
    });
    expect(await ended(true)).toEqual({ code: 3, signal: null, stdout: 'ready got SIGTERM' });
    expect(await ended(false)).toEqual({ code: null, signal: 'SIGTERM', stdout: 'ready' });
  }, 30_000);
});

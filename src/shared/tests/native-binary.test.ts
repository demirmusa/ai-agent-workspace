import { spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NATIVE_CONTRACT } from '../contract/native-contract.js';
import { isNativeCommand, nativeBinary } from '../core/native-binary.js';
import { PACKAGE_ROOT, PACKAGE_VERSION } from '../version.js';
import { buildNativeBinary, findCargo, NATIVE_BINARY } from '../../scripts/build-native.mjs';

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

  it('matches a command line by its leading command words', () => {
    const commands = ['control ask', 'control transfer'];
    expect(isNativeCommand(['control', 'ask', 'Which branch?', '--approval'], commands)).toBe(true);
    expect(isNativeCommand(['control', 'transfer', 'download', '--workspace', 'w'], commands)).toBe(true);
    expect(isNativeCommand(['control', 'ask'], commands)).toBe(true);
    for (const args of [['control'], ['control', 'asks'], ['control', 'tasks', 'ask'], ['-v', 'control', 'ask'], ['--version'], []]) {
      expect(isNativeCommand(args, commands), args.join(' ')).toBe(false);
    }
    // The contract's own list: the binary owns no command yet.
    expect(NATIVE_CONTRACT.nativeCommands).toEqual([]);
    expect(isNativeCommand(['control', 'ask', 'x'])).toBe(false);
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
 * The CLI entry, bundled with a contract whose `nativeCommands` lists commands, as a moved command will be listed.
 * `-e` stands for a command when Node itself plays the binary.
 */
describe.skipIf(!cargo)('the CLI hands a native command to the binary (needs cargo; skipped without the Rust toolchain)', () => {
  let folder = '';
  let entry = '';

  beforeAll(async () => {
    buildNativeBinary();
    folder = mkdtempSync(join(src, 'node_modules', '.aiws-native-cli-'));
    const contract = join(folder, 'native-contract.json');
    writeFileSync(contract, JSON.stringify({ ...NATIVE_CONTRACT, nativeCommands: ['control ask', '-e'] }));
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
    // The binary's `control ask` takes no argument yet, so it rejects the one it was given.
    const result = run([entry, 'control', 'ask', 'Which branch?'], baseEnv);
    expect(result.stderr).toContain("unexpected argument 'Which branch?' found");
    expect(result.stderr).toContain('Usage: aiws control ask');
    expect([result.status, result.stdout]).toEqual([1, '']);
  });

  it('passes arguments, standard input, output and error and the exit code through unchanged', () => {
    const script = "let input='';process.stdin.on('data',(chunk)=>input+=chunk).on('end',()=>{process.stdout.write(JSON.stringify({args:process.argv.slice(1),input}));process.stderr.write('to stderr');process.exit(7)})";
    const result = run([entry, '-e', script, 'two words', '--flag', ''], { ...baseEnv, [pathEnv]: process.execPath }, 'from stdin\n');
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
      const child = spawn(process.execPath, [entry, '-e', script], { cwd: src, env: { ...baseEnv, [pathEnv]: process.execPath } });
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

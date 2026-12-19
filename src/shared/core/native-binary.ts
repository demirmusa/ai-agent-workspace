import { spawn } from 'node:child_process';
import { delimiter, dirname, join } from 'node:path';
import process from 'node:process';
import { constants } from 'node:os';
import { NATIVE_CONTRACT } from '../contract/native-contract.js';
import { PACKAGE_ROOT } from '../version.js';
import { AiwsError } from './logger.js';

/**
 * The native `aiws` binary (Rust, `rust/` in the repository): where it is and how the TypeScript CLI hands a command
 * to it. `npm run build` (and the npm package's install) builds it with cargo into `native/bin` of the package
 * (`scripts/build-native.mjs`); the container image copies it to the same place. See "Native binary (Rust)" in
 * wiki/Development.md.
 */
const BINARY = NATIVE_CONTRACT.nativeBinary;

/** The binary to run: the one `AIWS_NATIVE_BIN` names, else the one the build put into the package. */
export function nativeBinary(env: NodeJS.ProcessEnv = process.env): string {
  return env[BINARY.pathEnv] || join(PACKAGE_ROOT, ...BINARY.directory.split('/'), process.platform === 'win32' ? `${BINARY.name}.exe` : BINARY.name);
}

/** How an option before a command is read: `value` takes the next word (or `=value`, or the rest of a short group). */
type OptionKind = 'value' | 'flag';
const OPTIONS = NATIVE_CONTRACT.cli as { rootOptions: Readonly<Record<string, OptionKind>>; controlOptions: Readonly<Record<string, OptionKind>> };

/** The options in force before the next command word: `aiws`'s own, plus `aiws control`'s after `control`. */
function optionKind(words: readonly string[], name: string): OptionKind | undefined {
  return Object.hasOwn(OPTIONS.rootOptions, name) ? OPTIONS.rootOptions[name]
    : words[0] === 'control' && Object.hasOwn(OPTIONS.controlOptions, name) ? OPTIONS.controlOptions[name] : undefined;
}

/** The position after the option at `index` and its value, or undefined when it is not one of the known options. */
function skipOption(words: readonly string[], args: readonly string[], index: number): number | undefined {
  const arg = args[index]!;
  if (arg.startsWith('--')) {
    const equals = arg.indexOf('='), kind = optionKind(words, equals < 0 ? arg : arg.slice(0, equals));
    if (!kind || (kind === 'flag' && equals >= 0)) return undefined;
    if (kind === 'value' && equals < 0) return index + 1 < args.length ? index + 2 : undefined;
    return index + 1;
  }
  // A group of short options, such as -vC <dir>; a short option with a value takes the rest of the group or the next word.
  const letters = [...arg.slice(1)];
  for (const [offset, letter] of letters.entries()) {
    const kind = optionKind(words, `-${letter}`);
    if (!kind) return undefined;
    if (kind === 'value') return offset + 1 < letters.length ? index + 1 : index + 1 < args.length ? index + 2 : undefined;
  }
  return index + 1;
}

/** The command words of a command line, up to `depth`, read through the options `aiws` and `aiws control` take before a command and one `--`. */
function commandWords(args: readonly string[], depth: number): string[] {
  const words: string[] = [];
  let dashes = false;
  for (let index = 0; words.length < depth && index < args.length;) {
    const arg = args[index]!;
    if (!dashes && arg === '--') { dashes = true; index++; continue; }
    if (dashes || !arg.startsWith('-') || arg === '-') { words.push(arg); index++; continue; }
    const next = skipOption(words, args, index);
    if (next === undefined) break;
    index = next;
  }
  return words;
}

/**
 * Whether the binary owns this command line (the arguments after `aiws`): its command words, read through the options
 * `aiws` and `aiws control` take before a command (`cli` of the contract) and a `--`, start with one of the command
 * paths in `nativeCommands`, such as `control ask`. The binary decides the same way (rust/crates/aiws/src/dispatch.rs);
 * `shared/contract/vectors/native-commands.json` holds the cases both run.
 */
export function isNativeCommand(args: readonly string[], commands: readonly string[] = NATIVE_CONTRACT.nativeCommands): boolean {
  const words = commandWords(args, Math.max(0, ...commands.map((command) => command.split(' ').length)));
  return commands.some((command) => command.split(' ').every((word, index) => words[index] === word));
}

/**
 * The environment of a native run with the binary's folder first on PATH, so `aiws` in the run is the binary: its own
 * commands start no Node.js process (an agent may wait in `aiws control ask` for hours), and it hands every other
 * command to this CLI.
 */
export function withNativeBinaryFirst(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Windows spells the variable Path; the run's copy of the environment keeps that spelling.
  const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
  return { ...env, [key]: [dirname(nativeBinary(env)), env[key]].filter(Boolean).join(delimiter) };
}

/**
 * Hands a command the binary owns to it, unless the binary forwarded this command line here (`forwardedEnv`): then the
 * binary and this CLI were built from different sources and would call each other forever. The variable is removed,
 * so the processes this command starts (a service's agents) do not inherit it.
 */
export async function handOver(args: readonly string[], commands: readonly string[] = NATIVE_CONTRACT.nativeCommands): Promise<void> {
  const forwarded = process.env[BINARY.forwardedEnv];
  delete process.env[BINARY.forwardedEnv];
  if (!isNativeCommand(args, commands)) return;
  if (forwarded) throw new AiwsError('The native aiws binary handed this command to the TypeScript CLI, which hands it back: they come from different builds.', 1, `Run \`npm run build\` in ${PACKAGE_ROOT}.`);
  await runNative(args);
}

/** Signals a parent sends to `aiws` alone (a supervisor's SIGTERM); the binary gets them too. */
const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/**
 * Runs the binary with the whole command line and the same standard streams, then ends this process the way the
 * binary ended: its exit code, or the signal that stopped it. The TypeScript CLI owns nothing of the command.
 */
export function runNative(args: readonly string[]): Promise<never> {
  const binary = nativeBinary();
  return new Promise<never>((_, reject) => {
    const child = spawn(binary, args, { stdio: 'inherit' });
    // A terminal's Ctrl+C reaches both processes; on Windows the console delivers it to the binary itself, so this
    // process only has to stay alive until the binary decides. Elsewhere a signal sent to this process is passed on.
    const forward = (signal: NodeJS.Signals): void => {
      if (process.platform !== 'win32') child.kill(signal);
    };
    for (const signal of FORWARDED_SIGNALS) process.on(signal, forward);
    const stopForwarding = (): void => {
      for (const signal of FORWARDED_SIGNALS) process.off(signal, forward);
    };
    child.once('error', (error: NodeJS.ErrnoException) => {
      stopForwarding();
      reject(error.code === 'ENOENT'
        ? new AiwsError(`The native aiws binary was not found at ${binary}.`, 1, `Build it with \`npm run build\` in ${PACKAGE_ROOT}; it needs the Rust toolchain (cargo).`)
        : error);
    });
    child.once('exit', (code, signal) => {
      stopForwarding();
      if (signal && process.platform !== 'win32') {
        // End by the same signal, as a shell expects; the exit code is the fallback if this process ignores it.
        process.exitCode = 128 + (constants.signals[signal] ?? 0);
        process.kill(process.pid, signal);
        return;
      }
      process.exit(code ?? 1);
    });
  });
}

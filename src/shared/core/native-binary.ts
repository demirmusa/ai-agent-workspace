import { spawn } from 'node:child_process';
import { join } from 'node:path';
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

/**
 * Whether the binary owns this command line (the arguments after `aiws`): its leading words are one of the command
 * paths in `nativeCommands` of the contract, such as `control ask`. Options before the command are not looked through.
 */
export function isNativeCommand(args: readonly string[], commands: readonly string[] = NATIVE_CONTRACT.nativeCommands): boolean {
  return commands.some((command) => command.split(' ').every((word, index) => args[index] === word));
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

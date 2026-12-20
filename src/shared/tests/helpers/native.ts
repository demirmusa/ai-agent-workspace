import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { nativeBinary } from '../../core/native-binary.js';

/**
 * The native `aiws` binary as tests run it: the one `npm run build` built (or AIWS_NATIVE_BIN names). Suites that need
 * it skip without it (no Rust toolchain).
 */
export const NATIVE_BINARY = nativeBinary();
export const hasNativeBinary = existsSync(NATIVE_BINARY);

export interface NativeResult { code: number | null; stdout: string; stderr: string }

/**
 * Runs the binary with only the given variables, plus what finding programs and the temporary folder needs, and returns
 * what it printed. It runs asynchronously, so a control service in this process keeps answering it.
 */
export function runNative(args: string[], env: Record<string, string> = {}, options: { cwd?: string } = {}): Promise<NativeResult> {
  const kept = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|pathext|systemroot|windir|temp|tmp|tmpdir|userprofile|home)$/i.test(key)));
  const child = spawn(NATIVE_BINARY, args, { env: { ...kept, ...env }, stdio: ['ignore', 'pipe', 'pipe'], ...(options.cwd ? { cwd: options.cwd } : {}) });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  return new Promise((resolve, reject) => { child.once('error', reject).once('close', (code) => resolve({ code, stdout, stderr })); });
}

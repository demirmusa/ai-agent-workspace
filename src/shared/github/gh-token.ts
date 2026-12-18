import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/** The token of the GitHub CLI login, or undefined without one. Bounded so a stuck `gh` never stalls a request. */
export async function ghAuthToken(timeout = 5000): Promise<string | undefined> {
  try { return (await promisify(execFile)('gh', ['auth', 'token'], { windowsHide: true, timeout, maxBuffer: 64 * 1024 })).stdout.trim() || undefined; }
  catch { return undefined; }
}

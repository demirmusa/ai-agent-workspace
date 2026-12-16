import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export interface GitHttpRequest { method: string; path: string; user: string | null; authorized: boolean }
export interface GitHttpServer {
  /** http://127.0.0.1:<port>; a repository `<root>/<name>.git` is at `${url}/<name>.git`. */
  url: string;
  /** Every request so far, with the user its Basic authorization named and whether that user's password was right. */
  requests: GitHttpRequest[];
  close(): Promise<void>;
}

/**
 * A Git smart-HTTP server (git-http-server.mjs) for the bare repositories in `root` that, like a code host, serves fetch,
 * clone and push only to requests authenticated as one of `accounts`. It runs in its own process, so synchronous Git of
 * the test process can reach it.
 */
export async function startGitHttpServer(root: string, accounts: Array<{ username: string; password: string }>): Promise<GitHttpServer> {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./git-http-server.mjs', import.meta.url)), root, JSON.stringify(accounts)], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
  const requests: GitHttpRequest[] = [];
  const lines = createInterface({ input: child.stdout });
  const port = await new Promise<string>((done, fail) => {
    child.once('exit', (code) => fail(new Error(`The Git HTTP server exited (${code}).`)));
    lines.on('line', (line) => { if (/^\d+$/.test(line)) done(line); else requests.push(JSON.parse(line) as GitHttpRequest); });
  });
  return {
    url: `http://127.0.0.1:${port}`, requests,
    close: () => new Promise<void>((done) => { if (child.exitCode !== null) { done(); return; } child.once('exit', () => done()); child.stdin.end(); }),
  };
}

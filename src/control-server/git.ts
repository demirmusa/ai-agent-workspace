import { execFile, execFileSync, spawn } from 'node:child_process';
import { NATIVE_CONTRACT } from '../shared/contract/native-contract.js';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { redactSecrets } from '../shared/core/redact.js';
import { redactUrlCredentials } from '../shared/core/url-credentials.js';
import { gitSafety, gitSafetySync, privateFolder, type GitSafety } from './git-safety.js';
import { ControlError } from './types.js';

/**
 * Every Git command the control server runs; nothing else in the service spawns Git. Commands never wait on a credential
 * prompt, and none runs what an agent may have planted in the repository's `.git` (hooks, configuration that runs a
 * program): see git-safety.ts.
 */
const MAX_BUFFER = NATIVE_CONTRACT.inspection.gitBytes;
/** Windows rejects paths over 260 characters ("Filename too long") when Git checks out or removes deep worktree files. */
const LONG_PATHS = ['-c', 'core.longpaths=true'];

// ── Credentials for network Git (fetch, pull, push, clone over HTTPS).
/** A user name and password (usually a token) a code host gives Git; `expiresAt` (ISO time) when it stops working. */
export interface GitCredentials { username: string; password: string; expiresAt?: string }
/** Credentials for one network Git command: Git's prompts are answered only for `url` (scheme://host[:port]). */
export interface GitAuth { url: string; username: string; password: string }
/** Finds the credentials for a remote URL (CodeHosts.gitAuth); undefined leaves Git's own credential helpers in charge. */
export type GitAuthResolver = (url: string) => Promise<GitAuth | undefined>;
/** The same for synchronous Git (CodeHosts.cachedGitAuth): only what is already known, without waiting. */
export type GitAuthLookup = (url: string) => GitAuth | undefined;

const HTTP_REMOTE = /^(https?):\/\/([^/?#\s]+)(?:[/?#]|$)/i;
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?$/i;
/**
 * The part of a remote URL credentials are answered for (scheme://host[:port], as Git names it in its prompts), or
 * undefined when no credentials may go there: only HTTPS (plain HTTP only to this computer), and never to a URL that
 * names its own user.
 */
export function gitAuthUrl(remote: string): string | undefined {
  const match = HTTP_REMOTE.exec(remote.trim());
  if (!match || match[2]!.includes('@') || (match[1]!.toLowerCase() === 'http' && !LOOPBACK.test(match[2]!))) return undefined;
  return `${match[1]}://${match[2]}`;
}
/** The GitAuth of `credentials` for a remote URL, when credentials may go there (gitAuthUrl). */
export function gitAuthFor(remote: string, credentials: GitCredentials | undefined): GitAuth | undefined {
  const url = credentials ? gitAuthUrl(remote) : undefined;
  return url ? { url, username: credentials!.username, password: credentials!.password } : undefined;
}

/**
 * The askpass helper Git runs for each prompt (GIT_ASKPASS). It holds no secret: the credentials live only in the
 * environment of the one Git command AIWS starts with them, so the helper gives nothing to any other process, and it
 * answers only prompts for that command's URL, so a redirect or a rewritten URL to another server gets nothing.
 * Git for Windows runs it with its own sh.
 */
const ASKPASS_SCRIPT = `#!/bin/sh
# AIWS Git askpass (src/control-server/git.ts). It holds no secret and answers only the Git command AIWS started.
[ -n "$AIWS_GIT_ASKPASS_URL" ] && [ -n "$AIWS_GIT_ASKPASS_PASSWORD" ] || exit 1
case "$1" in
  "Username for '$AIWS_GIT_ASKPASS_URL'"*|"Username for '$AIWS_GIT_ASKPASS_URL/"*) printf '%s\\n' "$AIWS_GIT_ASKPASS_USERNAME" ;;
  "Password for '$AIWS_GIT_ASKPASS_USER_URL'"*|"Password for '$AIWS_GIT_ASKPASS_USER_URL/"*) printf '%s\\n' "$AIWS_GIT_ASKPASS_PASSWORD" ;;
  *) exit 1 ;;
esac
`;
/** The helper's file in the process's private temporary folder, written again if a temp cleaner removed it. Without credentials it answers nothing. */
function askpassHelper(): string {
  const file = join(privateFolder(), 'askpass.sh');
  if (!existsSync(file)) writeFileSync(file, ASKPASS_SCRIPT, { mode: 0o700 });
  return file;
}
/** Git never waits on a terminal or credential-manager prompt; a command that needs credentials it was not given fails instead. */
const baseEnv = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' });
function authEnv(auth: GitAuth | undefined): Record<string, string> {
  if (!auth) return {};
  const [scheme, authority] = auth.url.split('://');
  return { GIT_ASKPASS: askpassHelper(), AIWS_GIT_ASKPASS_URL: auth.url, AIWS_GIT_ASKPASS_USER_URL: `${scheme}://${auth.username}@${authority}`, AIWS_GIT_ASKPASS_USERNAME: auth.username, AIWS_GIT_ASKPASS_PASSWORD: auth.password };
}
/** How one command runs in `cwd`: the arguments and environment git-safety.ts gives it, and the credentials. Throws a ControlError for a repository it refuses. */
interface Command { args: string[]; env: NodeJS.ProcessEnv }
const command = (base: NodeJS.ProcessEnv, safety: GitSafety, auth: GitAuth | undefined): Command => ({
  // With credentials, Git's own credential helpers are off for the command, so they neither answer first nor store the token.
  args: [...LONG_PATHS, ...(auth ? ['-c', 'credential.helper='] : []), ...safety.args],
  env: { ...base, ...safety.env, ...authEnv(auth) },
});
function commandSync(cwd: string, args: string[], auth?: GitAuth): Command {
  const base = baseEnv();
  return command(base, gitSafetySync(cwd, args, base, askpassHelper), auth);
}
async function commandAsync(cwd: string, args: string[], auth?: GitAuth): Promise<Command> {
  const base = baseEnv();
  return command(base, await gitSafety(cwd, args, base, askpassHelper), auth);
}
/** Git's output for an error, without credentials: neither ones embedded in URLs nor the ones the command was given. */
const clean = (text: string, auth?: GitAuth): string => auth ? redactSecrets(redactUrlCredentials(text), [auth.password]) : redactUrlCredentials(text);
const diagnostics = (auth: GitAuth | undefined, ...output: Array<string | Buffer | undefined>): string => clean(output.map((value) => value?.toString().trim()).filter(Boolean).join('\n'), auth);
/** The credential helper the user configured for a URL, if any; credentials are given only where there is none, so a desktop keeps using its own. */
const ownHelperQuery = (url: string): string[] => ['config', '--get-urlmatch', 'credential.helper', url];

/** Synchronous Git for quick local commands; a failure becomes a ControlError carrying Git's own output. */
export function git(cwd: string, ...args: string[]): string { return gitSync(cwd, args); }
function gitSync(cwd: string, args: string[], auth?: GitAuth): string {
  const run = commandSync(cwd, args, auth);
  try { return execFileSync('git', run.args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: MAX_BUFFER, stdio: ['ignore', 'pipe', 'pipe'], env: run.env }).trim(); }
  catch (error) {
    const failure = error as Error & { stdout?: Buffer | string; stderr?: Buffer | string };
    throw new ControlError(`Git: ${diagnostics(auth, failure.stdout, failure.stderr) || clean(failure.message, auth)}`, 409);
  }
}

/**
 * The ref a new task branch starts from: `branch` after pulling its latest state from origin. The local branch is
 * fast-forwarded when that is safe (clean checkout, or not checked out); otherwise the fetched remote ref is returned,
 * so the task still starts from the newest commit and the user's local changes are never touched. Offline or without
 * origin it quietly falls back to what exists locally; null when neither ref exists. `auth` gives the fetch the code
 * host's credentials for origin.
 */
export function latestBaseRef(repository: string, branch: string, auth?: GitAuthLookup): string | null {
  const local = `refs/heads/${branch}`, remote = `refs/remotes/origin/${branch}`;
  const sha = (ref: string) => gitQuery(repository, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  const origin = gitQuery(repository, ['remote', 'get-url', 'origin']);
  if (origin) {
    const credentials = auth?.(origin);
    try { gitSync(repository, ['fetch', 'origin', `refs/heads/${branch}:${remote}`], credentials && !gitQuery(repository, ownHelperQuery(origin)) ? credentials : undefined); } catch { /* Offline or unauthenticated. */ }
  }
  if (!sha(remote)) return sha(local) ? local : null;
  if (!sha(local)) return remote;
  if (sha(local) === sha(remote)) return local;
  try { git(repository, 'merge-base', '--is-ancestor', local, remote); } catch { return local; }
  try {
    if (gitQuery(repository, ['symbolic-ref', '--short', 'HEAD']) === branch) { if (gitQuery(repository, ['status', '--porcelain'])) return remote; git(repository, 'merge', '--ff-only', remote); }
    // Fast-forward only, from the ref just fetched: no second network round trip.
    else git(repository, 'fetch', '.', `${remote}:${local}`);
    return local;
  } catch { return remote; }
}

/**
 * Adds a worktree at `path` on `start` (a new branch `newBranch` there when given) in two steps: Git registers it without
 * a checkout, then the checkout runs as its own command inside the new worktree, so git-safety.ts reads the configuration
 * Git applies there (the worktree's gitdir and branch decide conditional settings). A failed checkout removes the
 * worktree again, as Git does.
 */
export function gitWorktreeAdd(repository: string, path: string, start: string, newBranch?: string): void {
  git(repository, ...worktreeAddArgs(path, start, newBranch));
  try { git(path, ...WORKTREE_CHECKOUT); }
  catch (error) { try { git(repository, 'worktree', 'remove', '--force', '--force', '--', path); } catch { /* The checkout's error is the one reported. */ } throw error; }
}
export async function gitWorktreeAddAsync(repository: string, path: string, start: string, newBranch?: string): Promise<void> {
  await gitAsync(repository, worktreeAddArgs(path, start, newBranch));
  try { await gitAsync(path, WORKTREE_CHECKOUT); }
  catch (error) { await gitResult(repository, ['worktree', 'remove', '--force', '--force', '--', path]).catch(() => undefined); throw error; }
}
const worktreeAddArgs = (path: string, start: string, newBranch: string | undefined): string[] => ['worktree', 'add', '--no-checkout', ...(newBranch ? ['-b', newBranch] : []), '--', path, start];
/** What `git worktree add` itself runs in the new worktree to check it out. */
const WORKTREE_CHECKOUT = ['reset', '--hard', '--quiet', '--no-recurse-submodules'];

/** Output of a read-only Git query, or '' when it fails (not a repository, unknown ref, Git missing). */
export function gitQuery(cwd: string, args: string[], timeout = 5000): string {
  try { const run = commandSync(cwd, args); return execFileSync('git', run.args, { cwd, encoding: 'utf8', windowsHide: true, timeout, maxBuffer: MAX_BUFFER, stdio: ['ignore', 'pipe', 'ignore'], env: run.env }).trim(); }
  catch { return ''; }
}

/**
 * Asynchronous Git with its exit code, so callers can treat a non-zero exit as an answer rather than a failure. With
 * `auth` Git authenticates through the askpass helper; the output never contains the password. `input` is written to
 * Git's standard input.
 */
export async function gitResult(cwd: string, args: string[], timeout = 30_000, auth?: GitAuth, options: { input?: string | undefined; maxBuffer?: number } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const run = await commandAsync(cwd, args, auth);
  return new Promise((done, reject) => {
    const child = execFile('git', run.args, { cwd, encoding: 'utf8', windowsHide: true, timeout, maxBuffer: options.maxBuffer ?? MAX_BUFFER, env: run.env }, (error, stdout, stderr) => {
      if (error && typeof (error as NodeJS.ErrnoException).code !== 'number') { reject(new ControlError(`Git: ${diagnostics(auth, stderr) || clean(error.message, auth)}`, 409)); return; }
      // Output of an authenticated command loses the password; other output stays as Git wrote it (remote URLs are parsed).
      const own = (text: string | Buffer) => auth ? clean(text.toString(), auth) : text.toString();
      done({ code: error ? Number((error as NodeJS.ErrnoException).code) : 0, stdout: own(stdout), stderr: own(stderr) });
    });
    if (options.input !== undefined) child.stdin?.end(options.input);
  });
}

/** Local diff streams share all Git safety rules. Stopping a patch at its display
 * limit closes the pipe and the child, including when downstream parsing fails. */
export async function* gitDiffStream(cwd: string, args: string[]): AsyncGenerator<Buffer> {
  const run = await commandAsync(cwd, args);
  const child = spawn('git', run.args, { cwd, windowsHide: true, timeout: 30_000, env: run.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let reason = '', failure: Error | undefined;
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { if (reason.length < 4096) reason += chunk.slice(0, 4096); });
  child.once('error', (error) => { failure = error; });
  const finished = new Promise<number | null>((done) => { child.once('close', done); });
  try {
    yield* child.stdout;
    const code = await finished;
    if (code !== 0 && !(code === 1 && args.includes('--no-index'))) {
      throw new ControlError(`Git: ${clean(reason || failure?.message || 'diff failed')}`, 409);
    }
  } finally {
    if (child.exitCode === null) child.kill();
    await finished;
  }
}

/** Asynchronous Git that never stalls the service event loop; a non-zero exit becomes a ControlError. */
export async function gitAsync(cwd: string, args: string[], timeout?: number, auth?: GitAuth): Promise<string> {
  const result = await gitResult(cwd, args, timeout, auth);
  if (result.code) throw new ControlError(`Git: ${diagnostics(auth, result.stdout, result.stderr) || `git ${args[0]} failed`}`, 409);
  return result.stdout.trim();
}

/** The credentials `resolve` finds for a remote URL, unless Git has a credential helper of its own for it. */
async function remoteAuth(cwd: string, url: string, resolve: GitAuthResolver | undefined): Promise<GitAuth | undefined> {
  const auth = url && resolve ? await resolve(url) : undefined;
  return auth && !(await gitResult(cwd, ownHelperQuery(url))).stdout.trim() ? auth : undefined;
}
/**
 * A Git command that talks to `remote` (fetch, pull, push), authenticated with the credentials `resolve` finds for the
 * remote's URL (its push URL for a push). Without them, or where Git has a credential helper of its own for the URL
 * (a desktop), Git authenticates as it always does.
 */
export async function remoteGit(cwd: string, remote: string, args: string[], resolve: GitAuthResolver | undefined, timeout?: number): Promise<string> {
  const url = resolve ? await gitAsync(cwd, ['remote', 'get-url', ...(args[0] === 'push' ? ['--push'] : []), remote]).catch(() => '') : '';
  const auth = await remoteAuth(cwd, url, resolve);
  if (args[0] === 'push') await pushLfsObjects(cwd, remote, args, timeout, auth);
  return gitAsync(cwd, args, timeout, auth);
}

let lfsInstalled: Promise<boolean> | undefined;
/**
 * Git LFS's `pre-push` hook uploads the LFS objects of the commits a push sends; no hook runs for the service
 * (git-safety.ts), so a push uploads them first itself, where the repository keeps LFS objects and Git LFS is installed.
 * Like the hook's, a failure stops the push. A deletion sends no objects.
 */
async function pushLfsObjects(cwd: string, remote: string, args: string[], timeout: number | undefined, auth: GitAuth | undefined): Promise<void> {
  if (args.includes('--delete') || args.includes('-d')) return;
  const refs = args.slice(1).filter((arg) => !arg.startsWith('-')).slice(1).map((spec) => spec.replace(/^\+/, '').split(':')[0]!).filter(Boolean);
  const common = refs.length ? (await gitResult(cwd, ['rev-parse', '--git-common-dir'])).stdout.trim() : '';
  if (!common || !existsSync(join(resolvePath(cwd, common), 'lfs', 'objects'))) return;
  lfsInstalled ??= gitResult(cwd, ['lfs', 'version']).then((result) => result.code === 0, () => false);
  if (await lfsInstalled) await gitAsync(cwd, ['lfs', 'push', remote, ...refs], timeout, auth);
}
/**
 * Clones `url` into `target` (a folder that does not exist yet), authenticated like remoteGit. Only URLs credentials may
 * go to are cloned (gitAuthUrl: HTTPS, plain HTTP only to this computer, no user in the URL), and Git may use no other
 * protocol on the way: no file, ext or SSH transport, and no redirect to plain HTTP.
 */
export async function gitClone(url: string, target: string, resolve: GitAuthResolver | undefined, timeout = 600_000): Promise<void> {
  const origin = gitAuthUrl(url);
  if (!origin) throw new ControlError('Only HTTPS repository URLs without a user name can be cloned (plain HTTP only from this computer).');
  const cwd = dirname(target), scheme = origin.slice(0, origin.indexOf(':')).toLowerCase();
  await gitAsync(cwd, ['-c', 'protocol.allow=never', '-c', `protocol.${scheme}.allow=always`, 'clone', '--', url, target], timeout, await remoteAuth(cwd, url, resolve));
}

/** Git accepts the name for a branch, and it cannot be mistaken for an option or a reflog selector. */
export function isBranchName(value: string): boolean {
  if (!value || value.startsWith('-') || value.includes('@{')) return false;
  try { gitSync(privateFolder(), ['check-ref-format', '--branch', value]); return true; }
  catch { return false; }
}

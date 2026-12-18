import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ControlError } from './types.js';

/**
 * What the service's Git may take from the repository it runs in. An agent can write the repository's `.git` (in Docker
 * the folder is mounted into the worker; natively the agent runs on the same checkout), so a hook or a configuration
 * entry it plants there would otherwise run with the service's rights and credentials the next time the service fetches,
 * merges, pushes or removes a worktree. git.ts runs every service Git command with the environment this module builds:
 *
 * - Settings that always hold (race free, whatever the repository says): no hooks (core.hooksPath is an empty private
 *   folder), no fsmonitor, no `ext::` transport, no submodule recursion, no editor, no git:// proxy command; the SSH
 *   command, the askpass program and the credential helpers come only from the user's own (system or global)
 *   configuration and environment; fixed keys such as gpg.program and http.sslVerify get the user's value or Git's
 *   default; a diff runs no external diff or textconv program, and a fetch, pull or push Git's own upload/receive-pack.
 * - Keys of a family (filter, merge and diff drivers, per-URL TLS checks, Git LFS transfer programs) that the
 *   repository's own configuration (local or worktree scope, includes followed) sets get the user's value for the same
 *   key or a harmless one. These are found by reading the configuration first, cached until one of the repository's
 *   configuration files changes.
 * - Keys with no harmless value (core.worktree; an include, whose condition such as `gitdir:` or `onbranch:` can hold
 *   in a child Git where it did not hold when the configuration was read; for network commands TLS trust anchors and an
 *   SSH command Git would prefer to GIT_SSH; for other commands a remote's upload-pack in a partial clone) make the
 *   command fail with an error that names them.
 * - Git runs no child Git in a context this module did not read: `worktree add` runs without its checkout (git.ts checks
 *   the new worktree out in a second, guarded command) and `worktree remove` only with --force (Git's own clean check
 *   would run in the other worktree, under its gitdir and config.worktree). An upload/receive-pack Git starts on this
 *   computer (a remote that is a path or file: URL, also `.`) runs in another repository and without this environment,
 *   so it gets the always-held settings on its command line, and a push there never updates a checked-out branch's files.
 * - A root service may run Git in a project folder another user owns (a Linux host): the folder gets `safe.directory`.
 */

/** One entry as `git config --list --show-scope --show-origin -z` prints it. */
interface Entry { scope: string; origin: string; key: string; value: string }
/** Configuration the user (or the service) wrote; `local` and `worktree` live in the repository and are not trusted. */
const TRUSTED_SCOPES = new Set(['system', 'global', 'command']);

/** Repository-level keys of a family that run a program or weaken a transport, with the harmless value they get when the user's configuration has none. */
const GUARDED: Array<[RegExp, string]> = [
  [/^filter\..+\.(?:clean|smudge|process)$/i, ''],
  [/^filter\..+\.required$/i, 'false'],
  // A merge driver that fails leaves the file conflicted instead of running a program.
  [/^merge\..+\.driver$/i, 'false'],
  [/^diff\..+\.(?:command|textconv)$/i, ''],
  [/^http\..+\.sslverify$/i, 'true'],
  [/^http\..+\.savecookies$/i, 'false'],
  [/^lfs\.customtransfer\..+\.path$/i, ''],
  [/^lfs\.extension\..+\.(?:clean|smudge)$/i, ''],
  [/^lfs\.standalonetransferagent$/i, ''],
  [/^gpg\.ssh\.defaultkeycommand$/i, ''],
  [/^core\.alternaterefscommand$/i, ''],
];
/** Fixed keys every command gets: the user's value, else Git's default. */
const PINNED: Array<[string, string]> = [
  ['http.sslVerify', 'true'], ['http.saveCookies', 'false'],
  ['gpg.program', 'gpg'], ['gpg.openpgp.program', 'gpg'], ['gpg.x509.program', 'gpgsm'], ['gpg.ssh.program', 'ssh-keygen'],
];
/** Settings every command gets whatever any configuration says. Submodules keep their own configuration, which is not read here, so Git does not recurse into them. */
const ALWAYS: Array<[string, string]> = [
  ['core.fsmonitor', 'false'], ['protocol.ext.allow', 'never'],
  ['submodule.recurse', 'false'], ['fetch.recurseSubmodules', 'false'], ['push.recurseSubmodules', 'no'],
];
/** Repository-level keys with no harmless value; `network` ones only matter to commands that talk to a remote. */
const INCLUDE = /^include(?:if\..+)?\.path$/i;
const REFUSED: Array<{ pattern: RegExp; network?: boolean }> = [
  { pattern: /^core\.worktree$/i },
  { pattern: INCLUDE },
  { pattern: /^http\.(?:.+\.)?ssl(?:cainfo|capath)$/i, network: true },
];
const NETWORK_COMMANDS = new Set(['fetch', 'pull', 'push', 'clone', 'ls-remote', 'lfs']);
const CREDENTIAL_HELPER = /^credential\.(?:.+\.)?helper$/i;
/** A cached reading is used at most this long, so a change to the user's own configuration is seen. */
const SNAPSHOT_MAX_AGE = 30_000;

let privateRoot: string | undefined;
/** A private temporary folder of this process (the askpass helper, the empty hooks folder), made again if a temp cleaner removed it. */
export function privateFolder(): string {
  if (privateRoot && existsSync(privateRoot)) return privateRoot;
  if (!privateRoot) process.once('exit', () => { if (privateRoot) rmSync(privateRoot, { recursive: true, force: true }); });
  return privateRoot = mkdtempSync(join(tmpdir(), 'aiws-git-'));
}
/** The empty folder core.hooksPath names, so Git finds no hook to run. */
function hooksFolder(): string {
  const folder = join(privateFolder(), 'hooks');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  return folder;
}

/** Parses `git config --list --show-scope --show-origin -z`: scope, origin and `key\nvalue`, each ended by NUL. */
function parse(output: string): Entry[] {
  const fields = output.split('\0'), entries: Entry[] = [];
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const pair = fields[index + 2]!, newline = pair.indexOf('\n');
    entries.push({ scope: fields[index]!, origin: fields[index + 1]!, key: newline < 0 ? pair : pair.slice(0, newline), value: newline < 0 ? 'true' : pair.slice(newline + 1) });
  }
  return entries;
}

/** What one reading of a folder's configuration decided. */
interface Snapshot { at: number; stamp: string | undefined; watched: string[]; trusted: Entry[]; untrusted: Entry[]; safe: Array<[string, string]> }
const snapshots = new Map<string, Snapshot>();

/** The repository files whose change can change the configuration Git reads in `cwd`; undefined when the folder is no repository top level (then nothing is cached). */
function configFiles(cwd: string): string[] | undefined {
  const dotGit = join(cwd, '.git');
  let gitDir: string;
  try {
    if (statSync(dotGit).isDirectory()) gitDir = dotGit;
    else {
      const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'))?.[1];
      if (!pointer) return undefined;
      gitDir = resolve(cwd, pointer);
    }
  } catch { return undefined; }
  let common = gitDir;
  try { common = resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim()); } catch { /* Not a linked worktree. */ }
  return [dotGit, join(gitDir, 'commondir'), join(gitDir, 'config.worktree'), join(common, 'config'), join(common, 'config.worktree')];
}
/**
 * The state of those files. The change time cannot be set back by a process without root, unlike the modification
 * time. A `.git` folder counts only as itself (Git changes its entries all the time); replacing it changes its inode.
 */
const stampOf = (files: string[]): string => files.map((file) => {
  try { const stats = statSync(file); return stats.isDirectory() ? `dir:${stats.ino}` : `${stats.mtimeMs}:${stats.ctimeMs}:${stats.size}:${stats.ino}`; } catch { return '-'; }
}).join('|');

/** `safe.directory` for the repository whose top level is `cwd`: a root service may run Git in a project folder another user owns (a Linux host). Never `*`. */
function safeDirectory(cwd: string, files: string[] | undefined): Array<[string, string]> {
  if (!files) return [];
  try { return [['safe.directory', realpathSync.native(cwd).replace(/\\/g, '/')]]; } catch { return []; }
}

/** GIT_CONFIG_COUNT/KEY/VALUE entries after the ones the environment already has; values need no quoting this way. */
function configEnv(pairs: Array<[string, string]>, base: NodeJS.ProcessEnv): Record<string, string> {
  const start = Number(base.GIT_CONFIG_COUNT) || 0, env: Record<string, string> = { GIT_CONFIG_COUNT: String(start + pairs.length) };
  pairs.forEach(([key, value], index) => { env[`GIT_CONFIG_KEY_${start + index}`] = key; env[`GIT_CONFIG_VALUE_${start + index}`] = value; });
  return env;
}

const SCAN = ['config', '--list', '--show-scope', '--show-origin', '--includes', '-z'];
let reads = 0;
/** How often the configuration was read (tests check the cache with it). */
export const gitConfigReads = (): number => reads;
function scanFailed(error: unknown): never {
  const failure = error as Error & { stderr?: string | Buffer };
  throw new ControlError(`Git: ${failure.stderr?.toString().trim() || failure.message}`, 409);
}
function remember(key: string, files: string[] | undefined, before: string | undefined, entries: Entry[], base: NodeJS.ProcessEnv, safe: Array<[string, string]>): Snapshot {
  const trusted = entries.filter((entry) => TRUSTED_SCOPES.has(entry.scope)), untrusted = entries.filter((entry) => !TRUSTED_SCOPES.has(entry.scope));
  // Cached only when the repository's files did not change during the reading and no repository include could change
  // behind them; then until any file the reading came from (the user's included) changes.
  const origins = entries.filter((entry) => entry.origin.startsWith('file:')).map((entry) => resolve(key, entry.origin.slice(5)));
  const watched = [...new Set([...files ?? [], ...origins, ...globalFiles(base)])];
  const stamp = files && before === stampOf(files) && !untrusted.some((entry) => INCLUDE.test(entry.key)) ? stampOf(watched) : undefined;
  const snapshot: Snapshot = { at: Date.now(), stamp, watched, trusted, untrusted, safe };
  if (stamp) snapshots.set(key, snapshot); else snapshots.delete(key);
  return snapshot;
}
function cached(key: string, files: string[] | undefined): { snapshot?: Snapshot; stamp: string | undefined } {
  const snapshot = snapshots.get(key);
  if (snapshot?.stamp && Date.now() - snapshot.at < SNAPSHOT_MAX_AGE && stampOf(snapshot.watched) === snapshot.stamp) return { snapshot, stamp: undefined };
  if (snapshots.size > 500) snapshots.clear();
  return { stamp: files ? stampOf(files) : undefined };
}
/** The user's global configuration files, also while they do not exist, so creating one is seen. */
function globalFiles(base: NodeJS.ProcessEnv): string[] {
  if (base.GIT_CONFIG_GLOBAL) return [resolve(base.GIT_CONFIG_GLOBAL)];
  const home = base.HOME || homedir();
  return [join(base.XDG_CONFIG_HOME || join(home, '.config'), 'git', 'config'), join(home, '.gitconfig')];
}
/** A Git command that only reads the configuration (the scan, a remote's URL), run with the folder's safe.directory; a failure becomes a ControlError. */
function readSync(cwd: string, args: string[], base: NodeJS.ProcessEnv, safe: Array<[string, string]>): string {
  try { return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 10_000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: { ...base, ...configEnv(safe, base) } }); }
  catch (error) { scanFailed(error); }
}
function readAsync(cwd: string, args: string[], base: NodeJS.ProcessEnv, safe: Array<[string, string]>): Promise<string> {
  return new Promise((done, fail) => {
    execFile('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 10_000, maxBuffer: 4 * 1024 * 1024, env: { ...base, ...configEnv(safe, base) } }, (error, stdout, stderr) => {
      if (error) { try { scanFailed(Object.assign(error, { stderr })); } catch (failure) { fail(failure); } return; }
      done(stdout);
    });
  });
}
function snapshotSync(cwd: string, base: NodeJS.ProcessEnv): Snapshot {
  const key = resolve(cwd), files = configFiles(key), hit = cached(key, files);
  if (hit.snapshot) return hit.snapshot;
  const safe = safeDirectory(key, files);
  reads++;
  return remember(key, files, hit.stamp, parse(readSync(cwd, SCAN, base, safe)), base, safe);
}
async function snapshotAsync(cwd: string, base: NodeJS.ProcessEnv): Promise<Snapshot> {
  const key = resolve(cwd), files = configFiles(key), hit = cached(key, files);
  if (hit.snapshot) return hit.snapshot;
  const safe = safeDirectory(key, files);
  reads++;
  return remember(key, files, hit.stamp, parse(await readAsync(cwd, SCAN, base, safe)), base, safe);
}

/** The subcommand of a Git argument list (after global options such as `-c key=value`) and its index. */
function subcommand(args: string[]): { name: string | undefined; index: number } {
  let index = 0;
  while (index < args.length && args[index]!.startsWith('-')) index += args[index] === '-c' || args[index] === '-C' ? 2 : 1;
  return { name: args[index], index };
}
const FETCHING = new Set(['fetch', 'pull', 'ls-remote']);
/** The remote (name, URL or path) a fetch, pull, ls-remote or push names: its first argument that is no option. */
const remoteArgument = (args: string[], index: number): string | undefined => args.slice(index + 1).find((arg) => !arg.startsWith('-'));
/** A remote name whose configuration may be looked up. */
const REMOTE_NAME = /^\w[\w.-]*$/;
/**
 * The Git command that asks for the URLs a fetch, pull, ls-remote or push talks to, as Git resolves them
 * (`url.<base>.insteadOf` and `pushInsteadOf` applied); undefined for other commands.
 */
function urlQuery(name: string | undefined, remote: string | undefined): string[] | undefined {
  if (name === 'push') return remote ? ['remote', 'get-url', '--push', '--all', remote] : undefined;
  if (FETCHING.has(name ?? '')) return ['ls-remote', '--get-url', ...(remote ? [remote] : [])];
  return undefined;
}
/**
 * Whether Git starts the upload/receive-pack of `url` on this computer, as Git decides (connect.c, transport.c): a
 * path (also `.` and a Windows drive path) or a file: URL. SSH and git:// send the command to the server, HTTP(S) and
 * other remote helpers do not use it.
 */
function startsPackHere(url: string): boolean {
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(url)?.[1];
  if (scheme) return scheme.toLowerCase() === 'file';
  if (/^[A-Za-z][A-Za-z0-9+.-]*::/.test(url)) return false;
  if (process.platform === 'win32' && /^[A-Za-z]:[\\/]/.test(url)) return true;
  const colon = url.indexOf(':'), slash = url.indexOf('/');
  return colon < 0 || (slash >= 0 && slash < colon);
}
/** A shell word (Git runs a local upload/receive-pack through the shell). */
const shellWord = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
/**
 * Options a subcommand gets: a diff runs no external diff or textconv program; a transport runs Git's own
 * upload/receive-pack (the first configured one would win over any later setting), unless the user configured one for
 * the remote. Where Git starts it on this computer (`local`), it runs in the other repository without this
 * environment (Git clears the configuration variables there), so the settings travel on its command line, and it never
 * updates a checked-out branch's files there (which would run that repository's filters).
 */
function commandOptions(name: string | undefined, args: string[], index: number, userValue: (key: string) => string | undefined, local: boolean, settings: Array<[string, string]>): string[] {
  if (name === 'diff') return ['--no-ext-diff', '--no-textconv'];
  const remote = remoteArgument(args, index);
  const pack = (suffix: string, program: string) => (remote && REMOTE_NAME.test(remote) ? userValue(`remote.${remote}.${suffix}`) : undefined)
    ?? (local ? ['git', ...[...settings, ['core.alternateRefsCommand', ''], ['receive.denyCurrentBranch', 'refuse']].flatMap(([key, value]) => ['-c', shellWord(`${key}=${value}`)]), program].join(' ') : `git-${program}`);
  if (FETCHING.has(name ?? '')) return [`--upload-pack=${pack('uploadpack', 'upload-pack')}`];
  if (name === 'push') return [`--receive-pack=${pack('receivepack', 'receive-pack')}`];
  return [];
}
/**
 * Commands after which Git runs a child Git in another worktree's context (its gitdir, branch and config.worktree),
 * which this module did not read: git.ts runs them differently (gitWorktreeAdd; a removal after its own check).
 */
function childInOtherWorktree(name: string | undefined, args: string[], index: number): string | undefined {
  if (name !== 'worktree') return undefined;
  const action = args[index + 1], options = args.slice(index + 2, args.includes('--') ? args.indexOf('--') : undefined);
  if (action === 'add' && !options.includes('--no-checkout')) return 'Git: worktree add runs without its checkout here (gitWorktreeAdd in git.ts checks the new worktree out in a guarded command).';
  if (action === 'remove' && !options.some((option) => option === '--force' || option === '-f')) return 'Git: a worktree is removed with --force here, after the service checked it itself: Git\'s own check runs in that worktree\'s context, which AIWS did not read.';
  return undefined;
}

/** How one service Git command runs: its arguments and the environment added to `base`. */
export interface GitSafety { args: string[]; env: Record<string, string> }
/**
 * Decides how a command runs after reading the configuration, or throws a ControlError when the repository's own
 * configuration sets a key that has no harmless value. `askpass` is the helper Git asks for credentials when the user
 * configured no askpass program of their own.
 */
function decide(snapshot: Snapshot, args: string[], base: NodeJS.ProcessEnv, askpass: () => string, urls: string[] | undefined): GitSafety {
  const { name: command, index } = subcommand(args);
  const unread = childInOtherWorktree(command, args, index);
  if (unread) throw new Error(unread);
  const network = NETWORK_COMMANDS.has(command ?? '');
  const userValue = (key: string): string | undefined => {
    const lower = key.toLowerCase();
    for (let at = snapshot.trusted.length - 1; at >= 0; at--) if (snapshot.trusted[at]!.key.toLowerCase() === lower) return snapshot.trusted[at]!.value;
    return undefined;
  };
  const sshCommand = base.GIT_SSH_COMMAND ?? userValue('core.sshCommand') ?? (base.GIT_SSH ? undefined : 'ssh');
  // A partial clone fetches missing objects by itself, with the remote's configured upload-pack.
  const lazyFetch = [...snapshot.trusted, ...snapshot.untrusted].some((entry) => /^extensions\.partialclone$/i.test(entry.key) || (/^remote\..+\.promisor$/i.test(entry.key) && entry.value !== 'false'));
  for (const entry of snapshot.untrusted) {
    const refused = REFUSED.some((rule) => rule.pattern.test(entry.key) && (!rule.network || network))
      || (network && sshCommand === undefined && /^core\.sshcommand$/i.test(entry.key))
      || (!network && lazyFetch && /^remote\..+\.uploadpack$/i.test(entry.key));
    if (refused) throw new ControlError(`Git: the repository's own configuration sets ${entry.key} (${entry.origin.replace(/^file:/, '')}), which AIWS does not run Git with. Remove it, or set it in your global Git configuration instead.`, 409);
  }
  // The settings that hold whatever any configuration says; a local upload/receive-pack gets them on its command line.
  const fixed: Array<[string, string]> = [
    ['core.hooksPath', hooksFolder()], ...ALWAYS, ...snapshot.safe,
    ...PINNED.map(([key, fallback]): [string, string] => [key, userValue(key) ?? fallback]),
  ];
  const pairs = [...fixed];
  // The repository's credential helpers are dropped (an empty helper resets the list); the user's own follow in order.
  pairs.push(['credential.helper', ''], ...snapshot.trusted.filter((entry) => CREDENTIAL_HELPER.test(entry.key)).map((entry): [string, string] => [entry.key, entry.value]));
  const seen = new Set<string>();
  for (const entry of snapshot.untrusted) {
    const rule = GUARDED.find(([pattern]) => pattern.test(entry.key));
    if (rule && !seen.has(entry.key)) { seen.add(entry.key); pairs.push([entry.key, userValue(entry.key) ?? rule[1]]); }
  }
  return {
    // A URL that cannot be resolved counts as local: the settings then travel on the command line.
    args: [...args.slice(0, index + 1), ...commandOptions(command, args, index, userValue, !urls?.length || urls.some(startsPackHere), fixed), ...args.slice(index + 1)],
    env: {
      ...configEnv(pairs, base),
      // Environment variables outrank the configuration: no editor is opened, git:// takes no proxy command.
      GIT_EDITOR: ':', GIT_SEQUENCE_EDITOR: ':', GIT_PROXY_COMMAND: base.GIT_PROXY_COMMAND ?? '',
      GIT_ASKPASS: base.GIT_ASKPASS || userValue('core.askPass') || base.SSH_ASKPASS || askpass(),
      ...(sshCommand === undefined ? {} : { GIT_SSH_COMMAND: sshCommand }),
    },
  };
}

/** The URLs `urlQuery` printed; when it failed (a remote Git does not know, given as a URL or path), the remote argument itself. */
const urlsOf = (output: string | undefined, remote: string | undefined): string[] => output?.split('\n').map((line) => line.trim()).filter(Boolean) ?? (remote ? [remote] : []);
export function gitSafetySync(cwd: string, args: string[], base: NodeJS.ProcessEnv, askpass: () => string): GitSafety {
  const snapshot = snapshotSync(cwd, base), { name, index } = subcommand(args), remote = remoteArgument(args, index), query = urlQuery(name, remote);
  let urls: string[] | undefined;
  if (query) { let output: string | undefined; try { output = readSync(cwd, query, base, snapshot.safe); } catch { /* Not a configured remote. */ } urls = urlsOf(output, remote); }
  return decide(snapshot, args, base, askpass, urls);
}
export async function gitSafety(cwd: string, args: string[], base: NodeJS.ProcessEnv, askpass: () => string): Promise<GitSafety> {
  const snapshot = await snapshotAsync(cwd, base), { name, index } = subcommand(args), remote = remoteArgument(args, index), query = urlQuery(name, remote);
  const urls = query ? urlsOf(await readAsync(cwd, query, base, snapshot.safe).catch(() => undefined), remote) : undefined;
  return decide(snapshot, args, base, askpass, urls);
}

import type { Command } from 'commander';
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { gitAsync, gitQuery, isBranchName } from '../../../control-server/git.js';
import { BUNDLE_CONTENT_TYPE, DEFAULT_TRANSFER_TIMEOUT_SECONDS, RUN_INPUT_FOLDERS, RUN_INPUT_LIMITS, SOURCE_HEADERS, type TransferResult } from '../../../control-server/service/run-transfer-protocol.js';
import { resolveControlToken, resolveControlUrl } from '../../../shared/core/control-endpoint.js';
import { isPathInside } from '../../../shared/core/paths.js';
import { archivePath, readZipEntries } from '../../../shared/core/zip-archive.js';
import { controlFetch, print, segment } from './client.js';

/**
 * The worker side of the run workspace transfer (control-server/service/run-transfer.ts): the init step of a worker that
 * shares no disk with the service downloads the run's input and source, its finish step uploads the task branch. The
 * worker needs only the control URL and its run token; the code host's credentials never reach it.
 */

/** Where a worker reaches its run: the control URL, its run token and the run. `timeoutMs` bounds each download or upload. */
export interface TransferTarget { url: string; token: string | undefined; runId: string; timeoutMs: number }
/** What a download put where: the task branch and the commit the workspace starts from, and the number of input files. */
export interface DownloadedWorkspace { runId: string; branch: string; commit: string; inputFiles: number }

const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** Git configuration of a downloaded workspace: the run, its task branch and the commit the source held. */
const CONFIG = { run: 'aiws.run', branch: 'aiws.branch', base: 'aiws.base' } as const;
const runPath = (target: TransferTarget, action: string): string => `/api/runs/${segment(target.runId)}/workspace/${action}`;

/** A folder the download may fill: it does not exist yet or is empty, so nothing in it (such as a symbolic link) predates the download. */
function emptyFolder(path: string, name: string): string {
  const folder = resolve(path);
  if (existsSync(folder) && (!statSync(folder).isDirectory() || readdirSync(folder).length)) throw new Error(`The ${name} folder ${folder} must be empty.`);
  mkdirSync(folder, { recursive: true }); return folder;
}
async function withTemporaryFolder<T>(work: (folder: string) => Promise<T>): Promise<T> {
  const folder = mkdtempSync(join(tmpdir(), 'aiws-transfer-'));
  try { return await work(folder); } finally { rmSync(folder, { recursive: true, force: true }); }
}

/**
 * Downloads the run's source into `workspace` (a clone of the task branch at the run's commit, without a remote) and,
 * when their folders are given, the run's input (prompt.md, agents.json, images) and skills. Archive entries can only
 * be plain files inside their folder: absolute paths, `..` and symbolic links are refused.
 */
export async function downloadRunWorkspace(target: TransferTarget, folders: { workspace: string; input?: string; skills?: string }): Promise<DownloadedWorkspace> {
  const workspace = emptyFolder(folders.workspace, 'workspace');
  const roots = { input: folders.input && emptyFolder(folders.input, 'input'), skills: folders.skills && emptyFolder(folders.skills, 'skills') };
  let inputFiles = 0;
  if (roots.input || roots.skills) {
    const archive = Buffer.from(await (await controlFetch(target.url, target.token, runPath(target, 'input'), {}, target.timeoutMs)).arrayBuffer());
    const entry = (name: string): string => {
      const path = archivePath(name), top = path?.split('/')[0];
      if (!path || !RUN_INPUT_FOLDERS.includes(top ?? '') || path === top) throw new Error(`The run input has an entry outside its folders: ${name}`);
      return path;
    };
    for (const [path, file] of readZipEntries(archive, RUN_INPUT_LIMITS, entry, (message) => { throw new Error(message); })) {
      const [top, ...rest] = path.split('/'), root = roots[top as keyof typeof roots];
      if (!root) continue;
      const destination = resolve(root, ...rest);
      if (!isPathInside(root, destination)) throw new Error(`The run input has an entry outside its folders: ${path}`);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, file.content, { flag: 'wx', mode: file.executable ? 0o755 : 0o644 });
      inputFiles++;
    }
  }
  return withTemporaryFolder(async (temporary) => {
    const response = await controlFetch(target.url, target.token, runPath(target, 'source'), {}, target.timeoutMs);
    const branch = response.headers.get(SOURCE_HEADERS.branch) ?? '', commit = response.headers.get(SOURCE_HEADERS.commit) ?? '';
    if (!isBranchName(branch) || !COMMIT.test(commit) || !response.body) throw new Error('The control server sent no valid source bundle.');
    const bundle = join(temporary, 'source.bundle');
    await pipeline(Readable.fromWeb(response.body as ReadableStream<Uint8Array>), createWriteStream(bundle, { flags: 'wx' }));
    await gitAsync(temporary, ['clone', '--quiet', '--branch', branch, '--', bundle, workspace], target.timeoutMs);
    // The bundle file goes away: the workspace keeps no remote, so nothing points back at it.
    await gitAsync(workspace, ['remote', 'remove', 'origin']);
    const head = await gitAsync(workspace, ['rev-parse', 'HEAD']);
    if (head !== commit) throw new Error(`The source bundle holds ${head}, not ${commit}.`);
    for (const [key, value] of [[CONFIG.run, target.runId], [CONFIG.branch, branch], [CONFIG.base, commit]] as const) await gitAsync(workspace, ['config', '--local', key, value]);
    return { runId: target.runId, branch, commit, inputFiles };
  });
}

/**
 * Uploads the task branch of a workspace `downloadRunWorkspace` filled: uncommitted changes on the branch are committed
 * first, then the commits since the downloaded one go to the service as a Git bundle. Without new commits nothing is
 * sent. The service applies the result to the task branch and delivers it.
 */
export async function uploadRunResult(target: TransferTarget, folder: string): Promise<TransferResult> {
  const workspace = resolve(folder), setting = (key: string): string => gitQuery(workspace, ['config', '--local', '--get', key]);
  const runId = setting(CONFIG.run), branch = setting(CONFIG.branch), base = setting(CONFIG.base);
  if (!branch || !COMMIT.test(base)) throw new Error(`${workspace} is not a workspace that "aiws control transfer download" created.`);
  if (runId !== target.runId) throw new Error(`${workspace} belongs to run ${runId}, not ${target.runId}.`);
  const onBranch = gitQuery(workspace, ['symbolic-ref', '--short', 'HEAD']) === branch;
  if (await gitAsync(workspace, ['status', '--porcelain'])) {
    if (!onBranch) throw new Error(`The workspace has uncommitted changes, but it is not on the task branch ${branch}. Commit them to ${branch} first.`);
    // A worker image without a Git identity still records the agent's last changes.
    const identity = gitQuery(workspace, ['config', 'user.email']) ? [] : ['-c', 'user.name=AIWS worker', '-c', 'user.email=aiws-worker@localhost'];
    await gitAsync(workspace, ['add', '--all']);
    await gitAsync(workspace, [...identity, 'commit', '--quiet', '-m', `Uncommitted changes at the end of run ${runId}`]);
  }
  const head = await gitAsync(workspace, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`]);
  if (head === base) return { runId, branch, base, head, commits: 0 };
  return withTemporaryFolder(async (temporary) => {
    const bundle = join(temporary, 'result.bundle');
    await gitAsync(workspace, ['bundle', 'create', '--quiet', bundle, `${base}..refs/heads/${branch}`], target.timeoutMs);
    // A function, so the bundle can be sent again with a replaced token (controlFetch).
    const response = await controlFetch(target.url, target.token, `${runPath(target, 'result')}?base=${base}`, () => ({
      method: 'POST', body: Readable.toWeb(createReadStream(bundle)) as unknown as BodyInit, duplex: 'half', headers: { 'content-type': BUNDLE_CONTENT_TYPE, 'content-length': String(statSync(bundle).size) },
    } as RequestInit), target.timeoutMs);
    const result = await response.json() as TransferResult;
    // The task branch on the service is now at the uploaded commit: a later upload (the finish step after a completion) starts there.
    await gitAsync(workspace, ['config', '--local', CONFIG.base, result.head]);
    return result;
  });
}

/**
 * `aiws control complete` in a workspace `downloadRunWorkspace` filled for this run uploads the result first, so it
 * reaches the service before the run ends, and a refused result (a protected path, a rewritten branch) stops the
 * completion where the agent sees why. Elsewhere (native and Docker workspaces) it does nothing.
 */
export async function uploadBeforeCompletion(command: Command, runId: string, folder: string): Promise<void> {
  const top = gitQuery(resolve(folder), ['rev-parse', '--show-toplevel']);
  if (!top || gitQuery(top, ['config', '--local', '--get', CONFIG.run]) !== runId) return;
  const result = await uploadRunResult({ url: resolveControlUrl(command.optsWithGlobals<{ url?: string }>().url), token: resolveControlToken(), runId, timeoutMs: DEFAULT_TRANSFER_TIMEOUT_SECONDS * 1000 }, top);
  process.stderr.write(`Uploaded the result to ${result.branch}: ${result.commits} new commit${result.commits === 1 ? '' : 's'}.\n`);
}

/** `aiws control transfer`: the init and finish steps of a worker that shares no disk with the service. */
export function registerTransferCommands(control: Command): void {
  const transfer = control.command('transfer').description('Move a run\'s workspace to a remote worker and its result back; the worker\'s run token is enough.');
  const target = (options: Record<string, any>, command: Command): TransferTarget => {
    if (!options.run) throw new Error('Use --run or AIWS_RUN_ID.');
    const seconds = Number(options.timeout);
    if (!Number.isInteger(seconds) || seconds < 1) throw new Error('--timeout must be a whole number of seconds.');
    return { url: resolveControlUrl(command.optsWithGlobals<{ url?: string }>().url), token: resolveControlToken(), runId: options.run, timeoutMs: seconds * 1000 };
  };
  transfer.command('download').description('Download the run\'s source into an empty workspace folder (a clone of its task branch), and its input and skills.')
    .option('--run <id>', 'run ID', process.env.AIWS_RUN_ID).requiredOption('--workspace <dir>', 'empty folder for the source')
    .option('--input <dir>', 'empty folder for the run input: prompt.md, agents.json, images').option('--skills <dir>', 'empty folder for the run\'s skills')
    .option('--timeout <seconds>', 'longest each download may take', String(DEFAULT_TRANSFER_TIMEOUT_SECONDS))
    .action(async (options, command) => print(await downloadRunWorkspace(target(options, command), { workspace: options.workspace, ...(options.input ? { input: options.input } : {}), ...(options.skills ? { skills: options.skills } : {}) })));
  transfer.command('upload').description('Commit what is left and upload the task branch\'s new commits as the run\'s result.')
    .option('--run <id>', 'run ID', process.env.AIWS_RUN_ID).requiredOption('--workspace <dir>', 'the folder "transfer download" filled')
    .option('--timeout <seconds>', 'longest the upload may take', String(DEFAULT_TRANSFER_TIMEOUT_SECONDS))
    .action(async (options, command) => print(await uploadRunResult(target(options, command), options.workspace)));
}

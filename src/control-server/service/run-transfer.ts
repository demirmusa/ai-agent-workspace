import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { REPOSITORY_CONFIG_DIRECTORY, REPOSITORY_CONFIG_FILENAME } from '../../shared/core/paths.js';
import { folderFiles, writeZipFile, type ArchiveSource } from '../../shared/core/zip-archive.js';
import { ProtectedPathsSchema } from '../../shared/config/schema.js';
import { git, gitAsync, gitQuery, gitResult } from '../git.js';
import { ControlError, type Run, type Task } from '../types.js';
import { runEnded } from './common.js';
import { RUN_INPUT_FOLDERS, RUN_INPUT_LIMITS, type TransferResult } from './run-transfer-protocol.js';
import type { ControlContext } from './context.js';

/**
 * Moves a run's workspace to a worker that shares no disk with the service (a Kubernetes pod) and its result back.
 * The worker downloads the run input (an archive) and the source (a Git bundle of the task branch), works, and uploads
 * the task branch as a Git bundle. The service checks the bundle, fast-forwards the task branch in the run's workspace
 * on this machine and delivers it as usual (commit, push, pull request) with its own code host credentials: a worker
 * never gets them. Every transfer is streamed through a file, limited in size and time, and allowed only while its run
 * is active; a result also while the run's process is finishing after it completed or failed.
 */

export interface TransferLimits {
  /** The largest source bundle served and result bundle accepted, in bytes. */
  maxBytes: number;
  /** How long one download or upload, and each Git command of it, may take. */
  timeoutMs: number;
}
export const DEFAULT_TRANSFER_LIMITS: Readonly<TransferLimits> = Object.freeze({ maxBytes: 2 * 1024 ** 3, timeoutMs: 15 * 60_000 });

const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const fail = (message: string): never => { throw new ControlError(message, 409); };
const short = (sha: string): string => sha.slice(0, 7);

/** The limits from AIWS_CONTROL_TRANSFER_MAX_MB and AIWS_CONTROL_TRANSFER_TIMEOUT_SECONDS; the defaults where they are not set. */
export function transferLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): TransferLimits {
  const number = (name: string): number | undefined => {
    const value = env[name]?.trim();
    if (!value) return undefined;
    if (!/^\d+$/.test(value) || Number(value) < 1) throw new ControlError(`${name} must be a whole number above 0.`);
    return Number(value);
  };
  const megabytes = number('AIWS_CONTROL_TRANSFER_MAX_MB'), seconds = number('AIWS_CONTROL_TRANSFER_TIMEOUT_SECONDS');
  return { maxBytes: megabytes ? megabytes * 1024 ** 2 : DEFAULT_TRANSFER_LIMITS.maxBytes, timeoutMs: seconds ? seconds * 1000 : DEFAULT_TRANSFER_LIMITS.timeoutMs };
}

/** A temporary file for one download. The HTTP sender calls remove on success or disconnect. */
export interface TransferFile { path: string; size: number; source?: { branch: string; commit: string }; remove(): void }

export class RunTransfer {
  /** Runs whose result is being received or applied; one at a time per run. */
  private readonly receiving = new Set<string>();
  constructor(private readonly ctx: ControlContext, readonly limits: TransferLimits) {}

  /** The run's input as a ZIP archive: `input/` (prompt.md, agents.json, images) and `skills/`. Symbolic links are refused. */
  async input(runId: string): Promise<TransferFile> {
    const run = this.activeRun(runId), files: ArchiveSource[] = [], folders: Readonly<Record<string, string | undefined>> = { input: run.inputDirectory, skills: run.skillsDirectory };
    let total = 0;
    for (const prefix of RUN_INPUT_FOLDERS) {
      const folder = folders[prefix];
      if (!folder || !existsSync(folder)) continue;
      for (const file of folderFiles(folder, RUN_INPUT_LIMITS, 'The run input', fail)) {
        total += file.size;
        if (files.length >= RUN_INPUT_LIMITS.files || total > RUN_INPUT_LIMITS.totalBytes) fail(`The run input may hold at most ${RUN_INPUT_LIMITS.files} files and ${RUN_INPUT_LIMITS.totalBytes / 1024 ** 2} MiB.`);
        file.entry = `${prefix}/${file.path}`;
        files.push(file);
      }
    }
    return this.download(run, 'input', (path) => writeZipFile(files, path, this.limits.timeoutMs));
  }

  /**
   * A Git bundle of the run's task branch with its history, written to a file of the run. It holds commits only: no
   * working tree changes, configuration, credentials, hooks or other branches. The workspace must be committed.
   */
  async source(runId: string): Promise<TransferFile> {
    const run = this.activeRun(runId), { workspace, branch } = this.workspace(run);
    if (git(workspace, 'status', '--porcelain')) fail('The run workspace on the server has uncommitted changes; a worker can only start from a commit. Commit or discard them first.');
    const commit = git(workspace, 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`);
    const file = await this.download(run, 'source', async (path) => {
      await gitAsync(workspace, ['bundle', 'create', '--quiet', path, `refs/heads/${branch}`], this.limits.timeoutMs);
    });
    return { ...file, source: { branch, commit } };
  }

  /** Build one complete file before sending headers. A run may have ended during packing. */
  private async download(run: Run, kind: 'input' | 'source', build: (path: string) => Promise<void>): Promise<TransferFile> {
    const path = join(this.folder(run), `${kind}-${randomUUID()}.${kind === 'input' ? 'zip' : 'bundle'}`), remove = (): void => rmSync(path, { force: true });
    try {
      await build(path);
      this.activeRun(run.id);
      const size = statSync(path).size;
      if (kind === 'source' && size > this.limits.maxBytes) throw new ControlError(`The repository bundle is ${megabytes(size)}, more than the transfer limit of ${megabytes(this.limits.maxBytes)} (AIWS_CONTROL_TRANSFER_MAX_MB).`, 413);
      return { path, size, remove };
    } catch (error) { remove(); throw error; }
  }

  /**
   * Receives a worker's result and applies it to the task branch. `receive` writes the uploaded bundle to the given
   * file. The bundle must hold only the task branch, start from `base` (the commit of the source download) and fit the
   * repository's protected paths; the branch then fast-forwards to it. `holds` tells whether the caller's credential is
   * still valid; it is asked again right before the branch moves.
   */
  async receiveResult(runId: string, base: unknown, receive: (path: string) => Promise<number>, holds: () => boolean): Promise<TransferResult> {
    const run = this.ctx.run(runId);
    this.assertAccepts(run);
    const { workspace, branch } = this.workspace(run), ref = `refs/heads/${branch}`;
    if (typeof base !== 'string' || !COMMIT.test(base)) throw new ControlError('Name the commit the result is based on (the source download\'s commit) as ?base=<commit>.');
    if (this.receiving.has(run.id)) fail('A result of this run is already being received.');
    this.receiving.add(run.id);
    const folder = this.folder(run), path = join(folder, `result-${randomUUID()}.bundle`);
    try {
      await receive(path);
      const heads = (await gitAsync(workspace, ['bundle', 'list-heads', path], this.limits.timeoutMs).catch(() => { throw new ControlError('The upload is not a Git bundle.', 422); })).split('\n').filter(Boolean).map((line) => line.split(' '));
      const head = heads.length === 1 && heads[0]![1] === ref ? heads[0]![0]! : undefined;
      if (!head || !COMMIT.test(head)) throw new ControlError(`The bundle may hold only the task branch ${ref}; it holds ${heads.map((entry) => entry[1] ?? entry[0]).join(', ') || 'no branch'}.`, 422);
      const verified = await gitResult(workspace, ['bundle', 'verify', '--quiet', path], this.limits.timeoutMs);
      if (verified.code) throw new ControlError(`The bundle does not fit this repository: ${(verified.stderr || verified.stdout).trim().split('\n').slice(0, 5).join(' ')}`, 422);
      const current = git(workspace, 'rev-parse', '--verify', `${ref}^{commit}`);
      if (current !== base) fail(`The task branch is at ${short(current)}, but the result starts from ${short(base)}. Download the source again and redo the work on top of it.`);
      if (head === base) return { runId: run.id, branch, base, head, commits: 0 };
      await gitAsync(workspace, ['-c', 'transfer.fsckObjects=true', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', path, ref], this.limits.timeoutMs);
      if ((await gitResult(workspace, ['merge-base', '--is-ancestor', base, head])).code) throw new ControlError(`The result does not build on ${short(base)}, the commit the source download held: only new commits on top of it are accepted.`, 422);
      await this.assertProtectedPaths(workspace, base, head);
      const commits = Number(await gitAsync(workspace, ['rev-list', '--count', `${base}..${head}`]));
      // Nothing may interleave from here: the run's credential, the run and the branch are checked once more, then the branch moves.
      if (!holds() || !this.accepts(run)) fail('The run ended before its result arrived.');
      if (gitQuery(workspace, ['symbolic-ref', '--short', 'HEAD']) !== branch) fail(`The run workspace on the server is no longer on ${branch}.`);
      if (git(workspace, 'rev-parse', '--verify', `${ref}^{commit}`) !== base) fail('The task branch changed while the result was being checked. Download the source again.');
      git(workspace, 'merge', '--ff-only', '--no-stat', head);
      const task = this.ctx.task(run.taskId);
      this.ctx.event(run.id, task.id, 'transfer.result', `Applied the worker's result to ${branch}: ${commits} new commit${commits === 1 ? '' : 's'} (${short(base)}..${short(head)}).`, { base, head, commits });
      this.ctx.changed({ runs: [run] });
      return { runId: run.id, branch, base, head, commits };
    } finally { rmSync(path, { force: true }); this.receiving.delete(run.id); }
  }

  /** A run whose input and source a worker may download: one that has not ended. */
  private activeRun(runId: string): Run {
    const run = this.ctx.run(runId);
    if (runEnded(run)) fail('The run has ended; its workspace can no longer be transferred.');
    return run;
  }
  /** A result is accepted while the run is active, and after it completed or failed while its process is still finishing (a worker's finish step). */
  private accepts(run: Run): boolean { return !runEnded(run) || (['completed', 'failed'].includes(run.status) && this.ctx.handles.has(run.id)); }
  private assertAccepts(run: Run): void { if (!this.accepts(run)) fail('The run has ended; its result can no longer be uploaded.'); }
  /** The run's Git workspace on this machine and its task branch. */
  private workspace(run: Run): { workspace: string; branch: string; task: Task } {
    const task = this.ctx.task(run.taskId), project = this.ctx.project(task.projectId);
    const branch = task.worktree?.branch ?? task.taskBranch, main = task.worktree?.mainBranch ?? project.mainBranch ?? project.defaultBranch;
    if (project.general || !branch || branch === main) fail('This run has no task branch to transfer: only Git projects with task branches can run on remote workers.');
    const workspace = this.ctx.runWorkspace(run);
    if (!existsSync(workspace) || gitQuery(workspace, ['symbolic-ref', '--short', 'HEAD']) !== branch) fail(`The run workspace on the server is not on its task branch ${branch}.`);
    return { workspace, branch: branch!, task };
  }
  /** The run's own folder for bundles in flight. */
  private folder(run: Run): string {
    const folder = join(this.ctx.store.directory, 'runs', run.id, 'transfer');
    mkdirSync(folder, { recursive: true, mode: 0o700 }); return folder;
  }
  /**
   * The repository's protected paths (`security.protectedPaths` of .aiworkspace/config.json) as of `base`, so a result
   * cannot loosen its own rule. A file that exists but cannot be read refuses the result rather than skipping the rule.
   */
  private async assertProtectedPaths(workspace: string, base: string, head: string): Promise<void> {
    const file = `${REPOSITORY_CONFIG_DIRECTORY}/${REPOSITORY_CONFIG_FILENAME}`, shown = await gitResult(workspace, ['cat-file', '-p', `${base}:${file}`]);
    if (shown.code) return;
    let patterns: string[] | undefined;
    try {
      const value = (JSON.parse(shown.stdout) as { security?: { protectedPaths?: unknown } } | null)?.security?.protectedPaths;
      patterns = value === undefined ? undefined : ProtectedPathsSchema.parse(value);
    } catch { throw new ControlError(`The protected paths of ${file} cannot be read, so the result is refused. Fix the file on the base branch.`, 422); }
    if (!patterns?.length) return;
    const changed = (await gitAsync(workspace, ['diff', '--name-only', '--no-renames', '-z', base, head, '--', ...patterns.map((pattern) => `:(glob)${pattern.replaceAll('\\', '/')}`)], this.limits.timeoutMs)).split('\0').filter(Boolean);
    if (changed.length) throw new ControlError(`The result changes protected paths (${file}): ${changed.slice(0, 20).join(', ')}${changed.length > 20 ? ` and ${changed.length - 20} more` : ''}.`, 403);
  }
}

const megabytes = (bytes: number): string => `${Math.ceil(bytes / 1024 ** 2)} MiB`;

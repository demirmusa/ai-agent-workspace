import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlService } from '../service.js';
import type { CodeHostProvider } from '../code-hosts.js';
import type { AuditRecord } from '../audit-log.js';
import { removeTempRoot } from './helpers/temp-root.js';
import { storedEvents } from './helpers/journal.js';

const roots: string[] = [], services: ControlService[] = [];
afterEach(async () => {
  vi.restoreAllMocks(); await Promise.all(services.splice(0).map((service) => service.close()));
  for (const root of roots.splice(0)) await removeTempRoot(root);
});
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/**
 * A code host that is neither GitHub nor Azure DevOps: delivery reaches it only through the provider-neutral
 * `pullRequests` contract. Its pull request is opened on the real bare `origin`: `create` pushes the task branch there,
 * `merge` moves origin's main to the branch, as the host would after merging (or only confirms a merge already on
 * origin's main, as after a person merged on the host), and `deleteBranch` finds the branch gone when delivery already
 * deleted the pushed copy.
 */
function setup(options: { mergeMode?: 'pull-request' | 'branch' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'aiws-delivery-audit-')); roots.push(root);
  const origin = join(root, 'origin.git'), repo = join(root, 'repo'); mkdirSync(repo);
  git(root, 'init', '--bare', '-b', 'main', origin);
  git(repo, 'init', '-b', 'main'); git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@localhost');
  writeFileSync(join(repo, 'base.txt'), 'base\n'); git(repo, 'add', '.'); git(repo, 'commit', '-m', 'Initial');
  git(repo, 'remote', 'add', 'origin', origin); git(repo, 'push', 'origin', 'main');
  const opened: string[] = [];
  const host: CodeHostProvider = {
    id: 'forge', name: 'Forge',
    connections: { validate: (input) => ({ host: 'forge', repository: String(input.repository) }), connect: async () => ({ host: 'forge', repository: 'acme/app' }) },
    pullRequests: {
      async create(_project, task) {
        const path = task.worktree?.path ?? repo, branch = task.worktree?.branch ?? task.taskBranch!;
        git(path, 'add', '--all'); git(path, 'commit', '-m', 'Task changes');
        git(path, 'push', 'origin', `refs/heads/${branch}:refs/heads/${branch}`);
        opened.push(branch);
        return { number: 7, url: 'https://forge.test/acme/app/pull/7', headSha: git(path, 'rev-parse', 'HEAD') };
      },
      changes: async () => ({ root: null, branch: null, base: null, files: [], patches: {}, additions: 0, deletions: 0, truncated: false }),
      async merge(_project, task) {
        if (!task.pullRequest?.mergeRequested) return { number: 7, url: 'https://forge.test/acme/app/pull/7', merged: false, message: 'Forge waits for a review.', headSha: task.pullRequest!.headSha! };
        const headSha = task.pullRequest.headSha!, pull = { number: 7, url: 'https://forge.test/acme/app/pull/7', merged: true, headSha, headRef: task.taskBranch, mergeSha: headSha };
        if (git(origin, 'rev-parse', 'refs/heads/main') === headSha) return { ...pull, alreadyMerged: true, message: 'Forge confirms that the pull request was merged.' };
        git(origin, 'update-ref', 'refs/heads/main', headSha);
        return { ...pull, message: 'Forge merged the pull request.' };
      },
      deleteBranch: async () => false,
    },
  };
  const service = new ControlService({ dataDir: join(root, 'data'), history: { codexHome: join(root, 'codex'), claudeHome: join(root, 'claude') }, liveSessions: { evidence: async () => ({ processes: [], owners: {} }) } }); services.push(service);
  service.pluginEnabled = () => true;
  service.codeHosts.register('test.forge', host);
  service.updateSettings({ autoSyncSeconds: 0, taskMergeMode: options.mergeMode ?? 'pull-request' });
  const project = service.createProject({ name: 'Forge app', repositoryPath: repo, useWorktree: true, mainBranch: 'main', defaultBranch: 'main', ...(options.mergeMode === 'branch' ? {} : { connection: { host: 'forge', repository: 'acme/app' } }) });
  const task = (title: string, script = "require('fs').writeFileSync('result.txt','done')") => service.createTask({ projectId: project.id, title, provider: 'command', command: { executable: process.execPath, args: ['-e', script] } });
  const audit = (type: string): AuditRecord[] => service.auditLog.query({ type }, 500).items.filter((record) => record.type === type);
  const events = (taskId: string, type: string) => storedEvents(service.store).filter((event) => event.taskId === taskId && event.type === type);
  return { root, origin, repo, service, project, task, audit, events, opened };
}
const serviceActor = { source: 'service', actor: { kind: 'service', name: 'AIWS' } };

describe('delivery records what it writes to the code host', () => {
  it('journals and audits the push, the new pull request and the deleted branch as the service, through any code host', async () => {
    const { origin, service, project, task, audit, events, opened } = setup();
    const item = task('Add the result file'); service.startTask(item.id);
    await vi.waitFor(() => expect(service.task(item.id)).toMatchObject({ status: 'review', pullRequest: { number: 7 } }), { timeout: 15_000 });
    const runId = service.task(item.id).currentRunId!, branch = service.task(item.id).taskBranch!;
    expect(opened).toEqual([branch]);

    // Journal: the push and the new pull request, with the host's id as their prefix like every delivery event.
    expect(events(item.id, 'forge.branch.pushed')).toEqual([expect.objectContaining({ runId, message: expect.stringMatching(new RegExp(`^Pushed ${branch} \\([0-9a-f]{7}\\) to Forge\\.$`)), data: expect.objectContaining({ host: 'forge', branch, number: 7 }) })]);
    expect(events(item.id, 'forge.pull-request.opened')).toEqual([expect.objectContaining({ runId, message: `Opened pull request #7 for ${branch} on Forge: https://forge.test/acme/app/pull/7` })]);

    // Audit: the service's credential did it, so the service is the actor; the run, task and project say what for.
    expect(audit('git.push')).toEqual([expect.objectContaining({ ...serviceActor, category: 'merge', projectId: project.id, taskId: item.id, message: `AIWS pushed branch ${branch} of task Add the result file to Forge.`, data: expect.objectContaining({ runId, host: 'forge', branch, number: 7, headSha: expect.stringMatching(/^[0-9a-f]{40}$/) }) })]);
    expect(audit('pull-request.opened')).toEqual([expect.objectContaining({ ...serviceActor, category: 'merge', projectId: project.id, taskId: item.id, message: 'AIWS opened pull request #7 for task Add the result file on Forge.', data: expect.objectContaining({ runId, number: 7, url: 'https://forge.test/acme/app/pull/7' }) })]);

    // Done requests the merge: the host merges, delivery deletes the pushed copy with `git push --delete` and records it.
    service.updateTask(item.id, { status: 'done' });
    await vi.waitFor(() => expect(service.task(item.id).status).toBe('done'), { timeout: 15_000 });
    const headSha = service.task(item.id).pullRequest!.headSha!;
    expect(events(item.id, 'forge.merge')).toEqual([expect.objectContaining({ runId, message: 'Forge merged the pull request.', data: { host: 'forge', number: 7, url: 'https://forge.test/acme/app/pull/7', headSha, mergeSha: headSha } })]);
    expect(audit('pull-request.merged')).toEqual([expect.objectContaining({ ...serviceActor, category: 'merge', projectId: project.id, taskId: item.id, message: 'AIWS merged pull request #7 of task Add the result file on Forge.', data: { runId, host: 'forge', number: 7, url: 'https://forge.test/acme/app/pull/7', headSha, mergeSha: headSha } })]);
    expect(git(origin, 'branch', '--list', branch)).toBe('');
    expect(events(item.id, 'forge.branch.deleted')).toEqual([expect.objectContaining({ runId, message: `Deleted merged branch ${branch} on origin.` })]);
    expect(audit('git.delete')).toEqual([expect.objectContaining({ ...serviceActor, category: 'merge', projectId: project.id, taskId: item.id, message: `AIWS deleted merged branch ${branch} of task Add the result file on origin.`, data: { runId, branch, remote: 'origin' } })]);
    // Pushing again to the pull request already open is a push, not a second pull request.
    expect(audit('pull-request.opened')).toHaveLength(1);
    expect(events(item.id, 'forge.pull-request.opened')).toHaveLength(1);
  }, 30_000);

  it('does not audit a merge that a person already made on the code host as the service\'s', async () => {
    const { origin, service, task, audit, events } = setup();
    const item = task('Merged by a person'); service.startTask(item.id);
    await vi.waitFor(() => expect(service.task(item.id)).toMatchObject({ status: 'review', pullRequest: { number: 7 } }), { timeout: 15_000 });
    git(origin, 'update-ref', 'refs/heads/main', service.task(item.id).pullRequest!.headSha!);
    service.updateTask(item.id, { status: 'done' });
    await vi.waitFor(() => expect(service.task(item.id).status).toBe('done'), { timeout: 15_000 });
    expect(events(item.id, 'forge.merge')).toEqual([expect.objectContaining({ message: 'Forge confirms that the pull request was merged.' })]);
    expect(audit('pull-request.merged')).toEqual([]);
  }, 30_000);

  it('records the deletion of a pushed copy after a local merge as a worktree event', async () => {
    const { origin, service, task, audit, events } = setup({ mergeMode: 'branch' });
    const item = task('Pushed by the agent', "const {execSync}=require('child_process');require('fs').writeFileSync('pushed.txt','x');execSync('git add -A && git commit -m pushed && git push origin HEAD',{stdio:'ignore'})");
    service.startTask(item.id);
    await vi.waitFor(() => expect(service.task(item.id).status).toBe('review'), { timeout: 15_000 });
    const branch = service.task(item.id).taskBranch!;
    expect(git(origin, 'branch', '--list', branch)).not.toBe('');
    service.updateTask(item.id, { status: 'done' });
    await vi.waitFor(() => expect(service.task(item.id).status).toBe('done'), { timeout: 15_000 });
    expect(git(origin, 'branch', '--list', branch)).toBe('');
    expect(events(item.id, 'worktree.branch.deleted')).toEqual([expect.objectContaining({ message: `Deleted merged branch ${branch} on origin.` })]);
    expect(audit('git.delete')).toEqual([expect.objectContaining({ ...serviceActor, taskId: item.id, data: expect.objectContaining({ branch, remote: 'origin' }) })]);
    // A local merge pushes nothing and opens no pull request.
    expect(audit('git.push')).toEqual([]);
    expect(audit('pull-request.opened')).toEqual([]);
  }, 30_000);
});

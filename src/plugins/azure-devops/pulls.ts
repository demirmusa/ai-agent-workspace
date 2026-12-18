import { taskTitle } from '../../shared/core/task-title.js';
import { gitAsync, remoteGit } from '../../control-server/git.js';
import { NoPullRequestChanges, PullRequestConflict, type PullRequestMerge } from '../../control-server/code-hosts.js';
import type { GitChange, GitChanges } from '../../control-server/repository-git.js';
import { commitTaskBranch } from '../../control-server/worktrees.js';
import { ControlError, type Project, type Task } from '../../control-server/types.js';
import { repositoryOf, sameName, segment, type AzureDevOpsApi, type AzureRepository } from './api.js';

/** Task pull requests in Azure Repos: creating them from task branches, reading their files, completing them and deleting merged branches. */

/** Pull requests AIWS opens carry this marker in their (Markdown) description, which does not show it. */
export const pullRequestMarker = (taskId: string): string => `<!-- aiws-task:${taskId} -->`;
/** Azure Repos refuses longer pull request descriptions and titles. */
const MAX_DESCRIPTION = 4_000, MAX_TITLE = 400;
/** The Git security namespace and its GenericContribute (push) bit. */
const GIT_NAMESPACE = '2e9eb7ed-3c0a-47d4-87c1-0ffdd275fd87', GENERIC_CONTRIBUTE = 4;
/** The "Limit merge types" branch policy. */
const MERGE_TYPES_POLICY = 'fa4e907d-c16b-4a4c-9dfa-4916e5d171ab';
const NO_COMMIT = '0'.repeat(40);
const MAX_CHANGE_PAGES = 20;

interface RepositoryInfo { id: string; name: string; project: { id: string; name: string }; defaultBranch?: string; webUrl?: string }
const repositoryPath = (repository: AzureRepository): string => `${segment(repository.project)}/_apis/git/repositories/${segment(repository.name)}`;
const branchName = (ref: unknown): string | undefined => typeof ref === 'string' && ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : undefined;
/** A description with the marker at its end, cut so the whole fits Azure's limit. */
const markedDescription = (text: string, taskId: string): string => { const marker = `\n\n${pullRequestMarker(taskId)}`; return `${text.trimEnd().slice(0, MAX_DESCRIPTION - marker.length)}${marker}`; };

async function slugOf(api: AzureDevOpsApi, project: Project): Promise<AzureRepository> {
  return repositoryOf(project.connection?.repository ?? await api.repositorySlug(project.repositoryPath));
}
async function repositoryInfo(api: AzureDevOpsApi, repository: AzureRepository): Promise<RepositoryInfo> {
  const value = await api.api<RepositoryInfo>(repository.organization, repositoryPath(repository));
  if (typeof value?.id !== 'string' || typeof value.project?.id !== 'string') throw new ControlError('Azure DevOps returned no repository.', 502);
  return value;
}
const pullUrl = (api: AzureDevOpsApi, repository: AzureRepository, id: number): string => api.webUrl(repository.organization, `${segment(repository.project)}/_git/${segment(repository.name)}/pullrequest/${id}`);
/** A pull request of this repository, not from a fork. */
const ownPull = (pull: any, info: RepositoryInfo): boolean => pull?.repository?.id === info.id && !pull.forkSource && Number.isSafeInteger(pull.pullRequestId);

/** Delete a merged branch on Azure Repos; never the default branch. Returns false when it no longer exists. */
export async function deleteRemoteBranch(api: AzureDevOpsApi, project: Project, branch: string): Promise<boolean> {
  const repository = await slugOf(api, project), info = await repositoryInfo(api, repository);
  if (!branch || `refs/heads/${branch}` === info.defaultBranch) return false;
  const refs = await api.api<{ value?: any[] }>(repository.organization, `${repositoryPath(repository)}/refs?filter=${encodeURIComponent(`heads/${branch}`)}`);
  const ref = refs?.value?.find((entry) => entry?.name === `refs/heads/${branch}`);
  if (typeof ref?.objectId !== 'string') return false;
  const result = await api.api<{ value?: any[] }>(repository.organization, `${repositoryPath(repository)}/refs`, 'POST', [{ name: `refs/heads/${branch}`, oldObjectId: ref.objectId, newObjectId: NO_COMMIT }]);
  return result?.value?.[0]?.success === true;
}

/** Commits and pushes the task branch, then opens its pull request or adopts the one already open (by marker, or the agent's own on the branch). */
export async function createTaskPullRequest(api: AzureDevOpsApi, project: Project, task: Task): Promise<NonNullable<Task['pullRequest']>> {
  const tree = task.worktree ?? (task.taskBranch ? { path: project.repositoryPath, branch: task.taskBranch, mainBranch: project.mainBranch ?? project.defaultBranch ?? 'main' } : null);
  if (!tree || tree.branch === tree.mainBranch) throw new ControlError('A task branch is required.', 409);
  const repository = await slugOf(api, project), slug = `${repository.organization}/${repository.project}/${repository.name}`;
  const origin = api.fromRemote(await gitAsync(tree.path, ['remote', 'get-url', 'origin']));
  if (origin?.toLowerCase() !== slug.toLowerCase()) throw new ControlError('Origin must point to the project Azure DevOps repository.', 409);
  commitTaskBranch(task, tree.path, tree.branch);
  const headSha = await gitAsync(tree.path, ['rev-parse', 'HEAD']);
  await remoteGit(tree.path, 'origin', ['push', 'origin', `refs/heads/${tree.branch}:refs/heads/${tree.branch}`], api.gitAuth, 120_000);
  const info = await repositoryInfo(api, repository), base = repositoryPath(repository);
  const source = `refs/heads/${tree.branch}`, target = `refs/heads/${tree.mainBranch}`;
  const listed = await api.api<{ value?: any[] }>(repository.organization, `${base}/pullrequests?searchCriteria.sourceRefName=${encodeURIComponent(source)}&searchCriteria.targetRefName=${encodeURIComponent(target)}&searchCriteria.status=all&$top=100`);
  // Only a pull request from this repository is the task's; one from a fork is never adopted, however it is named or marked.
  const existing = (listed?.value ?? []).filter((pull) => ownPull(pull, info));
  let pull = existing.find((entry) => String(entry.description ?? '').includes(pullRequestMarker(task.id)) && (entry.status === 'active' || (entry.status === 'completed' && entry.lastMergeSourceCommit?.commitId === headSha)));
  // The agent may already have opened the pull request itself; Azure Repos allows one active per branch pair, so adopt it and mark it.
  const unmarked = pull ? undefined : existing.find((entry) => entry.status === 'active' && entry.sourceRefName === source);
  if (unmarked) pull = await api.api<any>(repository.organization, `${base}/pullrequests/${Number(unmarked.pullRequestId)}`, 'PATCH', { description: markedDescription(String(unmarked.description ?? ''), task.id) });
  if (!pull) {
    const diff = await api.api<any>(repository.organization, `${base}/diffs/commits?baseVersion=${encodeURIComponent(tree.mainBranch)}&baseVersionType=branch&targetVersion=${encodeURIComponent(tree.branch)}&targetVersionType=branch&$top=1`);
    if (diff?.aheadCount === 0) throw new NoPullRequestChanges(`Azure DevOps: no commits between ${tree.mainBranch} and ${tree.branch}.`, 422);
    pull = await api.api<any>(repository.organization, `${base}/pullrequests`, 'POST', {
      sourceRefName: source, targetRefName: target, title: taskTitle(task).slice(0, MAX_TITLE), description: markedDescription(task.description, task.id),
      // The linked work item shows the pull request, and completing it can resolve the work item (as "Closes #n" does on GitHub).
      ...(task.workItem?.number ? { workItemRefs: [{ id: String(task.workItem.number) }] } : {}),
    });
  }
  if (!Number.isSafeInteger(pull?.pullRequestId)) throw new ControlError('Azure DevOps did not return the pull request.', 502);
  return { number: pull.pullRequestId, url: pullUrl(api, repository, pull.pullRequestId), headSha };
}

/** The files of the task pull request's last iteration. Azure DevOps keeps them after branches are gone but serves no patches. */
export async function pullRequestChanges(api: AzureDevOpsApi, project: Project, task: Task): Promise<GitChanges> {
  const repository = await slugOf(api, project), number = Number(task.pullRequest?.number);
  if (!Number.isSafeInteger(number) || number < 1) throw new ControlError('The task has no pull request.', 404);
  const base = `${repositoryPath(repository)}/pullRequests/${number}`;
  const iterations = await api.api<{ value?: any[] }>(repository.organization, `${base}/iterations`);
  const last = Math.max(0, ...(iterations?.value ?? []).map((iteration) => Number(iteration?.id)).filter(Number.isSafeInteger));
  const files: GitChange[] = [], patches: Record<string, string> = Object.create(null);
  let truncated = false;
  if (last) for (let page = 0, skip = 0; ; page++) {
    const value = await api.api<{ changeEntries?: any[]; nextSkip?: number }>(repository.organization, `${base}/iterations/${last}/changes?$top=100&$skip=${skip}`);
    for (const entry of value?.changeEntries ?? []) {
      const path = String(entry?.item?.path ?? '').replace(/^\//, ''), type = String(entry?.changeType ?? '');
      if (!path || entry?.item?.isFolder) continue;
      const oldPath = typeof entry.originalPath === 'string' ? entry.originalPath.replace(/^\//, '') : undefined;
      files.push({ path, ...(oldPath && /rename/i.test(type) ? { oldPath } : {}), status: /delete/i.test(type) ? 'deleted' : /add/i.test(type) ? 'added' : /rename/i.test(type) ? 'renamed' : 'modified', additions: 0, deletions: 0 });
      patches[path] = 'Azure DevOps does not provide patches through its API. Open the pull request to inspect this file.';
    }
    if (!value?.nextSkip) break;
    if (page + 1 >= MAX_CHANGE_PAGES) { truncated = true; break; }
    skip = value.nextSkip;
  }
  return { root: null, branch: null, base: null, files, patches, additions: 0, deletions: 0, truncated };
}

/** The merge strategies the target branch's "Limit merge types" policy allows; all of them without one. */
async function allowedStrategies(api: AzureDevOpsApi, repository: AzureRepository, info: RepositoryInfo, target: string): Promise<Set<string>> {
  const value = await api.api<{ value?: any[] }>(repository.organization, `${segment(repository.project)}/_apis/policy/configurations?repositoryId=${info.id}&refName=${encodeURIComponent(target)}&policyType=${MERGE_TYPES_POLICY}`);
  const policies = (value?.value ?? []).filter((policy) => policy?.isEnabled !== false && policy?.type?.id === MERGE_TYPES_POLICY);
  if (!policies.length) return new Set(['squash', 'noFastForward', 'rebase', 'rebaseMerge']);
  const allowed = new Set<string>();
  for (const policy of policies) {
    const settings = policy.settings ?? {};
    // The old setting allowed every type but squash when it was off.
    if (settings.allowSquash ?? settings.useSquashMerge) allowed.add('squash');
    if (settings.allowNoFastForward ?? !settings.useSquashMerge) allowed.add('noFastForward');
    if (settings.allowRebase) allowed.add('rebase');
    if (settings.allowRebaseMerge) allowed.add('rebaseMerge');
  }
  return allowed;
}

/**
 * Completes (or sets auto-complete for) the one pull request verifiably linked to the task. Like GitHub auto-merge, a
 * pull request whose required reviewers, builds or other blocking policies have not approved yet gets auto-complete,
 * so Azure DevOps completes it once they do.
 */
export async function mergePullRequest(api: AzureDevOpsApi, project: Project, task: Task, selfId: (organization: string) => Promise<string>): Promise<PullRequestMerge> {
  if (!(task.autoMerge ?? project.autoMerge)) throw new ControlError('Automatic merge is not enabled for this task.', 409);
  const repository = await slugOf(api, project), info = await repositoryInfo(api, repository), base = repositoryPath(repository);
  const permission = await api.api<any>(repository.organization, '_apis/security/permissionevaluationbatch', 'POST', { alwaysAllowAdministrators: true, evaluations: [{ securityNamespaceId: GIT_NAMESPACE, token: `repoV2/${info.project.id}/${info.id}`, permissions: GENERIC_CONTRIBUTE }] });
  if (permission?.evaluations?.[0]?.value !== true) throw new ControlError('The Azure DevOps credentials do not have verified contribute permission for this repository.', 403);
  let number = task.pullRequest?.number;
  if (!number && task.workItem?.number) {
    const item = await api.api<any>(repository.organization, `_apis/wit/workitems/${Number(task.workItem.number)}?$expand=relations`);
    // Pull requests link to work items as vstfs:///Git/PullRequestId/<project id>%2F<repository id>%2F<pull request id>.
    const candidates = (item?.relations ?? []).flatMap((relation: any) => {
      const match = relation?.rel === 'ArtifactLink' && typeof relation.url === 'string' ? /^vstfs:\/\/\/Git\/PullRequestId\/([^%]+)%2F([^%]+)%2F(\d+)$/i.exec(relation.url) : null;
      return match && sameName(match[1], info.project.id) && sameName(match[2], info.id) ? [Number(match[3])] : [];
    });
    if (candidates.length !== 1) throw new ControlError('Exactly one task-linked pull request is required for automatic merge.', 409);
    number = candidates[0];
  }
  if (!number || !Number.isSafeInteger(number) || number < 1) throw new ControlError('No verified task pull request is available. Local workspace changes cannot be auto-merged.', 409);
  const pull = await api.api<any>(repository.organization, `${base}/pullrequests/${number}`);
  if (!ownPull(pull, info)) throw new ControlError('Automatic merge requires a pull request from the same repository.', 409);
  const mainBranch = task.worktree?.mainBranch ?? project.mainBranch ?? branchName(info.defaultBranch);
  if (pull.targetRefName !== `refs/heads/${mainBranch}`) throw new ControlError('Automatic merge only targets the configured main branch.', 409);
  const headSha = String(pull.lastMergeSourceCommit?.commitId ?? '');
  if (!headSha) throw new ControlError('Azure DevOps did not report the pull request head.', 502);
  if (task.pullRequest?.headSha && task.pullRequest.headSha !== headSha) throw new ControlError('Pull request HEAD changed. Review the new commit before merging.', 409);
  let related = String(pull.description ?? '').includes(pullRequestMarker(task.id));
  if (!related && task.workItem?.number) {
    const items = await api.api<{ value?: any[] }>(repository.organization, `${base}/pullRequests/${number}/workitems`);
    related = (items?.value ?? []).some((item) => Number(item?.id) === task.workItem!.number);
  }
  if (!related) throw new ControlError('Pull request is not linked to this task or its Azure DevOps work item.', 409);
  const headRef = branchName(pull.sourceRefName);
  const result = { number, url: pullUrl(api, repository, number), headSha, ...(headRef ? { headRef } : {}) };
  if (pull.status === 'completed') return { ...result, merged: true, alreadyMerged: true, ...(pull.lastMergeCommit?.commitId ? { mergeSha: String(pull.lastMergeCommit.commitId) } : {}), message: 'Azure DevOps confirms that this task pull request was completed.' };
  if (pull.status !== 'active' || pull.isDraft) throw new ControlError('Automatic merge requires an active pull request that is not a draft.', 409);
  if (pull.mergeStatus === 'conflicts') throw new PullRequestConflict('Pull request has merge conflicts.', 409);
  const allowed = await allowedStrategies(api, repository, info, pull.targetRefName);
  const mergeStrategy = (task.worktree ? ['noFastForward'] : ['squash', 'noFastForward']).find((strategy) => allowed.has(strategy));
  if (!mergeStrategy) throw new ControlError('The branch policy does not allow a supported merge type (squash or merge commit).', 409);
  const completionOptions = { mergeStrategy, deleteSourceBranch: false, transitionWorkItems: true, mergeCommitMessage: `Merged PR ${number}: ${String(pull.title ?? '').slice(0, 200)}` };
  const evaluations = await api.api<{ value?: any[] }>(repository.organization, `${segment(repository.project)}/_apis/policy/evaluations?artifactId=${encodeURIComponent(`vstfs:///CodeReview/CodeReviewId/${info.project.id}/${number}`)}`, 'GET', undefined, { version: '7.1-preview.1' });
  const blocking = (evaluations?.value ?? []).filter((evaluation) => evaluation?.configuration?.isBlocking !== false && evaluation?.configuration?.isEnabled !== false);
  if (pull.mergeStatus === 'succeeded' && blocking.every((evaluation) => ['approved', 'notApplicable'].includes(evaluation?.status))) {
    const completed = await api.api<any>(repository.organization, `${base}/pullrequests/${number}`, 'PATCH', { status: 'completed', lastMergeSourceCommit: { commitId: headSha }, completionOptions });
    const merged = completed?.status === 'completed';
    return { ...result, merged, ...(completed?.lastMergeCommit?.commitId ? { mergeSha: String(completed.lastMergeCommit.commitId) } : {}), message: merged ? 'Azure DevOps completed the pull request.' : 'Azure DevOps is completing the pull request.' };
  }
  await api.api<any>(repository.organization, `${base}/pullrequests/${number}`, 'PATCH', { autoCompleteSetBy: { id: await selfId(repository.organization) }, completionOptions });
  return { ...result, merged: false, message: 'Azure DevOps auto-complete set; required reviewers and policies still control the completion.' };
}

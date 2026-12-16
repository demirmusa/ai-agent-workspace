import { spawn } from 'node:child_process';
import { ghAuthToken } from '../../shared/github/gh-token.js';
import { NoPullRequestChanges, type CodeHostComment, type CodeHostProvider, type CodeHostSignIn, type WorkItemDownload } from '../../control-server/code-hosts.js';
import { ControlError, type ControlState, type DefaultProvider, type Project, type ProjectConnection, type ProjectLabel, type Task, type WorkItemLink } from '../../control-server/types.js';
import { newId } from '../../control-server/service/common.js';
import type { ImageStore } from '../../control-server/attachments.js';
import { GITHUB_HOST, GITHUB_TOKEN_ENV, REQUIRED_SCOPES, githubRepositoryFromRemote, type GitHubConnection } from './api.js';
import { ATTACHMENT_BRANCH } from './images.js';
import { COMMENT_MARKER, remoteLabels, taskMarker, trustedAuthor } from './issues.js';
import { ControlGitHub } from './client.js';
import { changeScope } from './changes.js';
import { GITHUB_OAUTH_ENV, githubSignIn, githubSignInSettings } from './sign-in.js';
import { GITHUB_APP_ENV, githubAppSettings, type GitHubAppSettings } from './app.js';
import { GITHUB_WEBHOOK_ENV, githubBoardLookup, githubWebhooks, githubWebhookSecret } from './webhooks.js';
import type { BuiltInPlugin } from '../index.js';

/**
 * The built-in GitHub plugin (manifest: assets/plugins/aiws-github): GitHub as a code host. Repositories and their
 * github.com remotes, GitHub Projects boards, issues with their labels and milestones, issue comments, pull requests
 * and images, all behind the provider-neutral interface of control-server/code-hosts.ts.
 */
export const GITHUB_PLUGIN_ID = 'aiws.github';

/** Images GitHub serves for issues, and the ones AIWS publishes to the attachment branch. */
export function allowedGitHubImage(url: URL): boolean {
  return url.protocol === 'https:' && !url.username && !url.password && !url.port && (
    ['user-images.githubusercontent.com', 'private-user-images.githubusercontent.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'].includes(url.hostname)
    || (url.hostname === 'raw.githubusercontent.com' && new RegExp(`^/[^/]+/[^/]+/${ATTACHMENT_BRANCH}/\\.aiws/attachments/[a-f0-9]{64}\\.(?:png|jpg|gif|webp)$`).test(url.pathname))
    || (url.hostname === 'github.com' && new RegExp(`^/(?:user-attachments/assets/|[^/]+/[^/]+/assets/|[^/]+/[^/]+/(?:blob|raw)/${ATTACHMENT_BRANCH}/\\.aiws/attachments/[a-f0-9]{64}\\.(?:png|jpg|gif|webp)$)`).test(url.pathname)));
}

/** Checks a GitHub connection a client sent: the repository and the Projects board its tasks sync with. */
function validateConnection(input: Record<string, unknown>): GitHubConnection {
  if (typeof input.repository !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input.repository)) throw new ControlError('GitHub repository must be owner/repo.');
  if (typeof input.owner !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(input.owner) || !Number.isInteger(input.number) || Number(input.number) < 1) throw new ControlError('GitHub owner and positive project number are required.');
  if (input.ownerType !== undefined && !['user', 'organization'].includes(String(input.ownerType))) throw new ControlError('Invalid GitHub ownerType.');
  return { ...input, host: GITHUB_HOST } as GitHubConnection;
}

/** Opens the GitHub CLI device login on this computer, requesting repository and Projects access. */
async function authorize(github: ControlGitHub): Promise<{ launched: boolean; command: string; message: string }> {
  const status = await github.authStatus();
  if (status.source === 'app') return { launched: false, command: '', message: status.app ? `GitHub access comes from the GitHub App ${status.app.name}. Install it on more accounts at ${status.app.installUrl}.` : status.message ?? 'GitHub access comes from a GitHub App.' };
  if (status.source === 'environment' || status.source === 'service') return { launched: false, command: '', message: 'GitHub access comes from a configured token. Grant it repo and project access, or remove it to use gh auth.' };
  const scopes = REQUIRED_SCOPES.join(',');
  const command = status.authenticated ? `gh auth refresh -h github.com -s ${scopes}` : `gh auth login -h github.com -w -s ${scopes}`;
  const spawnDetached = (executable: string, args: string[]) => new Promise<boolean>((done) => {
    try { const child = spawn(executable, args, { detached: true, stdio: 'ignore', windowsHide: false }); child.once('error', () => done(false)); child.once('spawn', () => { child.unref(); done(true); }); } catch { done(false); }
  });
  let launched = false;
  if (process.platform === 'win32') launched = await spawnDetached('powershell.exe', ['-NoProfile', '-Command', `Start-Process cmd.exe -ArgumentList '/k', '${command} && echo. && echo GitHub access updated. You can close this window.'`]);
  else if (process.platform === 'darwin') launched = await spawnDetached('osascript', ['-e', `tell application "Terminal" to do script "${command}"`, '-e', 'tell application "Terminal" to activate']);
  github.resetCredential();
  return { launched, command, message: launched ? 'Complete the GitHub sign-in in the opened window, then check the status again.' : `Run this command in a terminal on the control-center computer: ${command}` };
}

/** Repository issues (open and closed) opened by owners, members and collaborators that no task holds yet, as new tasks. */
async function downloadIssues(github: ControlGitHub, project: Project, tasks: Task[], options: { defaultProvider: DefaultProvider; images?: ImageStore }): Promise<WorkItemDownload> {
  const repository = await github.issueRepository(project), issues = await github.issues(repository);
  const known = new Set(tasks.flatMap((task) => task.workItem?.number ? [task.workItem.number] : []));
  const markers = tasks.map((task) => taskMarker(task.id));
  const labels: ProjectLabel[] = [], imported: Task[] = []; let untrusted = 0;
  for (const issue of issues) {
    if (!Number.isSafeInteger(issue.number) || known.has(issue.number) || markers.some((marker) => String(issue.body ?? '').includes(marker))) continue;
    // A public repository takes issues from anyone; only owners, members and collaborators may put work in front of an agent.
    if (!trustedAuthor(issue.author_association)) { untrusted++; continue; }
    const timestamp = new Date().toISOString(), title = String(issue.title ?? ''), description = await github.issueDescription(repository, String(issue.body ?? ''), options.images);
    const status = issue.state === 'closed' ? (issue.state_reason === 'not_planned' ? 'cancelled' : 'done') : 'backlog';
    const issueLabels = remoteLabels(issue.labels), tags = issueLabels.map((label) => label.name); labels.push(...issueLabels);
    const milestoneNumber = Number.isSafeInteger(issue.milestone?.number) ? issue.milestone.number as number : null;
    const milestoneId = milestoneNumber === null ? undefined : project.milestones?.find((milestone) => milestone.remote?.number === milestoneNumber)?.id;
    imported.push({ id: newId('task'), projectId: project.id, title, description, status, provider: options.defaultProvider, priority: 0, tags, ...(milestoneId ? { milestoneId } : {}), dependsOn: [], autoStart: false, currentRunId: null, createdAt: timestamp, updatedAt: timestamp,
      workItem: { number: issue.number, url: String(issue.html_url ?? ''), ...(issue.node_id ? { remoteId: String(issue.node_id) } : {}), updatedAt: timestamp, lastSyncedAt: timestamp, baseline: { title, description, status, labels: tags, milestone: milestoneNumber } } });
    known.add(issue.number);
  }
  return { repository, tasks: imported, labels, untrusted };
}

/** GitHub as a code host; every call goes through one ControlGitHub client. */
/** `imageToken` authenticates image downloads from github.com; without it the gh login is read once, when first needed. */
/** `signIn` is GitHub sign-in for multi-user services, present only while its OAuth app is configured. */
/** `webhookSecret` turns on webhook intake: the configured secret, or the error reading it gave (deliveries are then refused). */
export function githubCodeHost(github: ControlGitHub, imageToken?: string, signIn?: CodeHostSignIn, webhookSecret?: string | Error): CodeHostProvider {
  let checkedImageToken = false;
  const heldSecrets = typeof webhookSecret === 'string' ? [webhookSecret] : [];
  return {
    id: GITHUB_HOST, name: 'GitHub',
    identity: { status: () => github.authStatus(), authorize: () => authorize(github), credentialEnv: [...GITHUB_TOKEN_ENV, GITHUB_OAUTH_ENV.clientSecret, GITHUB_APP_ENV.privateKey, GITHUB_WEBHOOK_ENV.secret], secrets: () => [...github.secrets(), ...heldSecrets],
      // Only the GitHub App's installation tokens or a service token are given to Git; a desktop keeps gh's or its own credential helper.
      ...(github.hasGitCredentials() ? { gitCredentials: (repository: string) => github.gitCredentials(repository) } : {}) },
    repositories: {
      fromRemote: (url) => githubRepositoryFromRemote(url),
      detect: async (path) => ({ ...await github.detect(path) }),
      cloneUrl: (repository) => `https://github.com/${repository}.git`,
      list: () => github.repositories(),
      file: (repository, path) => github.repositoryFile(repository, path),
    },
    connections: {
      validate: validateConnection,
      async connect(project, input, repositoryCreated) {
        const { createRepository, repositoryName, repositoryOwner, repositoryPrivate, ...options } = input;
        if (createRepository !== undefined && typeof createRepository !== 'boolean') throw new ControlError('createRepository must be boolean.');
        if (createRepository) {
          const created = await github.createRepository(project.repositoryPath, { ...(repositoryName === undefined ? {} : { name: repositoryName as string }), ...(repositoryOwner === undefined ? {} : { owner: repositoryOwner as string }), ...(repositoryPrivate === undefined ? {} : { private: repositoryPrivate as boolean }), description: project.description });
          repositoryCreated?.(created);
          if (options.projectNumber === undefined) { options.createProject = true; options.projectTitle ??= project.name; }
          if (repositoryOwner !== undefined) { options.projectOwner ??= repositoryOwner; options.projectOwnerType ??= 'organization'; }
        }
        return await github.connect(project.repositoryPath, options);
      },
    },
    workItems: {
      noun: 'issue',
      sync: (project, tasks, options) => github.sync(project, tasks, options.defaultProvider, { ...(options.intakeSince ? { intakeSince: options.intakeSince } : {}), ...(options.connectedAt ? { connectedAt: options.connectedAt } : {}), ...(options.ignored ? { ignored: options.ignored } : {}), ...(options.images ? { images: options.images } : {}) }),
      download: (project, tasks, options) => downloadIssues(github, project, tasks, options),
      lookup: (project, number) => github.lookupIssue(project, number),
      delete: (project, link: WorkItemLink) => github.deleteIssue(project, link),
    },
    labels: { list: (project) => github.labels(project), export: (project, labels) => github.exportLabels(project, labels) },
    users: { lookup: (login) => github.user(login) },
    comments: {
      list: async (project, since) => (await github.comments(project, since)).map((comment): CodeHostComment => ({ id: comment.id, workItem: comment.issueNumber, body: comment.body, author: comment.author, ...(comment.authorId ? { authorId: comment.authorId } : {}), association: comment.association, trusted: trustedAuthor(comment.association), createdAt: comment.createdAt, url: comment.url, own: comment.body.includes(COMMENT_MARKER) })),
      post: (project, workItem, body, images) => github.comment(project, workItem, body, images),
      react: (project, commentId, reaction) => github.react(project, commentId, reaction === 'seen' ? 'eyes' : 'confused'),
    },
    pullRequests: {
      create: (project, task) => github.createTaskPullRequest(project, task).catch((error: unknown) => {
        if (error instanceof ControlError && /^GitHub: No commits between /i.test(error.message)) throw new NoPullRequestChanges(error.message, error.statusCode);
        throw error;
      }),
      changes: (project, task) => github.pullRequestChanges(project, task),
      merge: (project, task) => github.mergePullRequest(project, task),
      deleteBranch: (project, branch) => github.deleteBranch(project, branch),
    },
    changes: { scope: changeScope, poll: (query) => github.pollChanges(query) },
    claims: {
      read: (project) => github.repositoryClaim(project.connection!.repository),
      claim: (project, controller) => github.claimRepository(project.connection!.repository, controller),
      takeOver: (project, controller) => github.takeOverRepository(project.connection!.repository, controller),
      release: (project, controller) => github.releaseRepository(project.connection!.repository, controller),
    },
    ...(webhookSecret === undefined ? {} : { webhooks: githubWebhooks(webhookSecret, { board: githubBoardLookup(github), installationsChanged: (installation) => github.installationsChanged(installation) }) }),
    images: {
      allows: allowedGitHubImage,
      async headers(url) {
        if (url.hostname !== 'github.com') return {};
        // Public images remain downloadable without GitHub authentication.
        if (!imageToken && !checkedImageToken) { checkedImageToken = true; imageToken = await ghAuthToken(3000); }
        return imageToken ? { authorization: `Bearer ${imageToken}` } : {};
      },
    },
    ...(signIn ? { signIn } : {}),
  };
}

type Legacy = Record<string, any>;
/** A task's `github` link as an older AIWS stored it. */
function workItemOf(legacy: Legacy): WorkItemLink {
  const url = legacy.issueUrl ?? legacy.url;
  return { number: legacy.issueNumber, ...(url ? { url } : {}), ...(legacy.issueId ? { remoteId: legacy.issueId } : {}), ...(legacy.itemId ? { boardItemId: legacy.itemId } : {}),
    ...(legacy.updatedAt ? { updatedAt: legacy.updatedAt } : {}), ...(legacy.lastSyncedAt ? { lastSyncedAt: legacy.lastSyncedAt } : {}), ...(legacy.baseline ? { baseline: legacy.baseline } : {}) };
}
/** Moves the GitHub fields older AIWS versions stored (`github`, `githubWatch`, `githubTrigger`...) into the provider-neutral ones. */
export function migrateGitHubFields(state: ControlState): boolean {
  let changed = false;
  const legacyState = state as unknown as Legacy;
  for (const project of [...state.projects, ...(state.generalWorkspace ? [state.generalWorkspace] : [])] as unknown as Legacy[]) {
    if ('github' in project) {
      if (project.connection === undefined) project.connection = project.github ? { host: GITHUB_HOST, ...project.github } as ProjectConnection : null;
      delete project.github; changed = true;
    }
    for (const milestone of (project.milestones ?? []) as Legacy[]) if ('github' in milestone) { if (milestone.github && !milestone.remote) milestone.remote = milestone.github; delete milestone.github; changed = true; }
  }
  for (const task of state.tasks as unknown as Legacy[]) {
    if ('github' in task) { if (task.github?.issueNumber && !task.workItem) task.workItem = workItemOf(task.github); delete task.github; changed = true; }
    if ('githubInstructions' in task) { if (task.githubInstructions?.length && !task.remoteInstructions) task.remoteInstructions = task.githubInstructions; delete task.githubInstructions; changed = true; }
  }
  for (const [legacy, current] of [['githubWatch', 'codeHostWatch'], ['ignoredGitHubIssues', 'ignoredWorkItems']] as const) {
    if (legacy in legacyState) { if (legacyState[legacy] && !legacyState[current]) legacyState[current] = legacyState[legacy]; delete legacyState[legacy]; changed = true; }
  }
  const settings = state.settings as unknown as Legacy;
  if ('githubTrigger' in settings) { if (typeof settings.githubTrigger === 'string') settings.agentTrigger = settings.githubTrigger; delete settings.githubTrigger; changed = true; }
  return changed;
}

export const githubPlugin: BuiltInPlugin = {
  id: GITHUB_PLUGIN_ID,
  migrate: migrateGitHubFields,
  // AIWS_GITHUB_TOKEN is the token configured for the service; GH_TOKEN and GITHUB_TOKEN count as the environment's.
  // A GitHub App (AIWS_GITHUB_APP_*) acts for the accounts it is installed on; a wrong app configuration is reported, never ignored.
  // A webhook secret (AIWS_GITHUB_WEBHOOK_SECRET*) turns on webhook intake; a wrong one refuses every delivery and settings show why.
  codeHost: () => {
    const token = process.env.AIWS_GITHUB_TOKEN, signIn = githubSignInSettings();
    let app: GitHubAppSettings | Error | undefined, webhookSecret: string | Error | undefined;
    try { app = githubAppSettings(); } catch (error) { app = error as Error; }
    try { webhookSecret = githubWebhookSecret(); } catch (error) { webhookSecret = error as Error; }
    return githubCodeHost(new ControlGitHub(token, fetch, app), token, signIn && githubSignIn(signIn), webhookSecret);
  },
};
export { ControlGitHub } from './client.js';

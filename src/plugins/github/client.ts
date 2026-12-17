import { GitHubApi, type GitHubConnection } from './api.js';
import { GitHubImages } from './images.js';
import { deleteIssue, exportLabels, issueComments, lookupIssue, postComment, reactToComment, repositoryIssues, repositoryLabels, withoutTaskMarker, type IssueComment } from './issues.js';
import { connectRepository, createRepository, detectRepository, listRepositories, repositoryFile, validateConnectOptions, type ConnectOptions, type CreateRepositoryOptions, type GitHubDiscovery } from './projects.js';
import { createTaskPullRequest, deleteRemoteBranch, mergePullRequest, pullRequestChanges } from './pulls.js';
import type { CodeHostChangePoll, CodeHostChangeQuery, CodeHostUser, PullRequestMerge } from '../../control-server/code-hosts.js';
import { pollChanges } from './changes.js';
import { claimRepository, releaseRepository, repositoryClaim, takeOverRepository } from './claims.js';
import { syncProject, type SyncOptions, type SyncResult } from './sync.js';
import { lookupUser } from './users.js';
import type { ImageStore } from '../../control-server/attachments.js';
import type { GitChanges } from '../../control-server/repository-git.js';
import type { ControlProject, ControlTask, DefaultProvider, ProjectLabel } from '../../control-server/types.js';

export { REQUIRED_SCOPES, MissingGitHubRemote, githubRepositoryFromRemote, type GitHubAuthStatus, type GitHubConnection } from './api.js';
export { ATTACHMENT_BRANCH, githubImageUrl } from './images.js';
export { COMMENT_MARKER, trustedAuthor, type IssueComment } from './issues.js';
export type { DiscoveredGitHubProject, GitHubDiscovery } from './projects.js';
export type { SyncOptions, SyncResult } from './sync.js';

/**
 * The GitHub plugin's one client. Each job lives in its own module (issues, images, projects, pull requests,
 * sync); calls between them go through these methods so one place can observe or replace them.
 */
export class ControlGitHub extends GitHubApi {
  private readonly images = new GitHubImages(this);

  lookupIssue(project: ControlProject, number: number): ReturnType<typeof lookupIssue> { return lookupIssue(this, project, number); }
  deleteIssue(project: ControlProject, issue: { number: number; remoteId?: string }): Promise<void> { return deleteIssue(this, project, issue); }
  /** Commits one content-addressed image to the attachment branch unless it is already there. */
  publishImage(repository: string, id: string, data: Buffer): Promise<string> { return this.images.publish(repository, id, data); }
  /** The project's repository: the connected one, else the github.com remote of its folder. */
  async issueRepository(project: ControlProject): Promise<string> { return project.connection?.repository ?? await this.repositorySlug(project.repositoryPath); }
  issues(repository: string): Promise<any[]> { return repositoryIssues(this, repository); }
  /** An issue body as a task description: without AIWS task markers and with its images stored locally. */
  issueDescription(repository: string, body: string, images?: ImageStore): Promise<string> { return this.images.toLocal(repository, withoutTaskMarker(body), images); }
  labels(project: ControlProject): Promise<ProjectLabel[]> { return repositoryLabels(this, project); }
  async exportLabels(project: ControlProject, labels: ProjectLabel[]): Promise<{ created: string[]; updated: string[] }> { return exportLabels(this, project, labels, await this.labels(project)); }
  createRepository(repositoryPath: string, options: CreateRepositoryOptions = {}): ReturnType<typeof createRepository> { return createRepository(this, repositoryPath, options); }
  /** Repositories AIWS can clone: the GitHub App's installations', else the token's. */
  repositories(): ReturnType<typeof listRepositories> { return listRepositories(this); }
  /** A file on a repository's default branch, or null. */
  repositoryFile(repository: string, path: string): Promise<string | null> { return repositoryFile(this, repository, path); }
  /** Posts a comment; local AIWS images in the body are published to GitHub first so the issue can show them. */
  async comment(project: ControlProject, issueNumber: number, body: string, images?: ImageStore): Promise<{ id: number; url: string }> {
    return postComment(this, project, issueNumber, project.connection ? await this.images.toRemote(project.connection.repository, body, images) : body);
  }
  react(project: ControlProject, commentId: number, content: 'eyes' | 'confused'): Promise<void> { return reactToComment(this, project, commentId, content); }
  comments(project: ControlProject, since: string): Promise<IssueComment[]> { return issueComments(this, project, since); }
  /** A GitHub account by login or numeric id, for linking it to an AIWS user; null when there is none. */
  user(login: string): Promise<CodeHostUser | null> { return lookupUser(this, login); }
  detect(repositoryPath: string): Promise<GitHubDiscovery> { return detectRepository(this, repositoryPath); }
  async connect(repositoryPath: string, options: ConnectOptions = {}): Promise<GitHubConnection> {
    validateConnectOptions(options);
    return connectRepository(this, await this.detect(repositoryPath), options);
  }
  deleteBranch(project: ControlProject, branch: string): Promise<boolean> { return deleteRemoteBranch(this, project, branch); }
  createTaskPullRequest(project: ControlProject, task: ControlTask): Promise<NonNullable<ControlTask['pullRequest']>> { return createTaskPullRequest(this, project, task); }
  pullRequestChanges(project: ControlProject, task: ControlTask): Promise<GitChanges> { return pullRequestChanges(this, project, task); }
  mergePullRequest(project: ControlProject, task: ControlTask): Promise<PullRequestMerge> { return mergePullRequest(this, project, task); }
  sync(project: ControlProject, tasks: ControlTask[], defaultProvider: DefaultProvider = 'codex', options: SyncOptions = {}): Promise<SyncResult> {
    return syncProject(this, this.images, project, tasks, defaultProvider, options);
  }
  /** What changed since the cursor in the repositories and boards of one account's connected projects. */
  pollChanges(query: CodeHostChangeQuery): Promise<CodeHostChangePoll> { return pollChanges(this, query); }
  /** The controller that claims the repository (its AIWS_CONTROLLER variable), or null. */
  repositoryClaim(repository: string): Promise<string | null> { return repositoryClaim(this, repository); }
  claimRepository(repository: string, controller: string): Promise<string> { return claimRepository(this, repository, controller); }
  takeOverRepository(repository: string, controller: string): Promise<void> { return takeOverRepository(this, repository, controller); }
  releaseRepository(repository: string, controller: string): Promise<void> { return releaseRepository(this, repository, controller); }
}

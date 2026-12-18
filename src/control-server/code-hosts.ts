import { escapeRegExp } from '../shared/core/redact.js';
import type { ImageStore } from './attachments.js';
import { gitAsync, gitAuthFor, gitAuthUrl, type GitAuth, type GitCredentials } from './git.js';
import type { GitChanges } from './repository-git.js';
import { ControlError, type DefaultProvider, type Project, type ProjectConnection, type ProjectLabel, type ProjectMilestone, type Task, type WorkItemLink } from './types.js';

/**
 * The code host extension point: where a project's repository lives and where its work is tracked (GitHub today,
 * Azure DevOps and others later). A plugin implements a CodeHostProvider and registers it, an installed plugin with
 * `context.codeHosts.register(provider)` in its server code, a built-in one through src/plugins. The core (sync, task
 * links, delivery, comments, triggers, settings, CLI and UI) talks only to this interface and to the provider-neutral
 * fields `Project.connection` and `Task.workItem`. Every capability is optional; the core asks a provider for the ones
 * it has. Docs: wiki/Plugins-and-Themes.md and src/assets/agent-skills/aiws-plugin-development.
 */

/** The capabilities a provider may implement; `CodeHostInfo.capabilities` lists the ones it has. */
export const CODE_HOST_CAPABILITIES = ['identity', 'repositories', 'connections', 'workItems', 'labels', 'comments', 'pullRequests', 'changes', 'webhooks', 'claims', 'users', 'images', 'signIn'] as const;
export type CodeHostCapability = typeof CODE_HOST_CAPABILITIES[number];

/** The folder has no remote of this host; it can still get one with `repositories.create`. */
export class MissingRemote extends ControlError {}
/** The host answered with a server error: nothing is wrong with the request, so the same request can succeed later. */
export class RemoteUnavailable extends ControlError {}
/** The task pull request cannot merge until its branch is reconciled with the base branch. */
export class PullRequestConflict extends ControlError {}
/** The task branch has no commits the base branch lacks, so there is nothing to open a pull request for. */
export class NoPullRequestChanges extends ControlError {}

const TRANSIENT_REMOTE_FAILURE = /internal server error|service unavailable|bad gateway|gateway time-?out|(?:returned error:|HTTP(?: error)?) 5\d\d|remote end hung up|early EOF|RPC failed|could not resolve host|failed to connect|connection (?:timed out|reset|refused)|operation timed out/i;
/** An outage or network failure of the remote (Git or the host's API), as opposed to a problem with the work being delivered. */
export function isTransientRemoteError(error: unknown): boolean {
  if (error instanceof RemoteUnavailable || error instanceof TypeError || (error as Error)?.name === 'TimeoutError') return true;
  return TRANSIENT_REMOTE_FAILURE.test((error as Error)?.message ?? '');
}
/** The request addressed to the agent in a comment or a new work item, or null when the trigger word is absent. Quoted lines are ignored. */
export function triggeredRequest(body: string, trigger: string): string | null {
  const own = body.split(/\r?\n/).filter((line) => !line.trimStart().startsWith('>')).join('\n');
  const pattern = () => new RegExp(`(^|\\s)${escapeRegExp(trigger)}(?=$|[\\s,.:;!?])`, 'gi');
  if (!pattern().test(own)) return null;
  return own.replace(pattern(), '$1').trim();
}

// ── identity: who AIWS is on the host, and how the user signs it in.
export interface CodeHostAuthStatus { authenticated: boolean; source: string | null; login?: string; scopes: string[] | null; missing: string[]; message?: string }
export interface CodeHostAuthorization { launched: boolean; command: string; message: string }
export interface CodeHostIdentity {
  status(): Promise<CodeHostAuthStatus>;
  /** Starts the host's sign-in on this computer, or says which command to run. */
  authorize?(): Promise<CodeHostAuthorization>;
  /** Environment variables that may hold the host's credentials; their values never reach the journal, a conversation or the host. */
  credentialEnv?: readonly string[];
  /** Secret values the host holds in memory only (such as short-lived access tokens); like credentialEnv, they never reach the journal, a conversation or the host. */
  secrets?(): string[];
  /**
   * Credentials Git uses over HTTPS (fetch, pull, push, clone) for a repository of the host, such as a token. Asked before
   * each network Git command to a remote of the host, and given to that one command through its askpass helper: never to
   * Git's config, the remote URL, the command line or a log. Define it only while the host has credentials for Git; an
   * answer of undefined, or a credential helper the user configured for the URL, leaves Git's own helpers in charge.
   */
  gitCredentials?(repository: string): Promise<GitCredentials | undefined>;
}

// ── repositories: recognising, discovering and creating the host's repositories.
/** A folder's repository on the host and what it can be connected to; host-specific fields (such as boards) ride along for the host's own UI. */
export interface RepositoryDiscovery { repository: string | null; defaultBranch?: string; canCreateRepository?: boolean; suggestedName?: string; warning?: string; [field: string]: unknown }
/**
 * A repository a code host lists: its name on the host (such as owner/name) and its HTTPS clone URL. `topics` are the
 * host's tags of the repository, `pushedAt` changes whenever its content does (opt-in discovery reads `.aiws.yml` again
 * only then), and `archived` repositories are never onboarded automatically.
 */
export interface CodeHostRepository { repository: string; url: string; private?: boolean; topics?: string[]; pushedAt?: string; archived?: boolean }
export interface CreatedRepository { repository: string; url: string; pushed: boolean; warning?: string }
/** The most of a repository file `repositories.file` returns. */
export const MAX_REPOSITORY_FILE = 64 * 1024;
export interface CodeHostRepositories {
  /** The repository a Git remote URL names on this host (such as owner/name), or null when the URL belongs elsewhere. */
  fromRemote(url: string): string | null;
  /** The repository of a folder's remote and what can be connected to it; throws MissingRemote when the folder has no remote of this host. */
  detect(path: string): Promise<RepositoryDiscovery>;
  /** The URL Git clones a repository of the host from. AIWS does not call it yet. */
  cloneUrl?(repository: string): string;
  /**
   * Repositories the host's identity can reach (`url` is what Git clones over HTTPS): the picker of "clone from URL",
   * bulk onboarding and opt-in discovery. A host acting through an app lists the repositories of its installations.
   */
  list?(): Promise<CodeHostRepository[]>;
  /**
   * The text of a file on the default branch of a listed repository, or null when there is none; opt-in discovery asks
   * for `.aiws.yml` before cloning. A larger file than MAX_REPOSITORY_FILE throws.
   */
  file?(repository: string, path: string): Promise<string | null>;
}

// ── connections: linking a project to a repository and to where its work items are tracked.
export interface CodeHostConnections {
  /** Checks a connection a client sent and returns it with `host` set to this provider. */
  validate(input: Record<string, unknown>): ProjectConnection;
  /** Connects the project's folder; `options` are the host's own (board, new repository). A repository it creates on the way is reported to `repositoryCreated` at once. */
  connect(project: Project, options: Record<string, unknown>, repositoryCreated?: (repository: CreatedRepository) => void): Promise<ProjectConnection>;
}

// ── workItems: intake and two-way sync of issues (or the host's work items), their status, labels and milestones.
export interface WorkItemSyncOptions {
  /** Work items opened since `intakeSince` (and not before `connectedAt`, when the project was connected) join the board. */
  intakeSince?: string; connectedAt?: string;
  /** Work item numbers whose tasks were deleted here; they are never imported again. */
  ignored?: number[];
  images?: ImageStore; defaultProvider: DefaultProvider;
}
export interface MilestoneSync { milestones: ProjectMilestone[]; deleted: number[]; errors: string[] }
/**
 * `untrusted`: work items left out because people without write access opened them; such work items never become tasks.
 * `opened`: the work items this sync imported as new tasks that were opened at or after `connectedAt`. The core decides
 * whether they start (the trigger word, the project's "start new work items automatically" option); items it does not list,
 * such as ones from before the connection, never start by themselves.
 * `openedBy`: who opened each of the `opened` work items, by number. The core maps the account to an AIWS user; a project
 * that lets only linked users start work never starts an item without one.
 */
export interface WorkItemSyncResult { tasks: Task[]; labels: ProjectLabel[]; milestones?: MilestoneSync; untrusted?: number[]; opened?: number[]; openedBy?: Record<number, CodeHostAccount> }
export interface WorkItemDownload { repository: string; tasks: Task[]; labels: ProjectLabel[]; untrusted: number }
export interface RemoteWorkItem { number: number; title: string; body: string; url: string; state: 'open' | 'closed'; nodeId?: string }
export interface CodeHostWorkItems {
  /** What the host calls a work item, such as "issue"; used in messages and prompts. */
  readonly noun: string;
  /** Two-way sync of the project's tasks (all of them, `tasks`) with the connection; returns them updated plus the ones imported. */
  sync(project: Project, tasks: Task[], options: WorkItemSyncOptions): Promise<WorkItemSyncResult>;
  /** Every work item of the project's repository that no task of `tasks` holds yet, as new tasks. Needs no connection and writes nothing to the host. */
  download(project: Project, tasks: Task[], options: { defaultProvider: DefaultProvider; images?: ImageStore }): Promise<WorkItemDownload>;
  /** Reads one work item without importing it (blocked-by references to work outside AIWS). */
  lookup(project: Project, number: number): Promise<RemoteWorkItem>;
  /** Deletes the work item on the host. */
  delete?(project: Project, link: WorkItemLink): Promise<void>;
}

// ── labels: the repository's label catalog.
export interface CodeHostLabels {
  list(project: Project): Promise<ProjectLabel[]>;
  /** Creates missing labels and updates changed ones; labels only on the host stay. */
  export(project: Project, labels: ProjectLabel[]): Promise<{ created: string[]; updated: string[] }>;
}

// ── comments: questions, answers and results on work items, and the requests (trigger word) people write there.
/**
 * `trusted`: the author may direct agents (write access). `own`: AIWS wrote it, so it is never a request. `authorId`: the
 * host's stable id of the author (CodeHostAccount.id), which the core maps to an AIWS user.
 */
export interface CodeHostComment { id: number; workItem: number; body: string; author: string; authorId?: string; trusted: boolean; association?: string; createdAt: string; url: string; own?: boolean }
export interface CodeHostComments {
  /** Comments on the repository's work items created at or after `since`, oldest first. */
  list(project: Project, since: string): Promise<CodeHostComment[]>;
  /** Posts a comment; local AIWS images in `body` are published to the host first when it can show them. */
  post(project: Project, workItem: number, body: string, images?: ImageStore): Promise<{ id: number; url: string }>;
  /** Marks a comment as picked up (`seen`) or refused (`failed`); `workItem` is the work item the comment is on (CodeHostComment.workItem). */
  react?(project: Project, commentId: number, reaction: 'seen' | 'failed', workItem: number): Promise<void>;
}

// ── pullRequests: delivering a task branch through the host.
/** `alreadyMerged`: the host reports a pull request merged before this call (by a person or the host's own auto-merge), so this call merged nothing. */
export interface PullRequestMerge { number: number; url: string; merged: boolean; message: string; headSha: string; headRef?: string; mergeSha?: string; alreadyMerged?: boolean }
export interface CodeHostPullRequests {
  /** Commits and pushes the task branch, then opens the task's pull request or adopts the one already open. Throws NoPullRequestChanges when the branch adds nothing. */
  create(project: Project, task: Task): Promise<NonNullable<Task['pullRequest']>>;
  /** The files and patches of the task pull request; the host keeps them after branches and worktrees are gone. */
  changes(project: Project, task: Task): Promise<GitChanges>;
  /** Merges (or queues the host's auto-merge for) the one pull request verifiably linked to the task. Throws PullRequestConflict on conflicts. */
  merge(project: Project, task: Task): Promise<PullRequestMerge>;
  /** Deletes a merged branch on the host, never the default one; false when it no longer exists. */
  deleteBranch(project: Project, branch: string): Promise<boolean>;
}

// ── changes: change detection, so automatic sync runs only for projects that changed on the host.
/**
 * Something changed on the host in `repository` (as the project's connection names it): a work item with its comments
 * and board card, a pull request or the repository itself. Polling (`changes.poll`) and webhooks (`webhooks.parse`)
 * both report changes like this; the core hands them to the one place that decides which projects synchronize.
 */
export interface CodeHostChange { kind: 'workItem' | 'comment' | 'pullRequest' | 'repository' | 'other'; repository?: string; workItem?: number }
/** A request budget as the host's rate limit headers last reported it; `resource` is the host's name for the budget, such as `core` or `graphql`. */
export interface CodeHostRateBudget { resource: string; limit: number; remaining: number; resetAt: string }
/** The host asked to wait before the next request (a rate limit); nothing is wrong with the request itself. `retryAt`: when it allows requests again (ms). */
export class CodeHostRateLimited extends RemoteUnavailable {
  constructor(message: string, readonly retryAt: number) { super(message, 429); }
}
/** Until when a host asked to wait, for an error it threw: a CodeHostRateLimited or any error with a numeric `retryAt` (installed plugins cannot import the class). */
export function retryAtOf(error: unknown): number | undefined {
  const value = (error as { retryAt?: unknown } | null)?.retryAt;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
/** One poll of a scope: the connected projects of this controller in it and where the previous poll of the scope left off (null the first time). */
export interface CodeHostChangeQuery { scope: string; projects: Project[]; cursor: string | null }
/** `cursor`: where the next poll continues; AIWS stores it, so a restarted service continues there. `budget`: the scope's request budgets after the poll. */
export interface CodeHostChangePoll { changes: CodeHostChange[]; cursor: string | null; budget?: CodeHostRateBudget[] }
export interface CodeHostChanges {
  /**
   * The scope (such as the organization or account) whose changes one `poll` reads for the project, or null when the
   * project cannot be watched that way. Projects of one scope share one poll; a host with `scope` needs `poll`.
   */
  scope?(project: Project): string | null;
  /** What changed in a scope since `query.cursor`. Throw CodeHostRateLimited (or an error with `retryAt`) when the host asks to wait. */
  poll?(query: CodeHostChangeQuery): Promise<CodeHostChangePoll>;
  /** Per project instead of per scope: a value that changes whenever the connection's work items, board or milestones change on the host; null when it cannot be read. */
  mark?(project: Project): Promise<string | null>;
}

// ── webhooks: the host calls AIWS when something changes, so automatic sync reacts at once instead of at the next poll.
/** A webhook request exactly as it arrived: its headers (lowercase names) and its raw body, before anything parsed it. */
export interface CodeHostWebhookRequest { headers: Record<string, string | string[] | undefined>; body: Buffer }
/** What a webhook request reports: the same changes polling finds. */
export type CodeHostWebhookEvent = CodeHostChange;
/** A verified delivery: `id` is the host's id of the delivery (the same when the host sends it again), `changes` what it reports (none for events AIWS does not use). */
export interface CodeHostWebhookDelivery { id: string; changes: CodeHostWebhookEvent[] }
/**
 * Webhook intake. The core receives the request at `POST /api/code-hosts/<id>/webhook` without a session, reads at most
 * WEBHOOK_BODY_BYTES, and acts only on requests `verify` accepted: it then drops deliveries it has seen (by `id`) and
 * hands the changes to change detection, which synchronizes the projects of the changed repositories. The host owns its
 * webhook secret (from its own environment or secret file, never from settings or logs); include this capability only
 * while one is configured.
 */
export interface CodeHostWebhooks {
  /** A configuration problem (such as a secret that is too short); while it is set every delivery is refused and settings show it. */
  readonly error?: string;
  /** Whether the raw body carries a valid signature made with the host's secret. Compare in constant time; never throw for a bad request. */
  verify(request: CodeHostWebhookRequest): boolean;
  /**
   * Reads a request `verify` accepted. `projects` are the connected projects of this host on this service; name each
   * change's `repository` as their connection does. Throw for a request that is not a delivery (no id, no JSON).
   */
  parse(request: CodeHostWebhookRequest, projects: Project[]): CodeHostWebhookDelivery | Promise<CodeHostWebhookDelivery>;
}
// ── claims: which controller (AIWS service) owns the work of a repository, so two controllers never work on the same one.
/**
 * The host stores the claim with the repository (GitHub: a repository variable), so every controller that can read the
 * repository sees it and it survives restarts. `controller` is the claiming service's id (RepositoryClaims.controller).
 * `claim` must be atomic on the host: when two controllers claim an unclaimed repository at once, exactly one wins.
 */
export interface CodeHostClaims {
  /** The controller that claims the project's repository now, or null when none does. */
  read(project: Project): Promise<string | null>;
  /** Claims the repository for `controller` unless a controller already claims it; returns the controller that claims it afterwards. */
  claim(project: Project, controller: string): Promise<string>;
  /** Replaces any claim with `controller` (an administrator's takeover). */
  takeOver(project: Project, controller: string): Promise<void>;
  /** Removes the claim when `controller` holds it, and nothing else. */
  release(project: Project, controller: string): Promise<void>;
}
// ── users: the host's accounts, which administrators link to AIWS users (auth/directory.ts) so triggers run as that user.
/**
 * An account on the host: `id` is its stable id (such as GitHub's numeric user id), which stays when the account is
 * renamed; `login` is its current name, for people to read. AIWS links accounts and maps triggers by `id` only.
 */
export interface CodeHostAccount { id: string; login: string }
export interface CodeHostUser extends CodeHostAccount { name?: string; email?: string; url?: string }
export interface CodeHostUsers {
  /** The account with this login (or this stable id), or null when the host has none. */
  lookup(login: string): Promise<CodeHostUser | null>;
}

// ── signIn: people sign in to a multi-user service with their account on the host (the host's OAuth app).
/** Who signed in. `subject` is the host's stable user id (not the login, which can be renamed); `groups` are organizations and teams. */
export interface CodeHostSignInUser { subject: string; login: string; name?: string; email?: string; emailVerified?: boolean; groups?: string[] }
/**
 * The service owns the flow (state, PKCE verifier, the session); the host only builds the authorization address and
 * exchanges the code. Offered when the service names the host in AIWS_AUTH_CODE_HOST; a provider includes this capability
 * only while its OAuth app is configured.
 */
export interface CodeHostSignIn {
  /** Where the browser signs in; the host sends it back to `redirectUri` with `code` and `state`. */
  authorizationUrl(request: { redirectUri: string; state: string; codeChallenge: string }): string;
  /** Exchanges the code (with the S256 PKCE verifier) and reads the user; throws when the host refuses the code. */
  complete(request: { redirectUri: string; code: string; codeVerifier: string }): Promise<CodeHostSignInUser>;
}

// ── images: pictures in work item bodies that tasks may download.
export interface CodeHostImages {
  /** Whether an image URL belongs to this host and may be downloaded into a task. */
  allows(url: URL): boolean;
  /** Request headers (such as authorization) for downloading such an image. */
  headers?(url: URL): Promise<Record<string, string>>;
}

export interface CodeHostProvider {
  /** Stable id stored in `Project.connection.host` and used as the prefix of its journal events, such as "github". */
  readonly id: string;
  /** Name shown to people, such as "GitHub". */
  readonly name: string;
  identity?: CodeHostIdentity; repositories?: CodeHostRepositories; connections?: CodeHostConnections; workItems?: CodeHostWorkItems;
  labels?: CodeHostLabels; comments?: CodeHostComments; pullRequests?: CodeHostPullRequests; changes?: CodeHostChanges;
  webhooks?: CodeHostWebhooks; claims?: CodeHostClaims; users?: CodeHostUsers; images?: CodeHostImages; signIn?: CodeHostSignIn;
}
/** A registered provider as clients see it (`ControlState.codeHosts`). `enabled` is the owning plugin's switch. */
/** `listsRepositories`: the host can list repositories to clone (`repositories.list`); `readsFiles`: it can read a repository file before cloning (`repositories.file`). */
export interface CodeHostInfo { id: string; name: string; pluginId: string; enabled: boolean; capabilities: CodeHostCapability[]; workItemNoun?: string; listsRepositories?: true; readsFiles?: true }

const CODE_HOST_ID = /^[a-z][a-z0-9-]{1,40}$/;
const capabilitiesOf = (provider: CodeHostProvider): CodeHostCapability[] => CODE_HOST_CAPABILITIES.filter((capability) => provider[capability] !== undefined && provider[capability] !== null);
/** Resolved Git credentials are asked for again after this long; synchronous Git meanwhile uses the last answer. */
const GIT_CREDENTIALS_REFRESH = 5 * 60_000;
/** Credentials that stop working within a minute are not handed out again. */
const expiring = (credentials: GitCredentials | undefined): boolean => !!credentials?.expiresAt && Date.parse(credentials.expiresAt) - Date.now() < 60_000;
/** Fetch remotes in `git remote -v` output, origin first. */
function fetchRemotes(text: string): string[] {
  const remotes = text.split(/\r?\n/).map((line) => /^([^\s]+)\s+([^\s]+)\s+\(fetch\)$/.exec(line)).filter((entry) => entry !== null);
  return remotes.sort((a, b) => Number(b[1] === 'origin') - Number(a[1] === 'origin')).map((entry) => entry[2]!);
}

/**
 * The registered code hosts. Registration always succeeds while the owning plugin's code runs; the plugin's switch
 * (`enabled`) decides whether its sync work (connections, work items, labels, comments, change detection) may run.
 * Git work (pull requests, repository detection, sign-in) does not ask the switch: a built-in host keeps delivering
 * pull requests while its plugin is off, and an installed plugin's host is unregistered when it is turned off.
 */
export class CodeHosts {
  private readonly entries = new Map<string, { provider: CodeHostProvider; pluginId: string }>();
  /** The Git credentials last resolved per host and repository, for synchronous Git (cachedGitAuth). */
  private readonly gitCredentials = new Map<string, { credentials: GitCredentials | undefined; checkedAt: number }>();
  private readonly refreshing = new Set<string>();
  constructor(private readonly pluginEnabled: (pluginId: string) => boolean) {}

  /** Adds a provider; returns the function that removes it again. */
  register(pluginId: string, provider: CodeHostProvider): () => void {
    if (!provider || typeof provider !== 'object' || typeof provider.id !== 'string' || !CODE_HOST_ID.test(provider.id)) throw new ControlError('A code host needs an id of 2-41 lowercase letters, digits or dashes, such as "github".');
    if (typeof provider.name !== 'string' || !provider.name.trim()) throw new ControlError(`Code host ${provider.id} needs a name.`);
    if (this.entries.has(provider.id)) throw new ControlError(`Code host ${provider.id} is already registered by ${this.entries.get(provider.id)!.pluginId}.`, 409);
    const entry = { provider, pluginId };
    this.entries.set(provider.id, entry);
    return () => {
      if (this.entries.get(provider.id) !== entry) return;
      this.entries.delete(provider.id);
      for (const key of this.gitCredentials.keys()) if (key.startsWith(`${provider.id}\n`)) this.gitCredentials.delete(key);
    };
  }
  get(id: string | undefined | null): CodeHostProvider | undefined { return id ? this.entries.get(id)?.provider : undefined; }
  list(): CodeHostProvider[] { return [...this.entries.values()].map((entry) => entry.provider); }
  /** Whether the provider's plugin is turned on, so its sync work may run. */
  enabled(provider: CodeHostProvider | undefined): boolean {
    const entry = provider ? this.entries.get(provider.id) : undefined;
    return !!entry && entry.provider === provider && this.pluginEnabled(entry.pluginId);
  }
  /** Refuses sync work while the provider's plugin is off. */
  requireEnabled(provider: CodeHostProvider): void {
    if (!this.enabled(provider)) throw new ControlError(`The ${provider.name} plugin is turned off. Turn it on in Settings → Plugins.`, 409);
  }
  /** The host the project is connected to. */
  ofProject(project: Pick<Project, 'connection'> | undefined): CodeHostProvider | undefined { return this.get(project?.connection?.host); }
  /** The first registered host with the capability whose plugin is on, else the first with it at all. */
  preferred(capability: CodeHostCapability): CodeHostProvider | undefined {
    const able = this.list().filter((item) => item[capability] !== undefined);
    return able.find((item) => this.enabled(item)) ?? able[0];
  }
  /** The host a connection request names, else the preferred host that can connect projects. */
  forConnection(host: unknown): CodeHostProvider {
    const provider = typeof host === 'string' ? this.get(host) : this.preferred('connections');
    if (!provider?.connections) throw new ControlError(typeof host === 'string' ? `Unknown code host ${host}.` : 'No code host plugin can connect projects.', 409);
    return provider;
  }
  /** The host a Git remote URL belongs to and the repository it names there. */
  ofRemote(url: string): { provider: CodeHostProvider; repository: string } | undefined {
    for (const provider of this.list()) {
      const repository = provider.repositories?.fromRemote(url);
      if (repository) return { provider, repository };
    }
    return undefined;
  }
  /** The host and repository of the first fetch remote (origin first) in `git remote -v` output that a host recognises. */
  fromRemotes(text: string): { provider: CodeHostProvider; repository: string } | undefined {
    for (const url of fetchRemotes(text)) { const found = this.ofRemote(url); if (found) return found; }
    return undefined;
  }
  /**
   * Credentials for a network Git command to `url` (git.ts remoteGit, gitClone), from the host the URL belongs to;
   * undefined leaves Git's own credential helpers in charge.
   */
  readonly gitAuth = async (url: string): Promise<GitAuth | undefined> => {
    const found = this.ofRemote(url), identity = found?.provider.identity;
    if (!found || !identity?.gitCredentials || !gitAuthUrl(url)) return undefined;
    let credentials: GitCredentials | undefined;
    try { credentials = await identity.gitCredentials(found.repository); }
    catch (error) { throw new ControlError(`${found.provider.name} could not give Git its credentials: ${(error as Error).message}`, 502); }
    if (this.get(found.provider.id) === found.provider) this.gitCredentials.set(`${found.provider.id}\n${found.repository}`, { credentials, checkedAt: Date.now() });
    return gitAuthFor(url, credentials);
  };
  /**
   * What gitAuth last found for `url`, for synchronous Git (the base branch fetch when a task starts). An old answer is
   * renewed in the background while it is still used; credentials about to expire are not given out.
   */
  readonly cachedGitAuth = (url: string): GitAuth | undefined => {
    const found = this.ofRemote(url);
    if (!found?.provider.identity?.gitCredentials || !gitAuthUrl(url)) return undefined;
    const key = `${found.provider.id}\n${found.repository}`, entry = this.gitCredentials.get(key);
    if ((!entry || expiring(entry.credentials) || Date.now() - entry.checkedAt > GIT_CREDENTIALS_REFRESH) && !this.refreshing.has(key)) {
      this.refreshing.add(key);
      void this.gitAuth(url).catch(() => undefined).finally(() => this.refreshing.delete(key));
    }
    return entry && !expiring(entry.credentials) ? gitAuthFor(url, entry.credentials) : undefined;
  };
  /** Resolves the Git credentials of the repositories' origins ahead, so synchronous Git has them from the start. */
  async warmGitAuth(repositoryPaths: string[]): Promise<void> {
    if (!this.list().some((provider) => provider.identity?.gitCredentials)) return;
    await Promise.all(repositoryPaths.map(async (path) => {
      const url = await gitAsync(path, ['remote', 'get-url', 'origin'], 10_000).catch(() => '');
      if (url) await this.gitAuth(url).catch(() => undefined);
    }));
  }
  /** The host of a project: its connection's, else the one its folder's remote belongs to. */
  async ofFolder(project: Pick<Project, 'connection' | 'repositoryPath'>): Promise<CodeHostProvider | undefined> {
    return this.ofProject(project) ?? this.fromRemotes(await gitAsync(project.repositoryPath, ['remote', '-v'], 10_000).catch(() => ''))?.provider;
  }
  /** The host whose images may be downloaded from `url`. */
  imageHost(url: URL): CodeHostProvider | undefined { return this.list().find((provider) => provider.images?.allows(url)); }
  /** Environment variables of every host's credentials. */
  credentialEnv(): string[] { return [...new Set(this.list().flatMap((provider) => provider.identity?.credentialEnv ?? []))]; }
  /** Secret values every host holds in memory now (identity.secrets). */
  secrets(): string[] { return this.list().flatMap((provider) => { try { return provider.identity?.secrets?.() ?? []; } catch { return []; } }); }
  info(): CodeHostInfo[] {
    return [...this.entries.values()].map(({ provider, pluginId }) => ({ id: provider.id, name: provider.name, pluginId, enabled: this.pluginEnabled(pluginId), capabilities: capabilitiesOf(provider), ...(provider.workItems ? { workItemNoun: provider.workItems.noun } : {}), ...(provider.repositories?.list ? { listsRepositories: true as const } : {}), ...(provider.repositories?.file ? { readsFiles: true as const } : {}) }));
  }
}

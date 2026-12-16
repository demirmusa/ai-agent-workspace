import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { CodeHostChange, CodeHostWebhookDelivery, CodeHostWebhookRequest, CodeHostWebhooks } from '../../control-server/code-hosts.js';
import { ControlError, type ControlProject } from '../../control-server/types.js';
import { githubConnection, type GitHubApi } from './api.js';
import { blank } from './app.js';

/**
 * GitHub webhooks: GitHub calls AIWS when issues, comments, pull requests, Projects board cards or the GitHub App's
 * installations change, so automatic sync reacts within seconds. A delivery is trusted only when its
 * `X-Hub-Signature-256` is the HMAC-SHA256 of the raw body with the webhook secret; it only names what changed, and the
 * sync then reads GitHub itself. The secret comes from the environment or a secret file, never from settings.
 */
export const GITHUB_WEBHOOK_ENV = { secret: 'AIWS_GITHUB_WEBHOOK_SECRET', secretFile: 'AIWS_GITHUB_WEBHOOK_SECRET_FILE' } as const;
/** Shorter secrets are refused: the signature is only as strong as the secret. */
export const MIN_WEBHOOK_SECRET_LENGTH = 16;
/** A board lookup that takes longer gives up, so GitHub (which waits 10 seconds for an answer) is answered in time. */
const BOARD_LOOKUP_MS = 5_000;
/** Board node ids already looked up; the oldest are dropped first. */
const MAX_KNOWN_BOARDS = 500;

/**
 * The webhook secret the environment configures, or undefined when none is. An unreadable file or a short secret throws
 * a ControlError that never contains the secret. A secret given in the environment is removed from it once read, so no
 * child process (agents, terminals, Git) inherits it; prefer the file, which a container platform mounts as a secret.
 */
export function githubWebhookSecret(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const file = blank(env[GITHUB_WEBHOOK_ENV.secretFile]), inline = blank(env[GITHUB_WEBHOOK_ENV.secret]);
  delete env[GITHUB_WEBHOOK_ENV.secret];
  if (!file && !inline) return undefined;
  let secret: string;
  if (file) {
    try { secret = readFileSync(file, 'utf8').trim(); } catch (error) { throw new ControlError(`${GITHUB_WEBHOOK_ENV.secretFile} could not be read (${(error as NodeJS.ErrnoException).code ?? 'error'}).`); }
  } else secret = inline!;
  if (secret.length < MIN_WEBHOOK_SECRET_LENGTH) throw new ControlError(`The GitHub webhook secret must have at least ${MIN_WEBHOOK_SECRET_LENGTH} characters; use a long random value.`);
  return secret;
}

/** Whether `X-Hub-Signature-256` is `sha256=<hex HMAC-SHA256 of the raw body with the secret>`, compared in constant time. */
export function validGitHubSignature(request: CodeHostWebhookRequest, secret: string): boolean {
  const header = request.headers['x-hub-signature-256'];
  if (typeof header !== 'string' || !Buffer.isBuffer(request.body)) return false;
  const match = /^sha256=([0-9a-f]{64})$/i.exec(header.trim());
  if (!match) return false;
  const expected = createHmac('sha256', secret).update(request.body).digest(), actual = Buffer.from(match[1]!, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

const header = (request: CodeHostWebhookRequest, name: string): string | undefined => { const value = request.headers[name]; return typeof value === 'string' && value ? value : undefined; };
/** The JSON payload: GitHub sends it as the body (`application/json`) or as the `payload` form field. */
function payloadOf(request: CodeHostWebhookRequest): any {
  const type = (header(request, 'content-type') ?? 'application/json').split(';')[0]!.trim().toLowerCase(), text = request.body.toString('utf8');
  const json = type === 'application/x-www-form-urlencoded' ? new URLSearchParams(text).get('payload') : text;
  const value = JSON.parse(json ?? '') as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ControlError('The delivery has no JSON object.');
  return value;
}

export interface GitHubWebhookHooks {
  /** The account and number of a Projects board by its node id, or null when GitHub does not know it. */
  board(nodeId: string, account: string): Promise<{ owner: string; number: number } | null>;
  /** The GitHub App's installations changed (`installation` id when GitHub named one): read them again. */
  installationsChanged(installation?: number): void;
}

/** What one delivery reports, for the connected `projects`: changes only name repositories they connect, as their connections write them. */
export async function githubDelivery(request: CodeHostWebhookRequest, projects: ControlProject[], hooks: GitHubWebhookHooks): Promise<CodeHostWebhookDelivery> {
  const id = header(request, 'x-github-delivery'), event = header(request, 'x-github-event');
  if (!id || !event) throw new ControlError('Not a GitHub webhook delivery.');
  const payload = payloadOf(request);
  const connected = new Map<string, string>();
  for (const project of projects) { const repository = githubConnection(project)?.repository; if (typeof repository === 'string') connected.set(repository.toLowerCase(), repository); }
  const changes: CodeHostChange[] = [];
  const add = (kind: CodeHostChange['kind'], fullName: unknown, workItem?: unknown) => {
    const repository = typeof fullName === 'string' ? connected.get(fullName.toLowerCase()) : undefined;
    if (repository) changes.push({ kind, repository, ...(Number.isSafeInteger(workItem) ? { workItem: workItem as number } : {}) });
  };
  const repository = payload.repository?.full_name;
  switch (event) {
    case 'issues': add('workItem', repository, payload.issue?.number); break;
    case 'issue_comment': add('comment', repository, payload.issue?.number); break;
    case 'pull_request': add('pullRequest', repository, payload.pull_request?.number); break;
    case 'projects_v2_item': {
      // Board events name the board by node id and its organization; the projects connected to that board synchronize.
      const node = payload.projects_v2_item?.project_node_id, account = payload.organization?.login;
      if (typeof node !== 'string' || typeof account !== 'string') break;
      const board = await hooks.board(node, account).catch(() => undefined);
      for (const project of projects) {
        const connection = githubConnection(project);
        if (!connection || typeof connection.owner !== 'string' || connection.owner.toLowerCase() !== account.toLowerCase()) continue;
        // When the board could not be looked up, every board of the organization counts as changed.
        if (board === null || (board && (board.owner.toLowerCase() !== connection.owner.toLowerCase() || board.number !== connection.number))) continue;
        add('other', connection.repository);
      }
      break;
    }
    case 'installation': case 'installation_repositories': {
      const installation = payload.installation?.id;
      hooks.installationsChanged(Number.isSafeInteger(installation) ? installation : undefined);
      // Repositories the app can reach now: their projects synchronize, as the app may act for them from now on.
      const added = event === 'installation' ? (['created', 'unsuspend', 'new_permissions_accepted'].includes(payload.action) ? payload.repositories : []) : payload.repositories_added;
      for (const entry of Array.isArray(added) ? added : []) add('repository', entry?.full_name);
      break;
    }
    default: break; // ping and events AIWS does not use change nothing.
  }
  return { id, changes };
}

/** GitHub's webhook capability; `secret` is the configured secret, or the error reading it gave. */
export function githubWebhooks(secret: string | Error, hooks: GitHubWebhookHooks): CodeHostWebhooks {
  if (secret instanceof Error) return { error: secret.message, verify: () => false, parse: () => { throw new ControlError('GitHub webhooks are not configured.'); } };
  return { verify: (request) => validGitHubSignature(request, secret), parse: (request, projects) => githubDelivery(request, projects, hooks) };
}

/** Board lookups by node id for board events, cached; a lookup that fails or is slow gives undefined (the caller then assumes every board). */
export function githubBoardLookup(github: GitHubApi): GitHubWebhookHooks['board'] {
  const known = new Map<string, { owner: string; number: number } | null>();
  return async (nodeId, account) => {
    if (known.has(nodeId)) return known.get(nodeId)!;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('timeout')), BOARD_LOOKUP_MS); });
    try {
      const data = await Promise.race([github.graphql('query($id:ID!){node(id:$id){... on ProjectV2{number owner{... on Organization{login} ... on User{login}}}}}', { id: nodeId }, account), timeout]);
      const node = data?.node, board = node && Number.isSafeInteger(node.number) && typeof node.owner?.login === 'string' ? { owner: node.owner.login as string, number: node.number as number } : null;
      known.set(nodeId, board);
      for (const oldest of known.keys()) { if (known.size <= MAX_KNOWN_BOARDS) break; known.delete(oldest); }
      return board;
    } finally { clearTimeout(timer); }
  };
}

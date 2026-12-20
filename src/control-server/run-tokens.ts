import { createHash, timingSafeEqual } from 'node:crypto';
import { randomSecret } from '../shared/core/hash.js';
import { executionBackends } from './execution-backends/index.js';
import type { ExecutionMode, Run } from './types.js';
import { matchPath, patternParts } from './http/route-pattern.js';

/**
 * Tokens for workers: a worker that runs outside the service's own account (every backend except native) receives a
 * token that reaches only the API requests of its own run, instead of the control token. A token is random, held here
 * only as its SHA-256 digest (never on disk), compared in constant time, replaced by every new process of the run,
 * revoked when that process or the run ends, and expires after RUN_TOKEN_MAX_AGE_MS in any case.
 */

/** Every run token starts with this, so the journal and secret scanners can recognise one. */
export const RUN_TOKEN_PREFIX = 'aiws_run_';
/** A run token inside any text: the prefix and 32 random bytes in base64url. */
export const RUN_TOKEN_PATTERN = /aiws_run_[A-Za-z0-9_-]{43}/g;
/** Why an unknown, revoked, expired or ended run token is refused (401). */
export const INVALID_RUN_TOKEN = 'The run token is not valid: its run or process has ended, or it expired.';
/** The longest a run token stays valid, even while its process keeps running. */
export const RUN_TOKEN_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * One API request a grant allows. `path` is a route pattern after /api/ (http/route-pattern.ts) and must be one of the
 * control API's routes; `:run` must be the grant's run, `:task` one of its tasks and `:question` a question its run asked.
 * With `fields` the JSON body must be an object of only these keys; a list restricts the key to those values. With
 * `finishing` the request is also allowed after the run ended, while its worker is still finishing (its process has
 * not exited yet): the finish step of a remote worker uploads its result after the agent reported completion.
 */
export interface TokenRoute { method: 'GET' | 'POST' | 'PATCH'; path: string; fields?: Readonly<Record<string, true | readonly unknown[]>>; finishing?: true }

/**
 * What a task run's worker may do: read its own run and input, ask, reply, record its session, complete, request
 * deployment, and move its workspace (service/run-transfer.ts): download its input and source, upload its result.
 */
export const RUN_TOKEN_ROUTES: readonly TokenRoute[] = [
  { method: 'GET', path: 'runs/:run' },
  { method: 'GET', path: 'runs/:run/prompt' },
  { method: 'GET', path: 'runs/:run/workspace/input' },
  { method: 'GET', path: 'runs/:run/workspace/source' },
  { method: 'POST', path: 'runs/:run/workspace/result', finishing: true },
  { method: 'POST', path: 'runs/:run/questions' },
  { method: 'POST', path: 'runs/:run/reply' },
  { method: 'POST', path: 'runs/:run/session' },
  { method: 'POST', path: 'runs/:run/complete' },
  { method: 'GET', path: 'questions/:question' },
  // `aiws control ask --image` uploads the image before it asks.
  { method: 'POST', path: 'attachments' },
  // `aiws control request deploy`, which the run prompt names when a workflow has a deploy stage (it reads the run's task first).
  { method: 'PATCH', path: 'tasks/:task', fields: { requestedActions: true } },
];
/** What the task queue organizer's worker may do: reorder and release the backlog tasks it was given with `aiws control organize`, as its prompt says. */
export const ORGANIZER_TOKEN_ROUTES: readonly TokenRoute[] = [
  { method: 'PATCH', path: 'tasks/:task', fields: { dependsOn: true, priority: true, status: ['backlog', 'ready'] } },
];

/**
 * What one token grants. `active` is checked on every use, so a token of a run that ended stops working even before it
 * is revoked; while `finishing` (the run ended, its process has not exited) only `finishing` routes are allowed.
 */
export interface TokenGrant {
  /** The run (or organizer request) the token belongs to; one live token per subject. */
  subject: string;
  /** The run whose `:run` and `:question` requests are allowed; none for the organizer. */
  runId?: string;
  taskIds: ReadonlySet<string>;
  routes: readonly TokenRoute[];
  active(): boolean;
  finishing?(): boolean;
}
/** What a permission check needs to know about a request. */
export interface TokenRequest { method: string; parts: readonly string[]; body(): Promise<unknown>; questionRun(questionId: string): string | undefined }

interface Entry { digest: Buffer; grant: TokenGrant; expiresAt: number }
const digest = (token: string): Buffer => createHash('sha256').update(token, 'utf8').digest();
/** A grant still works: its subject is active, or finishing. */
const usable = (grant: TokenGrant): boolean => grant.active() || Boolean(grant.finishing?.());

export class RunTokens {
  private readonly entries = new Map<string, Entry>();
  private readonly maxAgeMs: number; private readonly now: () => number;
  constructor(options: { maxAgeMs?: number; now?: () => number } = {}) { this.maxAgeMs = options.maxAgeMs ?? RUN_TOKEN_MAX_AGE_MS; this.now = options.now ?? Date.now; }

  /** A new token for the grant's subject; an earlier token of the same subject stops working. */
  issue(grant: TokenGrant): string {
    const token = `${RUN_TOKEN_PREFIX}${randomSecret()}`;
    this.entries.set(grant.subject, { digest: digest(token), grant, expiresAt: this.now() + this.maxAgeMs });
    return token;
  }
  /** Revokes the subject's token; with `token`, only while that token is still the subject's current one. */
  revoke(subject: string, token?: string): void {
    const entry = this.entries.get(subject);
    if (entry && (token === undefined || timingSafeEqual(entry.digest, digest(token)))) this.entries.delete(subject);
  }
  /** Live tokens, for tests and metrics; never the tokens themselves. */
  get size(): number { return this.entries.size; }
  /** Whether the grant is still its subject's live token: not replaced, revoked or expired, and its subject is active or finishing. */
  holds(grant: TokenGrant): boolean {
    const entry = this.entries.get(grant.subject);
    return entry?.grant === grant && entry.expiresAt > this.now() && usable(grant);
  }
  /** Whether a bearer value is meant as a run token; such a value is never checked as the control token. */
  static looksLike(value: string | undefined): value is string { return Boolean(value?.startsWith(RUN_TOKEN_PREFIX)); }
  /**
   * The grant of a live token, or undefined. Every live digest is compared in constant time, without stopping at the
   * first match, so the time does not depend on which token matched. Expired tokens and ended subjects that are not
   * finishing are dropped.
   */
  verify(token: string | undefined): TokenGrant | undefined {
    if (!RunTokens.looksLike(token)) return undefined;
    const presented = digest(token), now = this.now();
    let found: Entry | undefined;
    for (const [subject, entry] of this.entries) {
      if (entry.expiresAt <= now || !usable(entry.grant)) { this.entries.delete(subject); continue; }
      if (timingSafeEqual(entry.digest, presented)) found = entry;
    }
    return found?.grant;
  }
  /**
   * The credential a run's process receives. Runs of a host backend (native) act as the operator, as on the desktop, and
   * keep the control token; every other backend gets a token for its run only. `finishing`: the run ended, but its process
   * has not exited yet.
   */
  forRun(run: Run, controlToken: string | undefined, active: () => boolean, finishing?: () => boolean): string | undefined {
    if (executionBackends.capabilities(run.executionMode).host) return controlToken;
    return this.issue({ subject: run.id, runId: run.id, taskIds: new Set([run.taskId]), routes: RUN_TOKEN_ROUTES, active, ...(finishing ? { finishing } : {}) });
  }
  /** The credential of the task queue organizer: the control token on a host backend (native), otherwise a token for the given backlog tasks only. */
  forOrganizer(executionMode: ExecutionMode, subject: string, taskIds: Iterable<string>, controlToken: string | undefined, active: () => boolean): string | undefined {
    if (executionBackends.capabilities(executionMode).host) return controlToken;
    return this.issue({ subject, taskIds: new Set(taskIds), routes: ORGANIZER_TOKEN_ROUTES, active });
  }
}

/** Whether the grant allows the request; a body is read only for a route that restricts its fields. After its run ended only `finishing` routes are allowed. */
export async function tokenAllows(grant: TokenGrant, request: TokenRequest): Promise<boolean> {
  const [api, ...parts] = request.parts;
  if (api !== 'api') return false;
  const active = grant.active();
  for (const route of grant.routes) {
    if (route.method !== request.method || (!active && !route.finishing)) continue;
    const values = matchPath(patternParts(route.path), parts);
    if (!values || !Object.entries(values).every(([name, value]) => valueAllowed(name, value, grant, request))) continue;
    if (!route.fields) return true;
    const body = await request.body();
    if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
    return Object.entries(body).every(([key, value]) => {
      const allowed = Object.hasOwn(route.fields!, key) ? route.fields![key] : undefined;
      return allowed === true || (Array.isArray(allowed) && allowed.includes(value));
    });
  }
  return false;
}
function valueAllowed(name: string, value: string, grant: TokenGrant, request: TokenRequest): boolean {
  if (name === 'run') return grant.runId !== undefined && value === grant.runId;
  if (name === 'task') return grant.taskIds.has(value);
  if (name === 'question') return grant.runId !== undefined && request.questionRun(value) === grant.runId;
  return false;
}

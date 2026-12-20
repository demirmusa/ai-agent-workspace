import type { Command } from 'commander';
import { WORKER_RESOURCE_FIELDS } from '../../../control-server/execution-backends/worker.js';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { CLIENT_HEADER, replacedControlToken, resolveControlToken, resolveControlUrl } from '../../../shared/core/control-endpoint.js';
import { NATIVE_CONTRACT } from '../../../shared/contract/native-contract.js';

/** Longest API error body quoted in a CLI error; a proxy or crash page can be huge. */
const MAX_ERROR_TEXT = NATIVE_CONTRACT.client.maxErrorText;
/** How long a request may take; slow ones (a clone) pass their own. */
const REQUEST_TIMEOUT = NATIVE_CONTRACT.client.requestTimeoutMs;

/** How long a worker waits for a new token in AIWS_CONTROL_TOKEN_FILE after its token was refused (replacedControlToken). */
const TOKEN_REFRESH_WAIT = NATIVE_CONTRACT.client.tokenRefreshWaitMs;

/**
 * One request to the control API; the token, when set, travels only as a bearer header. `timeout` covers the whole
 * exchange, reading the reply included. A reply other than 2xx becomes an Error with the API's message. A token read
 * from AIWS_CONTROL_TOKEN_FILE that is refused is asked again with the token the file gets next; a streamed body is
 * sent again only when `init` is a function that builds the request anew.
 */
export async function controlFetch(base: string, token: string | undefined, path: string, init: RequestInit | (() => RequestInit) = {}, timeout = REQUEST_TIMEOUT): Promise<Response> {
  const url = new URL(path, base.endsWith('/') ? base : `${base}/`), request = typeof init === 'function' ? init() : init;
  const response = await fetch(url, { ...request, signal: AbortSignal.timeout(timeout), headers: { [CLIENT_HEADER]: 'cli', ...(token ? { authorization: `Bearer ${token}` } : {}), ...request.headers as Record<string, string> } }).catch((error: Error & { cause?: { code?: string } }) => {
    const reason = error.cause?.code ?? (error.name === 'TimeoutError' ? 'timed out' : error.message);
    throw new Error(`Cannot reach the AIWS control server at ${base} (${reason}). Open the desktop app or run "aiws control serve", or set its address with --url or AIWS_CONTROL_URL.`);
  });
  if (response.ok) return response;
  if (response.status === 401 && token && (typeof init === 'function' || request.body == null || typeof request.body === 'string')) {
    const next = await replacedControlToken(token, TOKEN_REFRESH_WAIT);
    if (next) { await response.body?.cancel(); return await controlFetch(base, next, path, init, timeout); }
  }
  const value = await response.text();
  let parsed: any;
  try { parsed = value ? JSON.parse(value) : null; } catch { parsed = value; }
  throw new Error(typeof parsed?.error === 'string' ? parsed.error : `Control API ${response.status}: ${value.slice(0, MAX_ERROR_TEXT)}`);
}

/** One JSON request to the control API (controlFetch); the reply's JSON, or its text when it is not JSON. */
export async function controlRequest(base: string, token: string | undefined, path: string, method = 'GET', body?: unknown, timeout = REQUEST_TIMEOUT): Promise<any> {
  const response = await controlFetch(base, token, path, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) }, timeout);
  const value = await response.text();
  try { return value ? JSON.parse(value) : null; } catch { return value; }
}

/**
 * Calls the control API of the `--url` given to `aiws control`, authenticated by AIWS_CONTROL_TOKEN (or the file
 * AIWS_CONTROL_TOKEN_FILE names): the service's control token, a run token, or on a multi-user service a personal or
 * service API token.
 */
export async function request(command: Command, path: string, method?: string, body?: unknown, timeout?: number): Promise<any> {
  const options = command.optsWithGlobals<{ url?: string }>();
  return await controlRequest(resolveControlUrl(options.url), resolveControlToken(), path, method, body, timeout);
}

export const print = (value: unknown): void => { process.stdout.write(`${JSON.stringify(value, null, 2)}\n`); };
/** Comma-separated option values; an empty string clears the selection. */
export const ids = (value: string): string[] => value.split(',').map((item) => item.trim()).filter(Boolean);
/** `general` addresses the general workspace project. */
export const projectRef = (value: string): string => value === 'general' ? 'project_general' : value;
export const readLocalText = async (path: string): Promise<string> => await readFile(resolve(path), 'utf8');
export const readLocalJson = async (path: string): Promise<unknown> => JSON.parse(await readLocalText(path));
/** Path segment for an ID typed by the user. */
export const segment = (value: string): string => encodeURIComponent(value);
/**
 * A journal command (a task's messages, a run's events): without options it prints every entry as before; with
 * `--limit` or `--cursor`, one page `{ items, nextCursor }` of the newest entries, older ones with the page's nextCursor.
 */
export function journalCommand(command: Command, path: (id: string) => string): Command {
  return command.option('--limit <count>', 'one page of the newest entries, at most 1000').option('--cursor <cursor>', 'the nextCursor of the previous page: the entries before it')
    .action(async (id: string, options: { limit?: string; cursor?: string }, self: Command) => {
      const search = new URLSearchParams(Object.entries({ limit: options.limit, cursor: options.cursor }).filter((entry): entry is [string, string] => Boolean(entry[1])));
      print(await request(self, `${path(id)}${search.size ? `?${search}` : ''}`));
    });
}

/**
 * A paged list (`GET /api/tasks`, `/api/runs`, `/api/questions`): with `--limit` or `--cursor` the page `{ items,
 * nextCursor, total }`, else every item, read page by page.
 */
export async function pagedList(command: Command, path: string, filters: Record<string, string | undefined>, page: { limit?: string; cursor?: string } = {}): Promise<unknown> {
  const search = new URLSearchParams(Object.entries(filters).filter((entry): entry is [string, string] => entry[1] !== undefined));
  if (page.limit || page.cursor) {
    for (const [name, value] of Object.entries(page)) if (value) search.set(name, value);
    return await request(command, `${path}?${search}`);
  }
  search.set('limit', '200');
  const items: unknown[] = [];
  for (let cursor: string | null = null; ;) {
    if (cursor) search.set('cursor', cursor);
    const result = await request(command, `${path}?${search}`) as { items: unknown[]; nextCursor: string | null };
    items.push(...result.items);
    if (!result.nextCursor) return items;
    cursor = result.nextCursor;
  }
}
/** The options of a paged list command. */
export const pageOptions = (command: Command): Command => command.option('--limit <count>', 'one page of at most this many, newest first (up to 200)').option('--cursor <cursor>', 'the nextCursor of the previous page');

/** Validates a textual boolean option; undefined stays undefined. */
export function booleanOption(value: string | undefined, flag: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (value !== 'true' && value !== 'false') throw new Error(`${flag} must be true or false.`);
  return value === 'true';
}
const WORKER_NUMBERS = new Set<string>(['pidsLimit', 'timeoutMinutes']), workerKey = (field: string): string => `worker${field[0]!.toUpperCase()}${field.slice(1)}`;
const WORKER_HELP: Record<string, string> = { cpuRequest: 'CPU Kubernetes reserves, such as 250m', cpuLimit: 'most CPU, such as 2', memoryRequest: 'memory Kubernetes reserves, such as 512Mi', memoryLimit: 'most memory, such as 4Gi', pidsLimit: 'most processes', timeoutMinutes: 'longest run of one worker in minutes' };
/** Adds a `--worker-<field>` option per worker resource (and `--worker-image` with `image`); `inherit` notes the word that clears a project's value. */
export function addWorkerOptions(command: Command, { image = false, inherit = false } = {}): Command {
  for (const field of [...(image ? ['image'] : []), ...WORKER_RESOURCE_FIELDS]) {
    const help = field === 'image' ? 'worker image, such as ghcr.io/org/worker:1.0' : WORKER_HELP[field]!;
    command.option(`--worker-${field.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)} <value>`, inherit ? `${help}; inherit uses the global setting` : help);
  }
  return command;
}
/** The `worker` object of the request from the options addWorkerOptions added; `inherit` becomes null. Undefined when none was given. */
export function workerOptions(options: Record<string, unknown>): Record<string, unknown> | undefined {
  const entries = ['image', ...WORKER_RESOURCE_FIELDS].filter((field) => options[workerKey(field)] !== undefined).map((field) => {
    const value = String(options[workerKey(field)]);
    return [field, value === 'inherit' ? null : WORKER_NUMBERS.has(field) ? Number(value) : value];
  });
  return entries.length ? Object.fromEntries(entries) : undefined;
}
/** A limit on concurrent agents (`--max-concurrent` of a project or team): a count, or `none` (null) for no limit of its own. */
export function limitOption(value: string | undefined): number | null | undefined {
  return value === undefined ? undefined : value === 'none' ? null : Number(value);
}
/** `true`, `false` or `inherit` (null: use the project setting). */
export function inheritableBooleanOption(value: string | undefined, flag: string): boolean | null | undefined {
  if (value === undefined) return undefined;
  if (!['true', 'false', 'inherit'].includes(value)) throw new Error(`${flag} must be true, false or inherit.`);
  return value === 'inherit' ? null : value === 'true';
}

/** The named code host, or the first one the service registered. */
export async function codeHostId(command: Command, host: string | undefined): Promise<string> {
  if (host) return host;
  const [first] = await request(command, '/api/code-hosts') as Array<{ id: string }>;
  if (!first) throw new Error('No code host is registered.');
  return first.id;
}

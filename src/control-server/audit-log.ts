import { AsyncLocalStorage } from 'node:async_hooks';
import type { IncomingMessage } from 'node:http';
import { actorOf, type Principal } from './auth/authentication.js';
import { CLIENT_HEADER } from '../shared/core/control-endpoint.js';
import { ControlError } from './types.js';
import { newId } from './service/common.js';

/**
 * The audit log: the one writer of who did what, when and from where. Records are appended to their own table of the
 * control database (store.ts: `audit`), never to the state or the event journal, so they are not broadcast and cost the
 * state stream nothing. The table refuses updates, and deletes only what the retention setting (`auditRetentionDays`)
 * lets go (SQLite triggers). Everything goes through the journal's redaction, so tokens, keys and the secrets the
 * service knows never reach a record. System administrators read it (GET /api/audit, `aiws control audit`, the audit
 * log dialog).
 *
 * Who wrote a record comes from the request that caused it: the server runs every API request inside `auditOrigin`
 * with the principal and the client it came from, and `http/routes/audit-rules.ts` records the service actions of the
 * API centrally after a request succeeded. Sign-in, tokens, users and teams record their own events
 * (auth/authentication.ts, auth/api-tokens.ts, auth/directory.ts); code host triggers record theirs
 * (service/code-host-sync.ts) with the code host as their source, and the delivery of finished tasks records what it
 * writes to the code host with the service's credential (service/delivery.ts) as the service's own.
 */

/** What a record is about; the admin view filters by it. */
export const AUDIT_CATEGORIES = ['auth', 'token', 'role', 'project', 'settings', 'credential', 'task', 'answer', 'merge', 'plugin', 'catalog', 'system'] as const;
export type AuditCategory = typeof AUDIT_CATEGORIES[number];
/** Where a change came from: the app, the CLI, another API client, an agent (with its run token), a code host trigger, a schedule, or the service itself. */
export const AUDIT_SOURCES = ['ui', 'cli', 'api', 'agent', 'code-host', 'schedule', 'service'] as const;
export type AuditSource = typeof AUDIT_SOURCES[number];

export interface AuditActor {
  kind: 'user' | 'token' | 'control-token' | 'local' | 'agent' | 'code-host' | 'service' | 'anonymous';
  name: string;
  userId?: string; tokenId?: string; runId?: string;
}
export interface AuditRecord {
  id: string; seq: number; at: string;
  category: AuditCategory; type: string; source: AuditSource; actor: AuditActor;
  message: string;
  projectId?: string; teamId?: string; taskId?: string;
  data?: Record<string, unknown>;
}
/** What a writer gives; the category follows from the type's prefix where AUDIT_TYPE_CATEGORIES names it, and actor and source from the current origin. */
export interface AuditInput {
  type: string; message: string; category?: AuditCategory;
  actor?: AuditActor; source?: AuditSource;
  projectId?: string; taskId?: string;
  /** The team a record about a team (not a project) concerns; a project's team is looked up from `projectId`. */
  teamId?: string;
  data?: Record<string, unknown>;
}
/** The row the store appends: the indexed columns and the record as JSON. */
export interface AuditRow { id: string; at: string; category: string; type: string; source: string; actorId: string | null; projectId: string | null; teamId: string | null; data: string }
/** Filters of a query; every one is optional. `before` is the `seq` of the last record of the previous page. */
export interface AuditFilter {
  categories?: AuditCategory[]; sources?: AuditSource[]; type?: string; actor?: string; projectId?: string; teamId?: string;
  since?: string; until?: string; text?: string; before?: number;
}
/** What the audit log needs of the database (ControlStore). */
export interface AuditStorage {
  appendAudit(row: AuditRow): void;
  readAudit(filter: AuditFilter, limit: number): Array<{ seq: number; data: string }>;
  /** Deletes the records older than `before` (an ISO time). */
  pruneAudit(before: string): number;
}

/** Categories of the events the auth modules write, by type prefix. */
const AUDIT_TYPE_CATEGORIES: ReadonlyArray<readonly [string, AuditCategory]> = [['auth.', 'auth'], ['token.', 'token'], ['team.credential.', 'credential'], ['team.', 'role'], ['user.', 'role'], ['project.team', 'role']];
export function auditCategory(type: string): AuditCategory {
  return AUDIT_TYPE_CATEGORIES.find(([prefix]) => type.startsWith(prefix))?.[1] ?? 'system';
}

/** Days a record is kept by default; 0 keeps every record. */
export const DEFAULT_AUDIT_RETENTION_DAYS = 365;
export const MAX_AUDIT_RETENTION_DAYS = 3650;
export const AUDIT_PAGE_LIMIT = 500, AUDIT_EXPORT_LIMIT = 100_000;
const PRUNE_INTERVAL_MS = 60 * 60_000, DAY_MS = 24 * 60 * 60_000;

/** The person, token, agent or service behind a request. */
export function auditActor(principal: Principal): AuditActor {
  if (principal.kind === 'run') return { kind: 'agent', name: 'An agent', ...(principal.grant.runId ? { runId: principal.grant.runId } : {}) };
  if (principal.kind === 'anonymous') return { kind: 'anonymous', name: 'Someone not signed in' };
  const { name, data } = actorOf(principal);
  const kind: AuditActor['kind'] = data.by ? 'user' : data.via ? 'token' : principal.kind === 'local' ? 'local' : 'control-token';
  return { kind, name, ...(data.by ? { userId: data.by } : {}), ...(data.via ? { tokenId: data.via } : {}) };
}
/** The client a request came from. A browser session is the app; a run token is an agent; other bearers say who they are, or are an API client. */
export function requestSource(request: IncomingMessage, principal: Principal): AuditSource {
  if (principal.kind === 'run') return 'agent';
  // The header only labels the source; the principal decides what a request may do.
  const client = request.headers[CLIENT_HEADER];
  if (client === 'ui' || client === 'cli') return client;
  return principal.kind === 'user' ? 'ui' : 'api';
}

/** Who acts and from where, for the records written while a request (or a code host trigger) is handled. */
export interface AuditOrigin { actor: AuditActor; source: AuditSource }
const origins = new AsyncLocalStorage<AuditOrigin>();
/** Runs `work` with `origin` as the actor and source of the records it writes. */
export function auditOrigin<T>(origin: AuditOrigin, work: () => T): T { return origins.run(origin, work); }
/** The service acting on its own: records written outside a request, and the writes it makes with its own credentials. */
export const SERVICE_ORIGIN: AuditOrigin = { actor: { kind: 'service', name: 'AIWS' }, source: 'service' };

export interface AuditDependencies {
  /** The journal's redaction (service/journal.ts): control, run and API tokens and the secrets the service knows. */
  redact<T>(value: T): T;
  retentionDays(): number;
  /** The team that owns a project; undefined for no such project. */
  teamOf(projectId: string): string | undefined;
  now?(): number;
}

export class AuditLog {
  private lastPrune = 0;
  private readonly now: () => number;
  constructor(private readonly storage: AuditStorage, private readonly deps: AuditDependencies) { this.now = deps.now ?? Date.now; }

  /**
   * Appends a record. A record never fails the action it describes: a write error is reported as a warning. Returns
   * the record, or undefined when it could not be written.
   */
  record(input: AuditInput): AuditRecord | undefined {
    try {
      const origin = origins.getStore() ?? SERVICE_ORIGIN, at = new Date(this.now()).toISOString();
      const actor = input.actor ?? origin.actor, teamId = input.projectId ? this.deps.teamOf(input.projectId) : input.teamId;
      const data = input.data && Object.keys(input.data).length ? this.deps.redact(input.data) : undefined;
      const record: Omit<AuditRecord, 'seq'> = {
        id: newId('audit'), at, category: input.category ?? auditCategory(input.type), type: input.type, source: input.source ?? origin.source,
        actor: this.deps.redact(actor), message: this.deps.redact(input.message).slice(0, 4000),
        ...(input.projectId ? { projectId: input.projectId } : {}), ...(teamId ? { teamId } : {}), ...(input.taskId ? { taskId: input.taskId } : {}), ...(data ? { data } : {}),
      };
      this.storage.appendAudit({ id: record.id, at, category: record.category, type: record.type, source: record.source, actorId: actor.userId ?? actor.tokenId ?? actor.runId ?? null, projectId: record.projectId ?? null, teamId: teamId ?? null, data: JSON.stringify(record) });
      this.pruneIfDue();
      return { ...record, seq: 0 };
    } catch (error) {
      process.emitWarning(`AIWS audit record ${input.type} could not be written: ${(error as Error).message}`);
      return undefined;
    }
  }

  /** Who acts now: the principal of the request being handled, a code host trigger, or the service itself. */
  actor(): AuditActor { return this.origin().actor; }
  /** Who acts now and from where, for work that goes on after the request returned (bulk onboarding runs it in `auditOrigin`). */
  origin(): AuditOrigin { return origins.getStore() ?? SERVICE_ORIGIN; }
  /** The newest records that match, a page at a time: `nextCursor` is the `before` of the next page. */
  query(filter: AuditFilter, limit = 100): { items: AuditRecord[]; nextCursor?: string } {
    this.pruneIfDue();
    const size = Math.min(Math.max(1, Math.trunc(limit) || 100), AUDIT_PAGE_LIMIT);
    const rows = this.storage.readAudit(filter, size + 1), items = rows.slice(0, size).map(parse);
    return { items, ...(rows.length > size ? { nextCursor: String(items.at(-1)!.seq) } : {}) };
  }
  /** Every record that matches, newest first, up to AUDIT_EXPORT_LIMIT: as JSON, or as CSV for spreadsheets. */
  export(filter: AuditFilter, format: 'json' | 'csv'): string {
    this.pruneIfDue();
    const items = this.storage.readAudit(filter, AUDIT_EXPORT_LIMIT).map(parse);
    return format === 'json' ? JSON.stringify(items, null, 2) : auditCsv(items);
  }
  /** Deletes the records older than the retention setting; at most once an hour unless `force`. */
  prune(force = false): number {
    const current = this.now(), days = this.deps.retentionDays();
    if (!force && current - this.lastPrune < PRUNE_INTERVAL_MS) return 0;
    this.lastPrune = current;
    return days > 0 ? this.storage.pruneAudit(new Date(current - days * DAY_MS).toISOString()) : 0;
  }
  private pruneIfDue(): void { try { this.prune(); } catch (error) { process.emitWarning(`AIWS audit retention could not be applied: ${(error as Error).message}`); } }
}

function parse(row: { seq: number; data: string }): AuditRecord { return { ...JSON.parse(row.data) as AuditRecord, seq: row.seq }; }

const CSV_COLUMNS = ['at', 'category', 'type', 'source', 'actor', 'userId', 'tokenId', 'runId', 'projectId', 'teamId', 'taskId', 'message', 'data'] as const;
/** A CSV cell; a value a spreadsheet would run as a formula is prefixed with an apostrophe. */
function csvCell(value: unknown): string {
  let text = value === undefined || value === null ? '' : typeof value === 'string' ? value : JSON.stringify(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
export function auditCsv(items: readonly AuditRecord[]): string {
  const lines = items.map((item) => [item.at, item.category, item.type, item.source, item.actor.name, item.actor.userId, item.actor.tokenId, item.actor.runId, item.projectId, item.teamId, item.taskId, item.message, item.data].map(csvCell).join(','));
  return `${[CSV_COLUMNS.join(','), ...lines].join('\r\n')}\r\n`;
}

const isoTime = (value: string, name: string): string => {
  const time = Date.parse(value);
  if (!value || Number.isNaN(time)) throw new ControlError(`${name} must be a date or time, such as 2026-12-01 or 2026-12-01T08:00:00Z.`);
  return new Date(time).toISOString();
};
const list = <T extends string>(value: string | null, allowed: readonly T[], name: string): T[] | undefined => {
  if (!value) return undefined;
  const items = value.split(',').map((item) => item.trim()).filter(Boolean);
  for (const item of items) if (!allowed.includes(item as T)) throw new ControlError(`Unknown ${name} ${item}. Choose ${allowed.join(', ')}.`);
  return items as T[];
};
/** Reads the filters of GET /api/audit (and the CLI's options): category, source, type, actor, projectId, teamId, since, until, q and cursor. */
export function auditFilter(query: URLSearchParams): AuditFilter {
  const text = (name: string): string | undefined => query.get(name)?.trim() || undefined;
  const categories = list(query.get('category'), AUDIT_CATEGORIES, 'category'), sources = list(query.get('source'), AUDIT_SOURCES, 'source');
  const since = text('since'), until = text('until'), cursor = text('cursor');
  if (cursor !== undefined && !/^\d+$/.test(cursor)) throw new ControlError('cursor must be the nextCursor of the previous page.');
  const filter: AuditFilter = {
    ...(categories ? { categories } : {}), ...(sources ? { sources } : {}),
    ...(text('type') ? { type: text('type')! } : {}), ...(text('actor') ? { actor: text('actor')! } : {}),
    ...(text('projectId') ? { projectId: text('projectId')! } : {}), ...(text('teamId') ? { teamId: text('teamId')! } : {}),
    ...(since ? { since: isoTime(since, 'since') } : {}),
    // A date without a time includes that whole day.
    ...(until ? { until: /^\d{4}-\d{2}-\d{2}$/.test(until) ? new Date(Date.parse(until) + DAY_MS).toISOString() : isoTime(until, 'until') } : {}),
    ...(text('q') ? { text: text('q')!.slice(0, 200) } : {}),
    ...(cursor ? { before: Number(cursor) } : {}),
  };
  return filter;
}

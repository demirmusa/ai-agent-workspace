import { retryAtOf, type CodeHostChange, type CodeHostProvider, type CodeHostRateBudget, type CodeHosts } from '../code-hosts.js';
import { DEFAULT_CHANGE_DETECTION, type ChangeDetectionMode, type ControlSettings, type Project } from '../types.js';
import { now } from './common.js';
import type { ControlContext } from './context.js';

/** What the last successful sync of a project left behind, so change detection can tell whether anything moved since. `startedAt`: when that sync began. */
export interface SyncMark { remote: string | null; since: string; tasks: number; dirty: boolean; at: number; startedAt: number }

/** Per-project probing (`changes.mark`): a full sync still runs at least this often, for changes the probe cannot see (deleted work items or milestones, external blockers). */
export const FULL_SYNC_MS = 5 * 60_000;
/**
 * Scope polling: every project still runs a full sync once in this period, at its own fixed moment of the period so the
 * projects are spread over it. It catches what a scope poll cannot see: work items the host's search lists late, deleted
 * work items, milestones and external blockers.
 */
export const RECONCILE_MS = 15 * 60_000;
/** With change detection `webhook`, a scope of a host that receives webhooks is still polled this often (or every interval, if longer), for deliveries that never arrived. */
export const WEBHOOK_FALLBACK_POLL_MS = 5 * 60_000;
/** Most automatic syncs that run at once, so a burst of changes (or a board many projects share) is spread out. */
export const MAX_AUTOMATIC_SYNCS = 4;
/** Below this share of a budget left, a scope polls LOW_BUDGET_SLOWDOWN times less often and skips reconciles until the budget resets. */
export const LOW_BUDGET = 0.1;
const LOW_BUDGET_SLOWDOWN = 4;
/** A failing poll waits twice as long after each failure, up to this. */
const MAX_BACKOFF_MS = 15 * 60_000;
/** Longest a rate limit may pause a scope before it is tried again. */
const MAX_WAIT_MS = 60 * 60_000;
/** Cursors of scopes not polled for this long are dropped; the next poll then synchronizes every project of the scope once. */
const CURSOR_RETENTION_MS = 7 * 24 * 60 * 60_000;
/** The store meta key holding the scope cursors and the projects still to synchronize. */
const META_KEY = 'code-host-changes';

/** What the feed keeps across restarts (db/codecs/code-host.ts stores it). */
export interface StoredChangeFeed { scopes: Record<string, { cursor: string | null; polledAt: number }>; pending: string[] }
interface ScopeState {
  key: string; host: CodeHostProvider; scope: string; projects: string[]; cursor: string | null;
  polling: boolean; nextPoll: number; lastPollAt?: number; failures: number; error?: string | undefined;
  /** The next poll was scheduled at the slow webhook fallback pace; leaving webhook mode brings it forward. */
  slowed?: boolean;
  /** The host asked to wait until then: no polls and no automatic syncs of the scope's projects. */
  waitingUntil?: number;
  /** A budget is low until then: no reconciles. */
  lowUntil?: number | undefined;
  budget?: CodeHostRateBudget[] | undefined;
}
/** One scope as `GET /api/code-hosts/polling` shows it. */
export interface CodeHostScopeStatus { host: string; scope: string; projects: number; lastPollAt?: string; nextPollAt?: string; waitingUntil?: string; error?: string; budget?: CodeHostRateBudget[] }
/** `probed`: projects whose host has no scope polling and is asked per project. `pending`: projects a change was found for that have not synchronized yet. */
export interface CodeHostPollingStatus { autoSyncSeconds: number; changeDetection: ChangeDetectionMode; reconcileMinutes: number; scopes: CodeHostScopeStatus[]; probed: number; pending: number }

export interface CodeHostChangeDependencies {
  /** The project's host when its plugin is on and no other controller claims the project's repository (CodeHostSync.activeHost). */
  activeHost(project: Project | undefined): CodeHostProvider | undefined;
  /** The full sync of a project (CodeHostSync.sync); it reports back with synced() or failed(). */
  sync(projectId: string, remoteMark: string | null): Promise<unknown>;
  syncing(projectId: string): boolean;
}

/** A fixed moment of the reconcile period for each project (FNV-1a of its repository), so reconciles spread over the period and keep their moment across restarts. */
function reconcileOffset(project: Project): number {
  const name = project.connection?.repository ?? project.id;
  let hash = 0x811c9dc5;
  for (let index = 0; index < name.length; index++) hash = Math.imul(hash ^ name.charCodeAt(index), 0x01000193);
  return (hash >>> 0) % RECONCILE_MS;
}
const iso = (time: number): string => new Date(time).toISOString();
/** The change detection mode the settings choose. */
export const changeDetection = (settings: ControlSettings): ChangeDetectionMode => settings.changeDetection ?? DEFAULT_CHANGE_DETECTION;
/** Whether AIWS takes webhook deliveries from the host: automatic sync is on, the mode includes webhooks and the host can verify them. */
export function receivesWebhooks(settings: ControlSettings, host: CodeHostProvider): boolean {
  return settings.autoSyncSeconds > 0 && changeDetection(settings) !== 'polling' && !!host.webhooks && !host.webhooks.error;
}
const validBudget = (value: unknown): value is CodeHostRateBudget => {
  const budget = value as CodeHostRateBudget;
  return !!budget && typeof budget.resource === 'string' && Number.isFinite(budget.limit) && budget.limit > 0 && Number.isFinite(budget.remaining) && typeof budget.resetAt === 'string' && !Number.isNaN(Date.parse(budget.resetAt));
};

/**
 * Decides when connected projects synchronize with their code host: the one owner of change detection. Every
 * `autoSyncSeconds`:
 * - Projects whose host polls by scope (`changes.scope` and `changes.poll`, such as a GitHub organization) share one
 *   poll per scope, which asks the host what changed since the scope's cursor. Each project also runs a full sync once
 *   per RECONCILE_MS, at its own moment of the period.
 * - Projects of other hosts are probed one by one (`changes.mark`, else a full sync every time) as before.
 * - Local edits synchronize whatever the mode.
 * Changes reach `received()`, which flags the projects of this controller connected to a changed repository; changes
 * of other repositories, and of repositories another controller claims (code-host-claims.ts), are ignored. Projects
 * whose repository another controller claims are not polled or reconciled either: both go through `activeHost`. Webhooks (code-host-webhooks.ts) hand their changes to the same place; the next
 * tick (every second) starts the syncs. With change detection `webhook`, scopes of hosts that receive webhooks are
 * polled only every WEBHOOK_FALLBACK_POLL_MS, as a fallback for lost deliveries. Cursors and flagged projects are
 * kept in the store, so a restarted service neither loses nor repeats work; the work item sync itself is idempotent.
 */
export class CodeHostChangeFeed {
  private readonly marks = new Map<string, SyncMark>();
  /** Per project: when it was last probed or its local edits last checked. */
  private readonly lastCheck = new Map<string, number>();
  private readonly probing = new Set<string>();
  private readonly scopes = new Map<string, ScopeState>();
  /** Projects a change was reported for, with the time of the latest report; only a sync that started after it clears it. */
  private readonly pending = new Map<string, number>();
  /** Projects whose last automatic sync failed wait until then. */
  private readonly retryAt = new Map<string, number>();
  private readonly stored: StoredChangeFeed;
  private written = '';
  private automatic = 0;
  private probed = 0;
  constructor(private readonly ctx: ControlContext, private readonly hosts: CodeHosts, private readonly deps: CodeHostChangeDependencies) {
    let stored: Partial<StoredChangeFeed> = {};
    try { stored = JSON.parse(ctx.store.getMeta(META_KEY) ?? '{}') as Partial<StoredChangeFeed>; } catch { /* A damaged record only costs one sync of every project. */ }
    this.stored = { scopes: stored.scopes && typeof stored.scopes === 'object' ? stored.scopes : {}, pending: Array.isArray(stored.pending) ? stored.pending.filter((id) => typeof id === 'string') : [] };
    for (const projectId of this.stored.pending) this.pending.set(projectId, 0);
  }

  /** The projects connected to a repository a host reported as changed, whose repository no other controller claims; they synchronize next. Returns their ids. */
  received(host: CodeHostProvider, changes: CodeHostChange[]): string[] {
    const repositories = new Set(changes.flatMap((change) => typeof change?.repository === 'string' ? [change.repository] : []));
    if (!repositories.size) return [];
    const flagged = this.ctx.state.projects.filter((project) => project.connection && repositories.has(project.connection.repository) && this.deps.activeHost(project) === host).map((project) => project.id);
    // The latest report counts: a sync that started before it may have missed that change.
    for (const projectId of flagged) this.pending.set(projectId, Date.now());
    if (flagged.length) this.save();
    return flagged;
  }
  /** A sync of the project succeeded (CodeHostSync.sync). */
  synced(projectId: string, mark: SyncMark): void {
    this.marks.set(projectId, mark); this.lastCheck.set(projectId, Date.now()); this.retryAt.delete(projectId);
    const flagged = this.pending.get(projectId);
    if (flagged !== undefined && flagged < mark.startedAt) { this.pending.delete(projectId); this.save(); }
  }
  /** A sync of the project failed; the next automatic one waits an interval. A rate limit pauses its whole scope. */
  failed(projectId: string, error: unknown): void {
    const current = Date.now(), interval = Math.max(1, this.ctx.state.settings.autoSyncSeconds) * 1_000;
    this.lastCheck.set(projectId, current); this.retryAt.set(projectId, current + interval);
    const retryAt = retryAtOf(error);
    if (retryAt !== undefined) for (const entry of this.scopes.values()) if (entry.projects.includes(projectId)) this.wait(entry, retryAt, interval);
  }
  /** The project synchronizes at the next tick, also when its last automatic sync failed (its repository just became this controller's). */
  resume(projectId: string): void { this.retryAt.delete(projectId); this.pending.set(projectId, Date.now()); this.save(); }
  forget(projectId: string): void {
    this.marks.delete(projectId); this.lastCheck.delete(projectId); this.retryAt.delete(projectId);
    if (this.pending.delete(projectId)) this.save();
  }

  tick(current: number): void {
    const seconds = this.ctx.state.settings.autoSyncSeconds;
    if (!seconds) return;
    const interval = seconds * 1_000;
    for (const entry of this.scopes.values()) entry.projects = [];
    const scoped: Array<{ project: Project; entry: ScopeState }> = [];
    let probed = 0;
    for (const project of this.ctx.state.projects) {
      const host = this.deps.activeHost(project);
      if (!host?.workItems) continue;
      const scope = host.changes?.poll ? host.changes.scope?.(project) ?? null : null;
      if (typeof scope !== 'string' || !scope) { probed++; this.probeIfDue(project, host, current, interval); continue; }
      const key = `${host.id}\n${scope}`;
      let entry = this.scopes.get(key);
      if (!entry || entry.host !== host) this.scopes.set(key, entry = { key, host, scope, projects: [], cursor: this.stored.scopes[key]?.cursor ?? null, polling: false, nextPoll: 0, failures: 0 });
      entry.projects.push(project.id); scoped.push({ project, entry });
    }
    this.probed = probed;
    for (const [key, entry] of this.scopes) {
      if (!entry.projects.length) { this.scopes.delete(key); continue; }
      // Webhooks report changes as they happen; the poll then only catches deliveries that never arrived.
      const pollInterval = changeDetection(this.ctx.state.settings) === 'webhook' && receivesWebhooks(this.ctx.state.settings, entry.host) ? Math.max(interval, WEBHOOK_FALLBACK_POLL_MS) : interval;
      if (entry.slowed && pollInterval === interval) { entry.slowed = false; entry.nextPoll = Math.min(entry.nextPoll, (entry.lastPollAt ?? 0) + interval); }
      if (!entry.polling && current >= entry.nextPoll && current >= (entry.waitingUntil ?? 0)) { entry.slowed = pollInterval > interval; void this.poll(entry, pollInterval); }
    }
    for (const { project, entry } of scoped) this.syncIfDue(project, entry, current, interval);
  }

  status(): CodeHostPollingStatus {
    const current = Date.now();
    const scopes = [...this.scopes.values()].map((entry): CodeHostScopeStatus => ({ host: entry.host.id, scope: entry.scope, projects: entry.projects.length,
      ...(entry.lastPollAt !== undefined ? { lastPollAt: iso(entry.lastPollAt) } : {}), ...(entry.polling ? {} : { nextPollAt: iso(Math.max(entry.nextPoll, entry.waitingUntil ?? 0, entry.lastPollAt ?? 0)) }),
      ...(entry.waitingUntil !== undefined && entry.waitingUntil > current ? { waitingUntil: iso(entry.waitingUntil) } : {}), ...(entry.error ? { error: entry.error } : {}), ...(entry.budget ? { budget: entry.budget } : {}) }));
    return { autoSyncSeconds: this.ctx.state.settings.autoSyncSeconds, changeDetection: changeDetection(this.ctx.state.settings), reconcileMinutes: RECONCILE_MS / 60_000, scopes, probed: this.probed, pending: this.pending.size };
  }

  /** A project of a scope synchronizes when a change was reported for it, when it changed locally, or at its reconcile moment. */
  private syncIfDue(project: Project, entry: ScopeState, current: number, interval: number): void {
    const id = project.id;
    if (this.automatic >= MAX_AUTOMATIC_SYNCS || this.deps.syncing(id) || current < (this.retryAt.get(id) ?? 0) || current < (entry.waitingUntil ?? 0)) return;
    if (this.pending.has(id)) { void this.run(id); return; }
    const mark = this.marks.get(id);
    if (!mark) {
      // First seen since the service started: a project that never synchronized, or has local edits not on the host yet, synchronizes now; the others start from here.
      if (!this.ctx.state.codeHostWatch?.[id] || this.unsynced(project)) { void this.run(id); return; }
      const tasks = this.ctx.state.tasks.filter((task) => task.projectId === id).length;
      this.marks.set(id, { remote: null, since: now(), tasks, dirty: false, at: current, startedAt: current }); this.lastCheck.set(id, current);
      return;
    }
    if (current - (this.lastCheck.get(id) ?? 0) >= interval) { this.lastCheck.set(id, current); if (this.localChanged(project, mark)) { void this.run(id); return; } }
    const slot = current - ((current - reconcileOffset(project)) % RECONCILE_MS + RECONCILE_MS) % RECONCILE_MS;
    if (mark.at < slot && current >= (entry.lowUntil ?? 0)) void this.run(id);
  }
  private async run(projectId: string): Promise<void> {
    this.automatic++;
    try { await this.deps.sync(projectId, null); } catch { /* sync() records the error and reports failed(). */ }
    finally { this.automatic--; }
  }
  /** Asks the host what changed in a scope since its cursor and flags the projects of the changed repositories. */
  private async poll(entry: ScopeState, interval: number): Promise<void> {
    entry.polling = true;
    const { host } = entry, first = entry.cursor === null;
    try {
      const projects = this.ctx.state.projects.filter((project) => entry.projects.includes(project.id)).map((project) => structuredClone(project));
      const result = await host.changes!.poll!({ scope: entry.scope, projects, cursor: entry.cursor });
      if (this.ctx.closing || !this.hosts.enabled(host) || this.scopes.get(entry.key) !== entry) return;
      // A scope polled for the first time has no cursor to start from, so each of its projects synchronizes once.
      const changes = [...(Array.isArray(result?.changes) ? result.changes : []), ...(first ? projects.map((project): CodeHostChange => ({ kind: 'repository', repository: project.connection!.repository })) : [])];
      // The projects are flagged (and stored) before the cursor moves on, so a service stopped in between still synchronizes them.
      this.received(host, changes);
      const current = Date.now();
      entry.cursor = typeof result?.cursor === 'string' ? result.cursor : null;
      entry.failures = 0; entry.error = undefined;
      entry.budget = Array.isArray(result?.budget) ? result.budget.filter(validBudget).map(({ resource, limit, remaining, resetAt }) => ({ resource, limit, remaining, resetAt })) : undefined;
      const low = (entry.budget ?? []).filter((budget) => budget.remaining < budget.limit * LOW_BUDGET);
      entry.lowUntil = low.length ? Math.min(Math.max(...low.map((budget) => Date.parse(budget.resetAt))), current + MAX_WAIT_MS) : undefined;
      entry.nextPoll = current + interval * (low.length ? LOW_BUDGET_SLOWDOWN : 1);
      this.stored.scopes[entry.key] = { cursor: entry.cursor, polledAt: current };
      this.save();
    } catch (error) {
      if (this.scopes.get(entry.key) !== entry || this.ctx.closing) return;
      const current = Date.now();
      const retryAt = retryAtOf(error);
      if (retryAt !== undefined) this.wait(entry, retryAt, interval);
      else { entry.failures++; entry.nextPoll = current + Math.min(interval * 2 ** entry.failures, MAX_BACKOFF_MS); }
      const message = (error as Error)?.message ?? String(error);
      if (message !== entry.error) { this.ctx.event(null, null, `${host.id}.poll.error`, `Checking ${entry.scope} for changes failed: ${message}`, { scope: entry.scope }); this.ctx.changed({}); }
      entry.error = message;
    } finally { entry.polling = false; entry.lastPollAt = Date.now(); }
  }
  /** The host asked to wait: the scope's polls and automatic syncs pause until `retryAt` (at most MAX_WAIT_MS). */
  private wait(entry: ScopeState, retryAt: number, interval: number): void {
    const current = Date.now(), until = Math.min(Math.max(Number.isFinite(retryAt) ? retryAt : 0, current + interval), current + MAX_WAIT_MS);
    if (until > (entry.waitingUntil ?? 0)) entry.waitingUntil = until;
    entry.nextPoll = Math.max(entry.nextPoll, entry.waitingUntil!);
  }
  /** One cheap query (or a full sync when the host has no probe) for a project of a host without scope polling. */
  private probeIfDue(project: Project, host: CodeHostProvider, current: number, interval: number): void {
    const id = project.id;
    if (this.deps.syncing(id) || this.probing.has(id)) return;
    if (this.pending.has(id)) { if (current >= (this.retryAt.get(id) ?? 0) && this.automatic < MAX_AUTOMATIC_SYNCS) void this.run(id); return; }
    if (current - (this.lastCheck.get(id) ?? 0) >= interval) void this.probe(project, host);
  }
  private async probe(project: Project, host: CodeHostProvider): Promise<void> {
    const id = project.id;
    this.probing.add(id);
    try {
      const mark = this.marks.get(id);
      const remote = host.changes?.mark ? await host.changes.mark(project).catch(() => null) : null;
      if (this.ctx.closing || !this.hosts.enabled(host) || !this.ctx.state.projects.includes(project) || this.hosts.ofProject(project) !== host || this.deps.syncing(id)) return;
      if (mark && remote !== null && remote === mark.remote && !this.localChanged(project, mark) && Date.now() - mark.at < FULL_SYNC_MS) return;
      await this.deps.sync(id, remote);
    } catch { /* sync() records the error event. */ }
    finally { this.probing.delete(id); this.lastCheck.set(id, Date.now()); }
  }
  private localChanged(project: Project, mark: SyncMark): boolean {
    const tasks = this.ctx.state.tasks.filter((task) => task.projectId === project.id);
    return mark.dirty || tasks.length !== mark.tasks || project.updatedAt > mark.since || tasks.some((task) => task.updatedAt > mark.since);
  }
  /** Whether a task of the project has no work item yet or changed after its last sync, as the stored tasks tell after a restart. */
  private unsynced(project: Project): boolean {
    return this.ctx.state.tasks.some((task) => task.projectId === project.id && (!task.workItem || (!!task.workItem.lastSyncedAt && task.updatedAt > task.workItem.lastSyncedAt)));
  }
  private save(): void {
    const cutoff = Date.now() - CURSOR_RETENTION_MS;
    for (const [key, value] of Object.entries(this.stored.scopes)) if (!value || !(value.polledAt >= cutoff)) delete this.stored.scopes[key];
    for (const projectId of this.pending.keys()) if (!this.ctx.state.projects.some((project) => project.id === projectId)) this.pending.delete(projectId);
    this.stored.pending = [...this.pending.keys()];
    const json = JSON.stringify(this.stored);
    if (json !== this.written) { this.ctx.store.setMeta(META_KEY, json); this.written = json; }
  }
}

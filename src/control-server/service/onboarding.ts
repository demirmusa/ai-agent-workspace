import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { auditOrigin, type AuditLog, type AuditOrigin } from '../audit-log.js';
import type { CodeHostProvider, CodeHostRepository, CodeHosts } from '../code-hosts.js';
import { gitAsync } from '../git.js';
import { AIWS_FILE, MAX_AIWS_FILE, onboardingDefaults, onboardingFields, parseAiwsFile, type RepositoryDiscoverySettings } from '../repository-onboarding.js';
import { mapLimit } from '../../shared/core/concurrency.js';
import { ControlError, type Project } from '../types.js';
import { assertKnown, jsonObject } from '../validation.js';
import { newId, now } from './common.js';
import type { ControlContext } from './context.js';

/**
 * Bulk repository onboarding: many repositories of a code host become projects at once (clone through ProjectManager's
 * one clone path, then the team, the code host connection and the defaults), as a queue that clones a few at a time and
 * reports each repository's outcome. Running it again skips the repositories that already are projects, so it never
 * makes a second project of one repository. Opt-in discovery runs the same queue for the repositories that carry a
 * `.aiws.yml` (or the configured topic) on every scan. The code host is reached only through its extension point
 * (code-hosts.ts `repositories.list` and `repositories.file`); jobs live in memory and are read with GET /api/onboarding.
 */

export type OnboardingItemStatus = 'queued' | 'running' | 'created' | 'skipped' | 'failed' | 'cancelled';
export const ONBOARDING_ITEM_STATUSES: readonly OnboardingItemStatus[] = ['queued', 'running', 'created', 'skipped', 'failed', 'cancelled'];
/** One repository of a job: `skipped` means it already is a project (`projectId`); `warnings` are steps after the clone that did not work. */
export interface OnboardingItem { repository: string; url: string; status: OnboardingItemStatus; projectId?: string; projectName?: string; connected?: boolean; message?: string; warnings?: string[] }
export interface OnboardingJob {
  id: string;
  /** Such as "12 repositories from GitHub"; the audit log names the job with it. */
  name: string;
  host: string;
  /** `request`: someone chose the repositories; `discovery`: a scan found them. */
  source: 'request' | 'discovery';
  status: 'running' | 'done' | 'cancelled';
  createdAt: string; finishedAt?: string;
  concurrency: number; connect: boolean;
  counts: Record<OnboardingItemStatus, number>;
  items: OnboardingItem[];
}
/** The outcome of the last discovery scan: repositories listed, `.aiws.yml` files read, repositories that opted in. */
export interface DiscoveryScan { at: string; listed: number; checked: number; matched: number; jobId?: string; error?: string }
export interface OnboardingOverview { jobs: OnboardingJob[]; discovery: { settings: RepositoryDiscoverySettings | null; scanning: boolean; nextScanAt?: string; lastScan?: DiscoveryScan } }

export interface OnboardingDependencies {
  audit: AuditLog;
  /** ProjectManager.clone: the one clone path (URL checks, managed root, askpass credentials). */
  clone(input: Record<string, unknown>, fieldsOf: (repositoryPath: string) => Record<string, unknown>): Promise<Project>;
  /** ProjectManager.checkFields: the defaults are checked once, before any clone. */
  checkFields(fields: Record<string, unknown>): void;
  /** CodeHostSync.repositories: the host's listing, cleaned. */
  repositories(hostId: string): Promise<CodeHostRepository[]>;
  /** CodeHostSync.connectProject. */
  connect(projectId: string, input: Record<string, unknown>): Promise<Project>;
  /** The agent limit of the team a new project ends up in (the default team when `teamId` is undefined); caps a repository's `.aiws.yml`. */
  teamLimit(teamId: string | undefined): number | undefined;
}
/** What the request adds that the service cannot decide itself: moving each new project to a team (auth/directory.ts checks who may). */
export interface OnboardingOptions { assignTeam?(projectId: string): Promise<unknown> | unknown; /** The team assignTeam moves each project to. */ teamId?: string }

/** Most repositories one request onboards. */
export const MAX_ONBOARDING_REPOSITORIES = 500;
export const ONBOARDING_CONCURRENCY = { default: 3, max: 8 } as const;
/** Clones of every job together at most; a job's own concurrency is lower or equal. */
const MAX_CLONES = 8;
/** Finished jobs kept for GET /api/onboarding. */
const KEPT_JOBS = 20;
/** `.aiws.yml` files one scan reads at most; the rest wait for the next scan. */
const MAX_FILE_READS = 200;
/** A folder without a remote of the host is looked at again after this long. */
const REMOTE_RECHECK = 30 * 60_000;
/** The first scan after the service starts waits this long, so starting is not slowed by it. */
const FIRST_SCAN_DELAY = 60_000;

interface Entry {
  job: OnboardingJob; host: CodeHostProvider; origin: AuditOrigin;
  defaults: Record<string, unknown>; connect?: Record<string, unknown>; assignTeam?: OnboardingOptions['assignTeam']; teamId?: string | undefined;
  /** The repository key (host id and lowercase name) and, for discovery, the pushedAt it was found with. */
  keys: Map<OnboardingItem, { key: string; pushedAt?: string }>;
  cancelled: boolean;
}

const lower = (value: string): string => value.toLowerCase();
const shortName = (repository: string): string => repository.split('/').filter(Boolean).at(-1) ?? repository;
const message = (error: unknown): string => String((error as Error)?.message ?? error).slice(0, 2_000);

export class RepositoryOnboarding {
  private readonly entries: Entry[] = [];
  /** Repositories (key) some job is adding right now; a second job skips them. */
  private readonly inFlight = new Set<string>();
  private clones = 0;
  private readonly waiting: Array<() => void> = [];
  /** The host repository each project folder's remote names, so a re-run does not ask Git for every project again. */
  private readonly remotes = new Map<string, { path: string; checkedAt: number; host?: string; repository?: string }>();
  /** Whether a repository had a `.aiws.yml` at its last pushedAt. */
  private readonly markers = new Map<string, { pushedAt?: string; found: boolean }>();
  /** Discovered repositories whose onboarding failed, with their pushedAt then: tried again only after a new push. */
  private readonly failures = new Map<string, string | undefined>();
  private scanning: Promise<{ scan: DiscoveryScan; job: OnboardingJob | null }> | undefined;
  private lastScan: DiscoveryScan | undefined;
  private discoveryKey = '';
  private nextScanAt = 0;
  private started = false;

  constructor(private readonly ctx: ControlContext, private readonly hosts: CodeHosts, private readonly deps: OnboardingDependencies) {}

  /**
   * Starts onboarding `repositories` of `host`: names the host lists (owner/name), or `{url, repository?}` entries.
   * `defaults` are project fields every new project gets (a repository's `.aiws.yml` may only narrow them); `connect` connects
   * each project to the host (true, or the host's connect options); `concurrency` clones at once (1 to 8, default 3).
   */
  async start(input: unknown, options: OnboardingOptions = {}): Promise<OnboardingJob> {
    const value = jsonObject(input);
    assertKnown(value, ['host', 'repositories', 'defaults', 'connect', 'concurrency'], 'onboarding');
    const host = this.host(value.host);
    if (!Array.isArray(value.repositories) || !value.repositories.length || value.repositories.length > MAX_ONBOARDING_REPOSITORIES) throw new ControlError(`repositories must list 1 to ${MAX_ONBOARDING_REPOSITORIES} repositories.`);
    const defaults = onboardingDefaults(value.defaults);
    this.deps.checkFields(defaults);
    const connect = value.connect === undefined || value.connect === false ? undefined : value.connect === true ? {} : jsonObject(value.connect, 'connect');
    if (connect && !host.connections) throw new ControlError(`${host.name} cannot connect projects.`, 409);
    const concurrency = value.concurrency ?? ONBOARDING_CONCURRENCY.default;
    if (!Number.isInteger(concurrency) || (concurrency as number) < 1 || (concurrency as number) > ONBOARDING_CONCURRENCY.max) throw new ControlError(`concurrency must be 1 to ${ONBOARDING_CONCURRENCY.max}.`);
    let listing: Promise<CodeHostRepository[]> | undefined;
    const items: Array<{ item: OnboardingItem; pushedAt?: string }> = [];
    for (const entry of value.repositories) {
      if (typeof entry === 'string' && !entry.includes('://')) {
        listing ??= this.deps.repositories(host.id);
        const found = (await listing).find((repository) => lower(repository.repository) === lower(entry.trim()));
        items.push({ item: found ? { repository: found.repository, url: found.url, status: 'queued' } : { repository: entry.slice(0, 300), url: '', status: 'failed', message: `${host.name} does not list ${entry.slice(0, 300)} for this service.` } });
        continue;
      }
      const object = typeof entry === 'string' ? { url: entry } : jsonObject(entry, 'repositories[]');
      if (typeof object.url !== 'string' || !object.url.trim() || object.url.length > 2_048) throw new ControlError('Each repository needs a url.');
      const url = object.url.trim(), named = host.repositories?.fromRemote(url) ?? (typeof object.repository === 'string' ? object.repository.slice(0, 300) : url);
      items.push({ item: { repository: named, url, status: 'queued' } });
    }
    return this.enqueue(host, items, { source: 'request', defaults, ...(connect ? { connect } : {}), concurrency: concurrency as number, assignTeam: options.assignTeam, teamId: options.teamId });
  }

  /** Stops a job: repositories still queued are not onboarded; the ones being cloned finish. */
  cancel(jobId: string): OnboardingJob {
    const entry = this.entry(jobId);
    if (entry.job.status === 'running') {
      entry.cancelled = true;
      for (const item of entry.job.items) if (item.status === 'queued') item.status = 'cancelled';
    }
    return this.view(entry);
  }
  job(jobId: string): OnboardingJob { return this.view(this.entry(jobId)); }
  overview(): OnboardingOverview {
    const settings = this.ctx.state.settings.repositoryDiscovery;
    return { jobs: this.entries.map((entry) => this.view(entry)),
      discovery: { settings: settings ? structuredClone(settings) : null, scanning: !!this.scanning, ...(settings && this.nextScanAt ? { nextScanAt: new Date(this.nextScanAt).toISOString() } : {}), ...(this.lastScan ? { lastScan: { ...this.lastScan } } : {}) } };
  }

  /** Scans for repositories that opted in now; a scan already running is shared. */
  scan(): Promise<{ scan: DiscoveryScan; job: OnboardingJob | null }> {
    if (!this.ctx.state.settings.repositoryDiscovery) return Promise.reject(new ControlError('Repository discovery is off. Turn it on first (settings repositoryDiscovery).', 409));
    this.scanning ??= this.runScan().finally(() => { this.scanning = undefined; });
    return this.scanning;
  }
  /** Scans every `intervalMinutes` while discovery is on; a change of its settings scans at once. */
  tick(current: number): void {
    const settings = this.ctx.state.settings.repositoryDiscovery, first = !this.started; this.started = true;
    if (!settings) { this.discoveryKey = ''; this.nextScanAt = 0; return; }
    const key = JSON.stringify(settings);
    if (key !== this.discoveryKey) { this.discoveryKey = key; this.nextScanAt = first ? current + FIRST_SCAN_DELAY : current; }
    if (this.scanning || this.ctx.closing || current < this.nextScanAt) return;
    this.nextScanAt = current + settings.intervalMinutes * 60_000;
    this.ctx.background(this.scan().catch(() => undefined));
  }

  private async runScan(): Promise<{ scan: DiscoveryScan; job: OnboardingJob | null }> {
    const settings = this.ctx.state.settings.repositoryDiscovery!, at = now();
    try {
      const host = this.host(settings.host);
      this.hosts.requireEnabled(host);
      const listing = await this.deps.repositories(host.id), known = await this.known(host);
      const open = listing.filter((repository) => !repository.archived).map((repository) => ({ repository, key: this.key(host, repository.url) }))
        .filter((entry): entry is { repository: CodeHostRepository; key: string } => !!entry.key && !known.has(entry.key) && !this.inFlight.has(entry.key) && !(this.failures.has(entry.key) && this.failures.get(entry.key) === entry.repository.pushedAt));
      const matched: Array<{ repository: CodeHostRepository; key: string }> = [];
      let checked = 0, unreadable = 0;
      await mapLimit(open, 4, async (entry) => {
        if (settings.topic && entry.repository.topics?.includes(settings.topic)) { matched.push(entry); return; }
        const read = host.repositories?.file;
        if (!read) return;
        const marker = this.markers.get(entry.key);
        if (marker && entry.repository.pushedAt && marker.pushedAt === entry.repository.pushedAt) { if (marker.found) matched.push(entry); return; }
        if (checked >= MAX_FILE_READS) return;
        checked++;
        let text: string | null;
        try { text = await read.call(host.repositories, entry.repository.repository, AIWS_FILE); } catch { unreadable++; return; }
        this.markers.set(entry.key, { ...(entry.repository.pushedAt ? { pushedAt: entry.repository.pushedAt } : {}), found: typeof text === 'string' });
        if (typeof text === 'string') matched.push(entry);
      });
      matched.sort((a, b) => a.repository.repository.localeCompare(b.repository.repository));
      const job = matched.length ? this.enqueue(host, matched.map(({ repository }) => ({ item: { repository: repository.repository, url: repository.url, status: 'queued' as const }, ...(repository.pushedAt ? { pushedAt: repository.pushedAt } : {}) })),
        { source: 'discovery', defaults: {}, ...(settings.connect ? { connect: {} } : {}), concurrency: ONBOARDING_CONCURRENCY.default }) : null;
      this.lastScan = { at, listed: listing.length, checked, matched: matched.length, ...(job ? { jobId: job.id } : {}), ...(unreadable ? { error: `${unreadable} repositories could not be read; they are tried again on the next scan.` } : {}) };
      return { scan: { ...this.lastScan }, job };
    } catch (error) {
      this.lastScan = { at, listed: 0, checked: 0, matched: 0, error: message(error) };
      this.ctx.event(null, null, 'onboarding.error', `Repository discovery: ${message(error)}`);
      throw error;
    }
  }

  private host(id: unknown): CodeHostProvider {
    const host = typeof id === 'string' ? this.hosts.get(id) : undefined;
    if (!host) throw new ControlError(typeof id === 'string' ? `Unknown code host ${id.slice(0, 50)}.` : 'host must name a code host.', typeof id === 'string' ? 404 : 400);
    if (!host.repositories?.list) throw new ControlError(`${host.name} cannot list repositories.`, 409);
    return host;
  }
  private entry(jobId: string): Entry {
    const entry = this.entries.find((item) => item.job.id === jobId);
    if (!entry) throw new ControlError('Onboarding job not found.', 404);
    return entry;
  }
  /** The key of a repository on `host`: its id and the lowercase name the host gives the URL. */
  private key(host: CodeHostProvider, url: string): string | null {
    const repository = url ? host.repositories?.fromRemote(url) : null;
    return repository ? `${host.id}\n${lower(repository)}` : null;
  }

  private enqueue(host: CodeHostProvider, items: Array<{ item: OnboardingItem; pushedAt?: string }>, options: { source: OnboardingJob['source']; defaults: Record<string, unknown>; connect?: Record<string, unknown>; concurrency: number; assignTeam?: OnboardingOptions['assignTeam']; teamId?: string | undefined }): OnboardingJob {
    const keys = new Map<OnboardingItem, { key: string; pushedAt?: string }>(), seen = new Set<string>(), queued: OnboardingItem[] = [];
    for (const { item, pushedAt } of items) {
      if (item.status !== 'queued') { queued.push(item); continue; }
      const key = this.key(host, item.url);
      if (!key) { queued.push({ ...item, status: 'failed', message: `${item.url.slice(0, 300)} is not a repository of ${host.name}.` }); continue; }
      // The same repository twice in one request is onboarded once.
      if (seen.has(key)) continue;
      seen.add(key); queued.push(item); keys.set(item, { key, ...(pushedAt ? { pushedAt } : {}) });
    }
    const count = queued.length;
    const job: OnboardingJob = { id: newId('onboarding'), name: `${count} ${count === 1 ? 'repository' : 'repositories'} from ${host.name}`, host: host.id, source: options.source, status: 'running', createdAt: now(),
      concurrency: options.concurrency, connect: !!options.connect, counts: emptyCounts(), items: queued };
    const entry: Entry = { job, host, origin: this.deps.audit.origin(), defaults: options.defaults, ...(options.connect ? { connect: options.connect } : {}), ...(options.assignTeam ? { assignTeam: options.assignTeam, teamId: options.teamId } : {}), keys, cancelled: false };
    this.entries.unshift(entry);
    this.prune();
    this.ctx.event(null, null, 'onboarding.started', `Onboarding ${job.name}.`, { jobId: job.id, host: host.id, source: job.source });
    this.ctx.background(auditOrigin(entry.origin, () => this.run(entry)));
    return this.view(entry);
  }

  private async run(entry: Entry): Promise<void> {
    const { job, host } = entry;
    try {
      const known = await this.known(host);
      await mapLimit(job.items.filter((item) => item.status === 'queued'), job.concurrency, async (item) => {
        if (item.status !== 'queued') return;
        if (entry.cancelled || this.ctx.closing) { item.status = 'cancelled'; return; }
        await this.onboard(entry, item, known);
      });
    } catch (error) {
      for (const item of job.items) if (item.status === 'queued' || item.status === 'running') { item.status = 'failed'; item.message = message(error); }
    } finally {
      job.status = entry.cancelled ? 'cancelled' : 'done'; job.finishedAt = now();
      const counts = countItems(job.items);
      this.ctx.event(null, null, 'onboarding.done', `Onboarded ${job.name}: ${counts.created} added, ${counts.skipped} already projects, ${counts.failed} failed${counts.cancelled ? `, ${counts.cancelled} cancelled` : ''}.`, { jobId: job.id, host: host.id, counts });
    }
  }

  private async onboard(entry: Entry, item: OnboardingItem, known: Map<string, string>): Promise<void> {
    const { host, job } = entry, { key, pushedAt } = entry.keys.get(item)!;
    const existing = this.ctx.state.projects.find((project) => project.id === known.get(key));
    if (existing || this.inFlight.has(key)) {
      item.status = 'skipped';
      if (!existing) { item.message = 'Another onboarding is adding this repository.'; return; }
      Object.assign(item, { projectId: existing.id, projectName: existing.name, message: `Already the project ${existing.name}.` });
      // A re-run finishes what failed before: a project that is not connected yet is connected now.
      if (entry.connect && !existing.connection) await this.connect(entry, item, existing.id);
      return;
    }
    this.inFlight.add(key); item.status = 'running';
    const release = await this.slot(), warnings: string[] = [];
    let fileRead = false;
    try {
      const settings = this.ctx.state.settings;
      const project = await this.deps.clone({ name: shortName(item.repository), ...entry.defaults, clone: { url: item.url } }, (path) => {
        const text = readAiwsFile(path);
        if (text === null) return {};
        fileRead = true;
        const file = parseAiwsFile(text), merged = onboardingFields(entry.defaults, file.fields, settings, { teamMaxConcurrent: this.deps.teamLimit(entry.teamId) });
        warnings.push(...file.warnings, ...merged.warnings);
        return merged.fields;
      });
      Object.assign(item, { status: 'created', projectId: project.id, projectName: project.name });
      known.set(key, project.id);
      this.remotes.set(project.id, { path: project.repositoryPath, checkedAt: Date.now(), host: host.id, repository: item.repository });
      const audit = this.deps.audit;
      audit.record({ category: 'project', type: 'project.created', message: `${audit.actor().name} added project ${project.name} from ${host.name} repository ${item.repository} (${job.source === 'discovery' ? 'discovery' : 'bulk onboarding'}).`, projectId: project.id, data: { host: host.id, repository: item.repository, onboarding: job.id } });
      if (entry.assignTeam) { try { await entry.assignTeam(project.id); } catch (error) { warnings.push(`Team: ${message(error)}`); } }
      if (entry.connect) await this.connect(entry, item, project.id, warnings);
    } catch (error) {
      Object.assign(item, { status: 'failed', message: `${message(error)}${fileRead ? ` Check the repository's ${AIWS_FILE}.` : ''}` });
      if (job.source === 'discovery') this.failures.set(key, pushedAt);
    } finally {
      if (warnings.length) item.warnings = [...item.warnings ?? [], ...warnings].slice(0, 20);
      release(); this.inFlight.delete(key);
    }
  }
  /** Connects a project to the host; a failure leaves the project and becomes a warning of the item. */
  private async connect(entry: Entry, item: OnboardingItem, projectId: string, warnings: string[] = []): Promise<void> {
    try { await this.deps.connect(projectId, { host: entry.host.id, ...entry.connect }); item.connected = true; }
    catch (error) { item.connected = false; warnings.push(`${entry.host.name} connection: ${message(error)}`); }
    if (warnings.length && item.status === 'skipped') item.warnings = [...item.warnings ?? [], ...warnings].slice(0, 20);
  }

  /** The projects of `host` repositories, by repository key: their connection, else the remote of their folder. */
  private async known(host: CodeHostProvider): Promise<Map<string, string>> {
    const result = new Map<string, string>(), current = Date.now();
    await mapLimit(this.ctx.state.projects.filter((project) => !project.general), 8, async (project) => {
      if (project.connection?.host === host.id && typeof project.connection.repository === 'string') result.set(`${host.id}\n${lower(project.connection.repository)}`, project.id);
      let remote = this.remotes.get(project.id);
      if (!remote || remote.path !== project.repositoryPath || (!remote.repository && current - remote.checkedAt > REMOTE_RECHECK)) {
        const found = this.hosts.fromRemotes(await gitAsync(project.repositoryPath, ['remote', '-v'], 10_000).catch(() => ''));
        remote = { path: project.repositoryPath, checkedAt: current, ...(found ? { host: found.provider.id, repository: found.repository } : {}) };
        this.remotes.set(project.id, remote);
      }
      if (remote.host === host.id && remote.repository) result.set(`${host.id}\n${lower(remote.repository)}`, project.id);
    });
    return result;
  }

  /** Waits for one of the MAX_CLONES clone slots every job shares; the returned function frees it. */
  private async slot(): Promise<() => void> {
    if (this.clones >= MAX_CLONES) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.clones++;
    let released = false;
    return () => { if (released) return; released = true; const next = this.waiting.shift(); if (next) next(); else this.clones--; };
  }
  private prune(): void {
    for (let index = this.entries.length - 1; index >= 0 && this.entries.length > KEPT_JOBS; index--) if (this.entries[index]!.job.status !== 'running') this.entries.splice(index, 1);
  }
  private view(entry: Entry): OnboardingJob { return { ...structuredClone(entry.job), counts: countItems(entry.job.items) }; }
}

const emptyCounts = (): Record<OnboardingItemStatus, number> => Object.fromEntries(ONBOARDING_ITEM_STATUSES.map((status) => [status, 0])) as Record<OnboardingItemStatus, number>;
function countItems(items: readonly OnboardingItem[]): Record<OnboardingItemStatus, number> {
  const counts = emptyCounts();
  for (const item of items) counts[item.status]++;
  return counts;
}

/** The `.aiws.yml` at the root of a clone, or null; a link or a folder in its place is not read, so the file cannot point at a file of the server. */
function readAiwsFile(repositoryPath: string): string | null {
  const path = join(repositoryPath, AIWS_FILE);
  let stats;
  try { stats = lstatSync(path); } catch { return null; }
  if (!stats.isFile()) throw new ControlError(`${AIWS_FILE} must be a plain file.`);
  if (stats.size > MAX_AIWS_FILE) throw new ControlError(`${AIWS_FILE} is larger than ${MAX_AIWS_FILE / 1024} KiB.`);
  return readFileSync(path, 'utf8');
}

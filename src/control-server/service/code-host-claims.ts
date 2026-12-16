import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { retryAtOf, type CodeHostProvider, type CodeHosts } from '../code-hosts.js';
import { ControlError, type Project } from '../types.js';
import type { ControlStore } from '../store.js';
import { jsonObject } from '../validation.js';
import { now } from './common.js';
import type { ControlContext } from './context.js';

/** The environment variable that names this controller; without it the service generates an id once and keeps it in its data. */
export const CONTROLLER_ID_ENV = 'AIWS_CONTROLLER_ID';
const CONTROLLER_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,99}$/;
/** Store meta keys: the generated controller id, and the claims last seen per project and repository. */
const CONTROLLER_META = 'controller-id';
const META_KEY = 'code-host-claims';

/**
 * This service's controller id: AIWS_CONTROLLER_ID when set (a Kubernetes release sets it), else an id generated the
 * first time and kept in the data folder, so it survives restarts and upgrades. A copy of the data folder carries the
 * same id: give a second service made from a copy its own AIWS_CONTROLLER_ID.
 */
export function controllerId(store: Pick<ControlStore, 'getMeta' | 'setMeta'>, env: NodeJS.ProcessEnv = process.env): string {
  const configured = env[CONTROLLER_ID_ENV]?.trim();
  if (configured) {
    if (!CONTROLLER_ID.test(configured)) throw new ControlError(`${CONTROLLER_ID_ENV} must be 1-100 letters, digits or . _ : @ / - and start with a letter or digit.`);
    return configured;
  }
  const stored = store.getMeta(CONTROLLER_META);
  if (stored && CONTROLLER_ID.test(stored)) return stored;
  const name = hostname().toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 60) || 'aiws';
  const generated = `${name}-${randomBytes(4).toString('hex')}`;
  store.setMeta(CONTROLLER_META, generated);
  return generated;
}

/** Another controller claims the project's repository; this one does no work for it. */
export class RepositoryClaimed extends ControlError {
  constructor(message: string, readonly owner: string) { super(message, 409); }
}

/** A claim as this controller last read it on the host. `owner`: the claiming controller, null when none claims it. */
interface ClaimRecord { owner: string | null; checkedAt: string; error?: string }
/** A connected project's claim as clients see it (`ControlState.projectClaims`). */
export interface ProjectClaimStatus { owner: string | null; own: boolean; checkedAt: string; error?: string }
export interface CodeHostClaimsView { controller: string; projects: Record<string, ProjectClaimStatus> }

const key = (projectId: string, repository: string): string => `${projectId}\n${repository}`;

/**
 * Repository ownership between controllers: the one owner of "which controller works on a repository". When a project
 * connects, and before every sync, this controller makes sure it holds the claim of the project's repository on the code
 * host (`CodeHostProvider.claims`): it claims a repository no controller claims, and refuses one another controller
 * claims until a system administrator takes it over. A project whose repository another controller claims gets no
 * automatic sync, no polling, no webhook changes, no comments and no new runs (CodeHostSync.activeHost, the run
 * launcher). Removing the connection or the project releases the claim. Hosts without `claims` are not checked.
 */
export class RepositoryClaims {
  readonly controller: string;
  private readonly records: Record<string, ClaimRecord>;
  private written = '';
  /** `owned`: a check or takeover (`check`) made a project's repository this controller's, so the project synchronizes at once. */
  constructor(private readonly ctx: ControlContext, private readonly hosts: CodeHosts, private readonly owned: (projectId: string) => void = () => {}, env: NodeJS.ProcessEnv = process.env) {
    this.controller = controllerId(ctx.store, env);
    let stored: unknown = {};
    try { stored = JSON.parse(ctx.store.getMeta(META_KEY) ?? '{}'); } catch { /* A damaged record is read again from the host at the next sync. */ }
    this.records = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored as Record<string, ClaimRecord> : {};
  }

  /** Another controller that claims the project's repository, as last read; undefined when this one does, none does or it is not known yet. */
  holder(project: Pick<Project, 'id' | 'connection'> | undefined): string | undefined {
    const repository = project?.connection?.repository, owner = repository ? this.records[key(project.id, repository)]?.owner : undefined;
    return owner && owner !== this.controller ? owner : undefined;
  }
  /** Why the project does no work here, when another controller claims its repository. */
  refusal(project: Pick<Project, 'id' | 'connection'> | undefined): string | undefined {
    const owner = this.holder(project);
    return owner ? this.claimedMessage(project!.connection!.repository, owner) : undefined;
  }

  /**
   * Makes sure this controller holds the claim of the project's repository on its host: reads it, claims it when no
   * controller does (or replaces it with `takeOver`), and throws RepositoryClaimed when another controller holds it.
   * Returns true when this call recorded a new claim.
   */
  async ensure(project: Project, host: CodeHostProvider, options: { takeOver?: boolean } = {}): Promise<boolean> {
    const claims = host.claims, repository = project.connection?.repository;
    if (!claims || !repository || project.connection!.host !== host.id) return false;
    const id = key(project.id, repository), before = this.records[id]?.owner;
    let owner: string | null, claimed = false;
    try {
      owner = await claims.read(structuredClone(project));
      if (owner !== this.controller && (owner === null || options.takeOver)) {
        if (options.takeOver) { await claims.takeOver(structuredClone(project), this.controller); owner = await claims.read(structuredClone(project)); }
        else owner = await claims.claim(structuredClone(project), this.controller);
        claimed = owner === this.controller;
      }
      if (typeof owner !== 'string' || !owner) throw new Error('the repository has no claim after claiming it');
    } catch (error) {
      const message = (error as Error)?.message ?? String(error);
      this.records[id] = { owner: before ?? null, checkedAt: now(), error: message }; this.save();
      const failure = new ControlError(`${host.name} could not record that this controller (${this.controller}) owns ${repository}: ${message}`, error instanceof ControlError ? error.statusCode : 502);
      const retryAt = retryAtOf(error);
      throw retryAt === undefined ? failure : Object.assign(failure, { retryAt });
    }
    this.records[id] = { owner, checkedAt: now() }; this.save();
    if (owner !== before) {
      const data = { projectId: project.id, repository, controller: this.controller, owner };
      if (owner === this.controller) this.ctx.event(null, null, `${host.id}.claim`, `${options.takeOver && before ? `Took over ${repository} from controller ${before}` : `Claimed ${repository}`} for this controller (${this.controller}).`, data);
      else this.ctx.event(null, null, `${host.id}.claim.refused`, this.claimedMessage(repository, owner), data);
      this.ctx.changed({});
    }
    if (owner !== this.controller) throw new RepositoryClaimed(this.claimedMessage(repository, owner), owner);
    return claimed;
  }

  /** `POST /api/projects/:id/claim`: reads the claim again, claims the repository when no controller does, or takes it over (`takeOver`, system administrators). */
  async check(projectId: string, input: unknown): Promise<ProjectClaimStatus> {
    const { takeOver } = jsonObject(input), project = this.ctx.project(projectId), host = this.hosts.ofProject(project);
    if (takeOver !== undefined && typeof takeOver !== 'boolean') throw new ControlError('takeOver must be boolean.');
    if (!project.connection || !host) throw new ControlError('Project is not connected to a code host.', 409);
    if (!host.claims) throw new ControlError(`${host.name} does not record which controller owns a repository.`, 409);
    this.hosts.requireEnabled(host);
    const before = this.status(project)?.owner;
    await this.ensure(project, host, { takeOver: takeOver === true });
    if (before !== this.controller) this.owned(project.id);
    return this.status(project)!;
  }

  /** The project's connection changed (`after` null: it was removed or the project deleted): the claim of a repository it no longer uses is released. */
  changed(before: Project, after: Project | null): void {
    const old = before.connection;
    if (!old?.repository || (after?.connection?.host === old.host && after.connection.repository === old.repository)) return;
    const id = key(before.id, old.repository), record = this.records[id];
    if (!record) return;
    delete this.records[id]; this.save();
    const host = this.hosts.get(old.host);
    // Only a claim this controller was seen to hold is released; the host releases it only while it still names this controller.
    if (record.owner !== this.controller || !host?.claims) return;
    this.ctx.background(host.claims.release(structuredClone(before), this.controller).then(
      () => { if (!this.ctx.closing) this.ctx.event(null, null, `${host.id}.claim.released`, `Released ${old.repository}: this controller (${this.controller}) no longer works on it.`, { projectId: before.id, repository: old.repository }); },
      (error) => { if (!this.ctx.closing) this.ctx.event(null, null, `${host.id}.claim.error`, `Releasing ${old.repository} failed: ${(error as Error).message}`, { projectId: before.id, repository: old.repository }); }));
  }

  /** Every connected project's claim as last read, and this controller's id. */
  view(): CodeHostClaimsView {
    const projects: Record<string, ProjectClaimStatus> = {};
    for (const project of this.ctx.state.projects) { const status = this.status(project); if (status) projects[project.id] = status; }
    return { controller: this.controller, projects };
  }
  private status(project: Project): ProjectClaimStatus | undefined {
    const repository = project.connection?.repository, record = repository ? this.records[key(project.id, repository)] : undefined;
    return record ? { owner: record.owner, own: record.owner === this.controller, checkedAt: record.checkedAt, ...(record.error ? { error: record.error } : {}) } : undefined;
  }
  private claimedMessage(repository: string, owner: string): string {
    return `${repository} is claimed by another controller (${owner}); this controller (${this.controller}) does no work for it. A system administrator can take it over.`;
  }
  private save(): void {
    for (const id of Object.keys(this.records)) if (!this.ctx.state.projects.some((project) => id.startsWith(`${project.id}\n`))) delete this.records[id];
    const json = JSON.stringify(this.records);
    if (json !== this.written) { this.ctx.store.setMeta(META_KEY, json); this.written = json; }
  }
}

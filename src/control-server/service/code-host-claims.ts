import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { retryAtOf, type CodeHostProvider, type CodeHosts } from '../code-hosts.js';
import { ControlError, type Project } from '../types.js';
import { CONTROLLER_META, type StoredClaim } from '../db/service-tables.js';
import type { ControlStore } from '../store.js';
import { jsonObject } from '../validation.js';
import { now } from './common.js';
import type { ControlContext } from './context.js';

/** The environment variable that names this controller; without it the service generates an id once and keeps it in its data. */
export const CONTROLLER_ID_ENV = 'AIWS_CONTROLLER_ID';
const CONTROLLER_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,99}$/;
/** The environment variable that turns repository claims on or off (`on`/`off`) at every start, over the `controllerClaims` setting. */
export const CONTROLLER_CLAIMS_ENV = 'AIWS_CONTROLLER_CLAIMS';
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

/** The `controllerClaims` setting AIWS_CONTROLLER_CLAIMS asks for; undefined when it is not set. */
export function controllerClaimsFromEnv(env: NodeJS.ProcessEnv = process.env): boolean | undefined {
  const value = env[CONTROLLER_CLAIMS_ENV]?.trim().toLowerCase();
  if (!value) return undefined;
  if (value === 'on' || value === 'off') return value === 'on';
  throw new ControlError(`${CONTROLLER_CLAIMS_ENV} must be on or off.`);
}

/** Another controller claims the project's repository; this one does no work for it. */
export class RepositoryClaimed extends ControlError {
  constructor(message: string, readonly owner: string) { super(message, 409); }
}

/** A claim as this controller last read it on the host. `owner`: the claiming controller, null when none claims it. */
export interface ClaimRecord { owner: string | null; checkedAt: string; error?: string }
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
 * launcher). Until this controller has seen itself hold the claim, the project starts no runs and posts no comments
 * either (`refusal`); connecting, saving a connection, startup and every sync check it. Removing the connection or the
 * project releases the claim. Hosts without `claims` are not checked.
 *
 * Claims are opt-in (`controllerClaims`, AIWS_CONTROLLER_CLAIMS): while they are off this controller reads and writes no
 * claim, refuses nothing and works on every connected repository, as a single controller does. Turning them on checks the
 * connected projects in the background (`checkUnclaimed`).
 */
export class RepositoryClaims {
  readonly controller: string;
  private readonly records: Record<string, ClaimRecord>;
  private written = '';
  /** Claims being checked in the background (`checkInBackground`), by project and repository. */
  private readonly checking = new Map<string, Promise<void>>();
  /** `owned`: a check or takeover (`check`) made a project's repository this controller's, so the project synchronizes at once. */
  constructor(private readonly ctx: ControlContext, private readonly hosts: CodeHosts, private readonly owned: (projectId: string) => void = () => {}, env: NodeJS.ProcessEnv = process.env) {
    this.controller = controllerId(ctx.store, env);
    const configured = controllerClaimsFromEnv(env);
    if (configured !== undefined) ctx.state.settings.controllerClaims = configured;
    this.records = Object.fromEntries((ctx.store.read((tables) => tables.claims.all()) ?? []).map(({ projectId, repository, ...record }) => [key(projectId, repository), record]));
    this.written = JSON.stringify(this.records);
  }

  /** Whether this controller records and respects repository claims (the `controllerClaims` setting); off by default. */
  get on(): boolean { return this.ctx.state.settings.controllerClaims === true; }
  /** Refuses an action that needs claims (`projects claim`, a takeover) while they are off. */
  requireOn(): void { if (!this.on) throw new ControlError(`Repository claims are off on this controller. A system administrator turns them on with the controllerClaims setting or ${CONTROLLER_CLAIMS_ENV}=on.`, 409); }

  /** Another controller that claims the project's repository, as last read; undefined when this one does, none does, it is not known yet or claims are off. */
  holder(project: Pick<Project, 'id' | 'connection'> | undefined): string | undefined {
    if (!this.on) return undefined;
    const repository = project?.connection?.repository, owner = repository ? this.records[key(project.id, repository)]?.owner : undefined;
    return owner && owner !== this.controller ? owner : undefined;
  }
  /**
   * Why the project does no work here (no run starts, no comment is posted): another controller claims its repository,
   * or its host records claims and this controller has not yet seen itself hold the claim (a connection saved by PATCH or
   * create, a project connected before claims existed, a check that failed). `checkInBackground` and every sync read it.
   */
  refusal(project: Pick<Project, 'id' | 'connection'> | undefined): string | undefined {
    const repository = project?.connection?.repository, host = this.on ? this.hosts.ofProject(project) : undefined;
    if (!repository || !host?.claims) return undefined;
    const id = key(project!.id, repository), record = this.records[id];
    if (record?.owner === this.controller) return undefined;
    if (record?.owner) return this.claimedMessage(repository, record.owner);
    const fix = `sync the project or run \`aiws control projects claim ${project!.id}\``;
    if (!this.hosts.enabled(host)) return `The claim of ${repository} has not been checked: the ${host.name} plugin is turned off. Turn it on and ${fix}.`;
    if (this.checking.has(id)) return `The claim of ${repository} is being checked on ${host.name}; this controller (${this.controller}) starts no work for it until it holds the claim.`;
    return record?.error ? `The claim of ${repository} could not be checked: ${record.error.replace(/\.?\s*$/, '.')} Fix it, then ${fix}.`
      : `The repository claim of ${repository} has not been checked yet; ${fix}.`;
  }

  /**
   * Checks in the background the claims this controller has not yet seen itself hold: projects connected by PATCH or
   * create (`changed`), and at startup or when a code host registers those connected before claims existed or whose
   * last check failed, and when claims are turned on, so connected projects are claimed without a manual step. A repository
   * another controller holds is not read again here: a sync, `projects claim` or a takeover does that.
   */
  checkUnclaimed(): void { for (const project of this.ctx.state.projects) this.checkInBackground(project); }
  private checkInBackground(project: Project): void {
    const repository = project.connection?.repository, host = this.on ? this.hosts.ofProject(project) : undefined;
    if (!repository || !host?.claims || !this.hosts.enabled(host) || this.ctx.closing) return;
    const id = key(project.id, repository), owner = this.records[id]?.owner;
    if (owner || this.checking.has(id)) return;
    const work = this.ensure(structuredClone(project), host).then(() => {}, (error) => {
      if (error instanceof RepositoryClaimed || this.ctx.closing) return;
      this.ctx.event(null, null, `${host.id}.claim.error`, `Checking the claim of ${repository} failed: ${(error as Error).message}`, { projectId: project.id, repository }); this.ctx.changed({});
    }).finally(() => this.checking.delete(id));
    this.checking.set(id, work); this.ctx.background(work);
  }

  /**
   * Makes sure this controller holds the claim of the project's repository on its host: reads it, claims it when no
   * controller does (or replaces it with `takeOver`), and throws RepositoryClaimed when another controller holds it.
   * Returns true when this call recorded a new claim. Does nothing while claims are off.
   */
  async ensure(project: Project, host: CodeHostProvider, options: { takeOver?: boolean } = {}): Promise<boolean> {
    const claims = this.on ? host.claims : undefined, repository = project.connection?.repository;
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
    this.requireOn();
    this.hosts.requireEnabled(host);
    const before = this.status(project)?.owner;
    await this.ensure(project, host, { takeOver: takeOver === true });
    if (before !== this.controller) this.owned(project.id);
    return this.status(project)!;
  }

  /**
   * The project's connection changed (`before` null: a project created with one; `after` null: it was removed or the
   * project deleted): the claim of a repository it no longer uses is released, and a new one is checked in the background.
   * While claims are off nothing is read or released; the record of the old repository is dropped.
   */
  changed(before: Project | null, after: Project | null): void {
    if (after) this.checkInBackground(after);
    const old = before?.connection;
    if (!before || !old?.repository || (after?.connection?.host === old.host && after.connection.repository === old.repository)) return;
    const id = key(before.id, old.repository), record = this.records[id];
    if (!record) return;
    delete this.records[id]; this.save();
    const host = this.hosts.get(old.host);
    // Only a claim this controller was seen to hold is released; the host releases it only while it still names this controller.
    if (record.owner !== this.controller || !host?.claims || !this.on) return;
    this.ctx.background(host.claims.release(structuredClone(before), this.controller).then(
      () => { if (!this.ctx.closing) this.ctx.event(null, null, `${host.id}.claim.released`, `Released ${old.repository}: this controller (${this.controller}) no longer works on it.`, { projectId: before.id, repository: old.repository }); },
      (error) => { if (!this.ctx.closing) this.ctx.event(null, null, `${host.id}.claim.error`, `Releasing ${old.repository} failed: ${(error as Error).message}`, { projectId: before.id, repository: old.repository }); }));
  }

  /** Every connected project's claim as last read (none while claims are off), and this controller's id. */
  view(): CodeHostClaimsView {
    const projects: Record<string, ProjectClaimStatus> = {};
    if (this.on) for (const project of this.ctx.state.projects) { const status = this.status(project); if (status) projects[project.id] = status; }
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
    if (json === this.written) return;
    const claims = Object.entries(this.records).map(([id, record]): StoredClaim => { const split = id.indexOf('\n'); return { projectId: id.slice(0, split), repository: id.slice(split + 1), ...record }; });
    this.ctx.store.update((tables) => tables.claims.replace(claims));
    this.written = json;
  }
}

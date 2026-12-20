import { join } from 'node:path';
import { SecretBox } from '../../shared/core/secret-box.js';
import { aiProviders } from '../ai-providers/index.js';
import type { RunCredentials } from '../execution-backends/types.js';
import { addTokens, NO_TOKENS, TOKEN_KEYS } from '../run-usage.js';
import { ControlError, type ControlState, type CredentialSource, type Project, type TokenCounts } from '../types.js';
import { jsonObject } from '../validation.js';
import { actorOf, SIGN_IN_SECRET_ENV, type Principal } from './authentication.js';
import { PROXY_SECRET_ENV } from '../http/request.js';
import type { AuthStore, Team, TeamCredential, TeamRole } from './store.js';
import type { WorkRecords } from '../work-records.js';

/**
 * Provider credentials per team: the one owner of which API keys a run of a project gets. A team admin stores the
 * team's own keys (write-only: a list shows only which variables are set and their last characters); they are sealed
 * at rest with AES-256-GCM (shared/core/secret-box.ts), bound to the team and the variable, in auth.json. A run of a
 * project gets, for each provider, the keys of the team that owns the project; for a provider the team has none for,
 * the installation's (the service's environment, or a Kubernetes worker's provider Secret) unless a system
 * administrator turned that off for the team. The variable names come from each provider's `credentialEnv`. A run
 * never gets a variable outside these, and never another team's value. Single-user mode has no teams: every run gets
 * the installation's credentials, as before.
 */

/** A value to derive the key from (32 characters or more); without it the key is a random one in CREDENTIALS_KEY_FILE. */
export const CREDENTIALS_KEY_ENV = 'AIWS_CONTROL_CREDENTIALS_KEY';
export const CREDENTIALS_KEY_FILE = 'provider-credentials.key';
/** Environment variables that hold the service's own secrets: redacted from the journal and never passed to agents. */
export const SERVICE_SECRET_ENV: readonly string[] = [...SIGN_IN_SECRET_ENV, CREDENTIALS_KEY_ENV, PROXY_SECRET_ENV];
const MAX_VALUE = 4_096, HINT_MIN = 12, DAY_MS = 24 * 60 * 60 * 1000, MAX_DAYS = 366, DEFAULT_DAYS = 30;

/** Resolves every provider's credentials from a team's values: the team's own, else the installation's when allowed. */
function resolveCredentials(values: Readonly<Record<string, string>>, installation: boolean, teamId?: string): RunCredentials {
  const team: Record<string, string> = {}, fallback = new Set<string>(), sources: Record<string, CredentialSource> = {};
  for (const provider of aiProviders.list()) {
    // A provider with several variables (GEMINI_API_KEY, GOOGLE_API_KEY) takes all of them from one source, so an installation key never wins over the team's.
    const own = provider.credentialEnv.filter((name) => values[name] !== undefined);
    if (own.length) { for (const name of own) team[name] = values[name]!; sources[provider.id] = 'team'; }
    else if (installation && provider.credentialEnv.length) { for (const name of provider.credentialEnv) fallback.add(name); sources[provider.id] = 'installation'; }
    else sources[provider.id] = 'none';
  }
  return { ...(teamId ? { teamId } : {}), team, installation: [...fallback].filter((name) => !Object.hasOwn(team, name)), sources };
}
/** What a run gets without teams (single-user mode): the installation's credentials of every provider. */
export const installationCredentials = (): RunCredentials => resolveCredentials({}, true);

/**
 * Puts a turn's provider credentials into the environment of its process, which starts as the service's own: every
 * other provider credential variable and the service's secrets are removed first.
 */
export function applyCredentials(env: NodeJS.ProcessEnv, credentials: RunCredentials, installation: NodeJS.ProcessEnv = process.env): void {
  for (const name of [...aiProviders.credentialEnv(), ...SERVICE_SECRET_ENV]) delete env[name];
  for (const name of credentials.installation) if (installation[name]) env[name] = installation[name];
  Object.assign(env, credentials.team);
}

/** What provider credential management needs to know about teams and roles; auth/directory.ts provides it. */
export interface CredentialRoles {
  isSystemAdmin(principal: Principal): boolean;
  roleIn(principal: Principal, teamId: string): TeamRole | undefined;
  findTeam(reference: string): Team;
  teamOf(project: Project): string;
}
export interface ProviderCredentialsDependencies {
  /** The data directory: the key file is kept there unless CREDENTIALS_KEY_ENV is set. */
  directory: string;
  audit(type: string, message: string, data?: Record<string, unknown>): void;
  /** The live control state: runs, tasks and projects for usage reports. */
  state(): Pick<ControlState, 'projects' | 'generalWorkspace'>;
  /** Runs and their tasks (work-records.ts). */
  records(): Pick<WorkRecords, 'runs' | 'tasks'>;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}
/** One variable as the team's list shows it: whether it is set, never its value. */
export interface CredentialVariableView { name: string; set: boolean; hint?: string; updatedAt?: string; updatedBy?: string | null }
export interface TeamCredentialsView {
  teamId: string; teamName: string;
  /** Whether runs may use the installation's credentials for providers the team has none for. */
  installationCredentials: boolean;
  /** Each provider with its variables, and where its runs take their credentials from now. */
  providers: { id: string; name: string; source: CredentialSource; variables: CredentialVariableView[] }[];
}
type UsageTotals = TokenCounts & { runs: number; costUsd: number | null };
/** A team's runs and their tokens and reported cost, by provider and by credential source. */
export interface TeamUsageView { teamId: string; teamName: string; days: number; since: string; providers: (UsageTotals & { provider: string; source: CredentialSource })[]; total: UsageTotals }

export class ProviderCredentials {
  private readonly box: SecretBox;
  /** Opened values by sealed value, so redacting every output line does not decrypt every key again. */
  private readonly opened = new Map<string, string>();
  private readonly now: () => number;

  constructor(private readonly store: AuthStore, private readonly roles: CredentialRoles, private readonly deps: ProviderCredentialsDependencies) {
    this.now = deps.now ?? Date.now;
    const secret = (deps.env ?? process.env)[CREDENTIALS_KEY_ENV]?.trim();
    if (secret !== undefined && secret !== '' && secret.length < 32) throw new ControlError(`${CREDENTIALS_KEY_ENV} must be at least 32 characters long.`);
    this.box = SecretBox.fromKeyFile(join(deps.directory, CREDENTIALS_KEY_FILE), secret || undefined);
  }

  /** The provider credentials of a run of `project`: its team's own, else the installation's where the team allows them. */
  forProject(project: Project): RunCredentials {
    const teamId = this.roles.teamOf(project), team = this.store.teams.find((item) => item.id === teamId);
    const values = Object.fromEntries((team?.credentials ?? []).map((credential) => [credential.name, this.open(team!, credential)]));
    return resolveCredentials(values, team?.installationCredentials !== false, teamId);
  }
  /** Every team's credential values, for redaction (Journal). */
  secrets(): string[] {
    return this.store.teams.flatMap((team) => (team.credentials ?? []).flatMap((credential) => { try { return [this.open(team, credential)]; } catch { return []; } }));
  }

  /** The team's credential variables and their sources; for the team's admins. */
  view(principal: Principal, teamReference: string): TeamCredentialsView {
    const team = this.adminTeam(principal, teamReference), credentials = team.credentials ?? [];
    const sources = resolveCredentials(Object.fromEntries(credentials.map((credential) => [credential.name, ''])), team.installationCredentials !== false).sources;
    return { teamId: team.id, teamName: team.name, installationCredentials: team.installationCredentials !== false,
      providers: aiProviders.list().filter((provider) => provider.credentialEnv.length).map((provider) => ({ id: provider.id, name: provider.name, source: sources[provider.id] ?? 'none',
        variables: provider.credentialEnv.map((name) => {
          const credential = credentials.find((item) => item.name === name);
          return credential ? { name, set: true, ...(credential.hint ? { hint: `…${credential.hint}` } : {}), updatedAt: credential.updatedAt, updatedBy: credential.updatedBy } : { name, set: false };
        }) })) };
  }
  /** Stores (or replaces) the team's value of a provider credential variable; `input.value` is never returned. */
  async set(principal: Principal, teamReference: string, name: string, input: unknown): Promise<TeamCredentialsView> {
    const team = this.adminTeam(principal, teamReference), providers = this.providersOf(name), raw = jsonObject(input).value;
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value || value.length > MAX_VALUE) throw new ControlError(`value must be the credential, 1 to ${MAX_VALUE} characters.`);
    if (/[\u0000-\u001f\u007f]/.test(value)) throw new ControlError('value must be one line without control characters.');
    const actor = actorOf(principal), replaced = team.credentials?.some((item) => item.name === name);
    const credential: TeamCredential = { name, value: this.box.seal(value, sealContext(team, name)), hint: value.length >= HINT_MIN ? value.slice(-4) : '', updatedBy: actor.data.by ?? actor.data.via ?? null, updatedAt: new Date(this.now()).toISOString() };
    await this.store.update(() => {
      for (const old of team.credentials ?? []) if (old.name === name) this.opened.delete(old.value);
      team.credentials = [...(team.credentials ?? []).filter((item) => item.name !== name), credential];
      team.updatedAt = credential.updatedAt;
    });
    this.deps.audit('team.credential.set', `${actor.name} ${replaced ? 'replaced' : 'set'} ${name} (${providers.map((provider) => provider.name).join(', ')}) of team ${team.name}.`, { teamId: team.id, name, providers: providers.map((provider) => provider.id), replaced: Boolean(replaced), ...actor.data });
    return this.view(principal, team.id);
  }
  /** Removes the team's value of a variable: its runs then use the installation's credentials again, if allowed. */
  async remove(principal: Principal, teamReference: string, name: string): Promise<TeamCredentialsView> {
    const team = this.adminTeam(principal, teamReference), providers = this.providersOf(name);
    const credential = team.credentials?.find((item) => item.name === name);
    if (!credential) throw new ControlError(`Team ${team.name} has no ${name}.`, 404);
    await this.store.update(() => {
      this.opened.delete(credential.value);
      team.credentials = team.credentials!.filter((item) => item !== credential);
      if (!team.credentials.length) delete team.credentials;
      team.updatedAt = new Date(this.now()).toISOString();
    });
    const actor = actorOf(principal);
    this.deps.audit('team.credential.removed', `${actor.name} removed ${name} (${providers.map((provider) => provider.name).join(', ')}) of team ${team.name}.`, { teamId: team.id, name, providers: providers.map((provider) => provider.id), ...actor.data });
    return this.view(principal, team.id);
  }
  /** Lets the team's runs use the installation's credentials, or stops it (`installationCredentials`); system administrators only, since those keys are the installation's. */
  async setPolicy(principal: Principal, teamReference: string, input: unknown): Promise<TeamCredentialsView> {
    const team = this.roles.findTeam(teamReference), allowed = jsonObject(input).installationCredentials;
    if (!this.roles.isSystemAdmin(principal)) throw new ControlError('Only a system administrator may decide whether a team uses the installation\'s provider credentials.', 403);
    if (typeof allowed !== 'boolean') throw new ControlError('installationCredentials must be true or false.');
    if ((team.installationCredentials !== false) !== allowed) {
      await this.store.update(() => { if (allowed) delete team.installationCredentials; else team.installationCredentials = false; team.updatedAt = new Date(this.now()).toISOString(); });
      const actor = actorOf(principal);
      this.deps.audit('team.credential.policy', `${actor.name} ${allowed ? 'allowed' : 'stopped'} the use of the installation's provider credentials for team ${team.name}.`, { teamId: team.id, installationCredentials: allowed, ...actor.data });
    }
    return this.view(principal, team.id);
  }

  /**
   * The runs of the team's projects in the last `days` (default 30), with their tokens and reported cost by provider and
   * credential source. A run counts for the team whose credentials it used; runs from before teams had credentials
   * count for the team that owns their project now, with the installation's.
   */
  usage(principal: Principal, teamReference: string, days: unknown): TeamUsageView {
    const team = this.adminTeam(principal, teamReference);
    const count = days === undefined || days === null || days === '' ? DEFAULT_DAYS : Number(days);
    if (!Number.isInteger(count) || count < 1 || count > MAX_DAYS) throw new ControlError(`days must be a whole number from 1 to ${MAX_DAYS}.`);
    const since = new Date(this.now() - count * DAY_MS).toISOString(), state = this.deps.state();
    const projects = new Map([...state.projects, ...(state.generalWorkspace ? [state.generalWorkspace] : [])].map((project) => [project.id, project]));
    const records = this.deps.records(), runs = records.runs({ startedSince: since });
    const taskProjects = new Map(records.tasks({ ids: [...new Set(runs.map((run) => run.taskId))] }).map((task) => [task.id, task.projectId]));
    const rows = new Map<string, UsageTotals & { provider: string; source: CredentialSource }>(), total = emptyTotals();
    for (const run of runs) {
      const project = projects.get(taskProjects.get(run.taskId) ?? '');
      const teamId = run.credentialSource?.teamId ?? (project ? this.roles.teamOf(project) : undefined);
      if (teamId !== team.id) continue;
      const source = run.credentialSource?.source ?? 'installation', key = `${run.provider}\n${source}`;
      const row = rows.get(key) ?? { provider: run.provider, source, ...emptyTotals() };
      rows.set(key, row);
      for (const totals of [row, total]) addRun(totals, run.usage);
    }
    return { teamId: team.id, teamName: team.name, days: count, since, providers: [...rows.values()].sort((a, b) => b.totalTokens - a.totalTokens || a.provider.localeCompare(b.provider)), total };
  }

  private adminTeam(principal: Principal, reference: string): Team {
    const team = this.roles.findTeam(reference);
    if (this.roles.roleIn(principal, team.id) !== 'admin') throw new ControlError(`Only an admin of team ${team.name} may manage its provider credentials.`, 403);
    return team;
  }
  /** The providers that read a variable; 400 for a name no provider declares. */
  private providersOf(name: string): { id: string; name: string }[] {
    const providers = aiProviders.list().filter((provider) => provider.credentialEnv.includes(name));
    if (!providers.length) throw new ControlError(`${name} is not a provider credential. Use one of ${aiProviders.credentialEnv().join(', ')}.`, 400);
    return providers;
  }
  private open(team: Team, credential: TeamCredential): string {
    const known = this.opened.get(credential.value);
    if (known !== undefined) return known;
    let value: string;
    try { value = this.box.open(credential.value, sealContext(team, credential.name)); }
    catch { throw new ControlError(`The provider credentials of team ${team.name} cannot be decrypted: the key changed (${CREDENTIALS_KEY_ENV} or ${CREDENTIALS_KEY_FILE}). Set them again.`, 409); }
    this.opened.set(credential.value, value);
    return value;
  }
}

/** A sealed value opens only for the team and variable it was stored for. */
const sealContext = (team: Pick<Team, 'id'>, name: string): string => `aiws-team-credential\n${team.id}\n${name}`;
const emptyTotals = (): UsageTotals => ({ runs: 0, ...NO_TOKENS, costUsd: null });
function addRun(totals: UsageTotals, usage: (TokenCounts & { costUsd: number | null }) | undefined): void {
  totals.runs++;
  if (!usage) return;
  const sum = addTokens(totals, usage);
  for (const key of TOKEN_KEYS) totals[key] = sum[key];
  if (usage.costUsd !== null) totals.costUsd = (totals.costUsd ?? 0) + usage.costUsd;
}

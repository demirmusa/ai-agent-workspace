import type { CodeHostInfo } from '../code-hosts.js';
import type { CodeHostClaimsView } from './code-host-claims.js';
import { aiProviders } from '../ai-providers/index.js';
import { effectiveProviderSettings } from '../provider-settings.js';
import { executionBackends, type RuntimeHandle } from '../execution-backends/index.js';
import type { StateChange } from '../state-changes.js';
import type { StoreJournal } from '../store-journal.js';
import type { ControlState, Project, ProjectTeam, Run, TaskOrganization } from '../types.js';
import { activeMs, activeTimeRunning, runEnded } from './common.js';

const aiProviderInfo = aiProviders.info();

export interface StateViewSources {
  handles: ReadonlyMap<string, RuntimeHandle>;
  planningAgents: ReadonlySet<string>;
  organizations: ReadonlyMap<string, TaskOrganization>;
  draining: () => boolean;
  /** Registered code hosts and whether their plugin is on; the interface hides a host's sync controls while it is off. */
  codeHosts: () => CodeHostInfo[];
  /** The team that owns a project and its limit; undefined without sign-in. */
  projectTeam: (project: Project) => ProjectTeam | undefined;
  /** This controller's id and the repository claims of the connected projects. */
  claims: () => CodeHostClaimsView;
  /** The journal's newest page and each task's summary (store-journal.ts). */
  journal: Pick<StoreJournal, 'newest' | 'summary'>;
}

/** Whether each agent profile can take work now, and the run or planning request that holds it. */
export function agentAvailability(state: ControlState, sources: Pick<StateViewSources, 'handles' | 'planningAgents'>): NonNullable<ControlState['agentAvailability']> {
  const busyAgents = new Map<string, Run>();
  for (const run of state.runs) { const agentId = run.executionSnapshot?.agent?.id; if (agentId && !busyAgents.has(agentId) && (!runEnded(run) || sources.handles.has(run.id))) busyAgents.set(agentId, run); }
  return Object.fromEntries(state.agents.map((agent) => {
    const run = busyAgents.get(agent.id), planning = sources.planningAgents.has(agent.id);
    return [agent.id, { available: agent.enabled && !run && !planning, runId: run?.id ?? null, status: !agent.enabled ? 'disabled' : run?.status ?? (planning ? 'planning' : 'available') }];
  }));
}

/** `projectTeams` of the view: each project's team, or nothing without sign-in. */
function projectTeams(projects: readonly Project[], team: StateViewSources['projectTeam']): Pick<ControlState, 'projectTeams'> {
  const entries = projects.flatMap((project) => { const value = team(project); return value ? [[project.id, value] as const] : []; });
  return entries.length ? { projectTeams: Object.fromEntries(entries) } : {};
}

/** Records whose view changes with time alone, the active time of a running run; every broadcast compares them. */
export function timedRecords(state: ControlState): StateChange { return { runs: state.runs.filter(activeTimeRunning) }; }

/**
 * A JSON-ready view sharing objects with the live state: serialize it at once.
 * Terminal replays are never part of the state; they stream separately. Each task carries its journal summary
 * (`journal`); with `includeJournal`, the view carries the newest page of the journal (`events`, `messages`).
 */
export function stateView(state: ControlState, sources: StateViewSources, includeJournal = true): ControlState {
  const current = Date.now();
  const runs = state.runs.map(({ terminalOutput: _output, ...run }) => ({ ...run, activeMs: activeMs(run, current) }));
  const tasks = state.tasks.map((task) => { const journal = sources.journal.summary(task.id); return journal ? { ...task, journal } : task; });
  // Project terminals are listed per project (GET /api/projects/:id/terminals), not as part of the state.
  const { terminals: _terminals, ...rest } = state, claims = sources.claims();
  return { ...rest, ...(includeJournal ? sources.journal.newest() : {}), tasks, runs, agentAvailability: agentAvailability(state, sources),
    resolvedProviderSettings: Object.fromEntries([...state.projects, ...(state.generalWorkspace ? [state.generalWorkspace] : [])].filter((project) => project.providerSettings).map((project) => [project.id, effectiveProviderSettings(state.settings, project)])),
    ...projectTeams([...state.projects, ...(state.generalWorkspace ? [state.generalWorkspace] : [])], sources.projectTeam),
    controllerId: claims.controller, projectClaims: claims.projects, organizations: Object.fromEntries(sources.organizations), aiProviders: aiProviderInfo, executionBackends: executionBackends.info(), codeHosts: sources.codeHosts(),
    systemStatus: state.settings.systemEnabled ? 'running' : sources.draining() ? 'draining' : 'stopped' } as ControlState;
}

'use strict';
// Lookups derived from the state: projects, tasks, runs, providers and agents.
// The general workspace opens like a project, but is listed under Agents instead of among the projects.
const project = () => state.projects.find(item => item.id === projectId) || (projectId && state.generalWorkspace?.id === projectId ? state.generalWorkspace : undefined);
/** Code hosts come from plugins (state.codeHosts): the ones that connect projects and whose plugin is on, in registration order. */
const connectionHosts = () => (state.codeHosts || []).filter(host => host.enabled && host.capabilities.includes('connections'));
/** Hosts that list the repositories their identity reaches, for the clone picker of the new project dialog. */
const repositoryListHosts = () => (state.codeHosts || []).filter(host => host.listsRepositories);
/** Their sync, work items and project connections show only while a plugin that connects projects is on. */
const codeHostEnabled = () => !state.codeHosts || connectionHosts().length > 0;
/** A project's code host connection as the interface may use it: none while the plugin of its host is off. */
const projectConnection = item => { const host = state.codeHosts?.find(entry => entry.id === item?.connection?.host); return item?.connection && (!state.codeHosts || host?.enabled) ? item.connection : undefined; };
/** The code host a project works with: the host of its connection, else the first enabled host that connects projects. */
const projectCodeHost = item => state.codeHosts?.find(host => host.id === projectConnection(item)?.host) || connectionHosts()[0];
/** The host name texts show: a connected project's host, else every enabled host that connects projects ("GitHub", "GitHub / Forge"). */
const codeHostName = item => { const id = projectConnection(item)?.host; return id ? projectCodeHost(item)?.name || id : connectionHosts().map(host => host.name).join(' / '); };
/** What the project's host calls a work item, such as "issue". */
const workItemNoun = item => projectCodeHost(item)?.workItemNoun || globalThis.AIWSI18n.text('iş kaydı');
/** What a linked work item is called in a project, such as "GitHub issue". */
const remoteWorkItemLabel = item => [projectCodeHost(item)?.name, workItemNoun(item)].filter(Boolean).join(' ');
/** The hosts that open pull requests ("GitHub"): the ones that are on, else all, since pull request delivery does not depend on the plugin switch. */
const pullRequestHostName = () => { const hosts = (state.codeHosts || []).filter(host => host.capabilities.includes('pullRequests')), on = hosts.filter(host => host.enabled); return (on.length ? on : hosts).map(host => host.name).join(' / ') || globalThis.AIWSI18n.text('kod barındırıcı'); };
/** An execution backend as the state describes it (state.executionBackends): its id, name and capabilities; the active one by default. */
const executionBackend = (mode = state.settings?.executionMode) => (state.executionBackends || []).find(backend => backend.id === mode);
/** The bounds of a limit on concurrent agents (global, team or project) as input attributes: the execution backend's highest limit. */
const concurrencyLimitAttrs = (mode = state.settings?.executionMode) => { const bound = executionBackend(mode)?.capabilities.maxConcurrent; return `min="1" step="1"${bound ? ` max="${bound}"` : ''}`; };
/** Whether a backend runs each agent as a worker the service can list (Kubernetes: a Job and its pod). */
const listsWorkers = mode => Boolean(executionBackend(mode)?.capabilities.workloads);
/** The execution modes whose workers the service refused to report (409): the Workers screen stays hidden for them. */
const workersRefused = new Set();
/** The Workers screen is for system administrators while the active execution backend lists its workers. */
const workersScreenAvailable = () => { const mode = state.settings?.executionMode; return canAdministerService() && listsWorkers(mode) && !workersRefused.has(mode); };
/** The team that owns a project, with its agent limit (state.projectTeams); none without sign-in. */
const projectTeam = item => state.projectTeams?.[item?.id];
const isGeneralProject = id => Boolean(id) && state.generalWorkspace?.id === id;
const projectName = item => item?.general ? globalThis.AIWSI18n.text(item.name) : item?.name || '';
const task = () => state.tasks.find(item => item.id === selectedTaskId);
/** The project or general workspace a task belongs to. */
const taskProject = item => state.projects.find(value => value.id === item?.projectId) || (isGeneralProject(item?.projectId) ? state.generalWorkspace : undefined);
// Derived lookups are rebuilt once per received state instead of once per card.
let stateVersion=0,journalVersion=0;
const derivedCache=new Map();
function derived(key,version,compute){const entry=derivedCache.get(key);if(entry&&entry.version===version)return entry.value;const value=compute();derivedCache.set(key,{version,value});return value;}
function groupByTask(items){const groups=new Map();for(const item of items){if(!item.taskId)continue;let list=groups.get(item.taskId);if(!list)groups.set(item.taskId,list=[]);list.push(item);}return groups;}
const runById=runId=>derived('runs',stateVersion,()=>new Map(state.runs.map(run=>[run.id,run]))).get(runId);
const taskRuns=taskId=>derived('taskRuns',stateVersion,()=>groupByTask(state.runs)).get(taskId)||[];
/** Pending questions and approvals of active runs, in state order. */
const activeInputRequests=()=>derived('requests',stateVersion,()=>state.questions.filter(item=>item.status==='pending'&&activeRun(runById(item.runId))));
const pending = taskId => derived('pending',stateVersion,()=>groupByTask(activeInputRequests())).get(taskId)||[];
const taskAgent = item => state.agents.find(agent=>agent.id===item.agentId);
// The agent a run executed as, or its provider when it ran without one.
const runAgentName = run => run.executionSnapshot?.agent?.name||providers[run.provider]||run.provider;
const projectProviderSettings=(item=project())=>state.resolvedProviderSettings?.[item?.id]||state.settings;
const defaultProvider = () => projectProviderSettings().defaultProvider || 'codex';
// The latest agent run of each task (command runs excluded).
const taskLastRun = item => derived('lastRun',stateVersion,()=>{const latest=new Map();for(const run of state.runs){if(run.provider==='command'||!run.taskId)continue;const current=latest.get(run.taskId);if(!current||Date.parse(run.startedAt)>Date.parse(current.startedAt))latest.set(run.taskId,run);}return latest;}).get(item.id);
const taskProvider = item => item.providerOverride || taskAgent(item)?.provider || (!item.agentId&&taskLastRun(item)?.provider) || item.provider || defaultProvider();
const taskAgentLabel = item => {const agent=taskAgent(item);if(agent)return agent.name;const custom=item.providerOverride||item.modelOverride,run=custom?null:taskLastRun(item),provider=item.providerOverride||run?.provider,model=item.modelOverride||run?.executionInfo?.model;return model||(provider&&providers[provider])||'';};
const taskModel = item => item.modelOverride || taskAgent(item)?.model || item.model;
// Cards name the model next to the agent: the running run's reported model first, then the configured one.
const taskCardLabel = (item,run) => {const label=taskAgentLabel(item)||globalThis.AIWSI18n.text('Otomatik agent'),last=run||taskLastRun(item),model=item.modelOverride||(last?.provider===taskProvider(item)?last.executionInfo?.model:'')||taskModel(item);return model&&!label.includes(model)?`${label} · ${model}`:label;};
// Session continuations started from history belong to the sessions tab, not the board. All projects shows the open workspace's tasks (app/workspaces.js).
const tasks = () => {const shown=activeScreen==='overview'?openWorkspaceFilter():null;return state.tasks.filter(item => !item.sessionContinuation&&(shown?shown(item.projectId):item.projectId === projectId));};
/** Search text folded the same way on both sides: Turkish lower case, with dotted and dotless i treated alike (AIWS matches aiws). */
const searchFold = text => String(text).toLocaleLowerCase('tr').replace(/ı/g,'i');
// The search matches the title, description, task key (AIWS-AB12CD or #42) and label names; task tags hold the label names.
const taskMatchesQuery = (item,needle=searchFold(query)) => !needle||searchFold(`${item.title} ${item.description} ${taskKey(item)} ${item.workItem?.number||''} ${(item.tags||[]).join(' ')}`).includes(needle);
/**
 * Tasks in the order they were created, oldest first: the order views without a sort of their own show. The page holds
 * them in arrival order (live ones first, then pages it read), not the server's.
 */
const createdOrder=items=>[...items].sort((a,b)=>String(a.createdAt).localeCompare(String(b.createdAt))||a.id.localeCompare(b.id));
// Tasks waiting for their scheduled start live on the schedules tab, not the board.
const boardTasks = () => tasks().filter(item => item.archivedAt||!scheduledWaiting(item));
/** The project board's milestone filter: '' shows every task, 'none' the tasks without a milestone. It applies to one project's board only. */
const taskMatchesMilestone=item=>!milestoneFilter||activeScreen!=='board'||(milestoneFilter==='none'?!item.milestoneId:item.milestoneId===milestoneFilter);
/** The board tasks the toolbar shows: the archive or the open tasks, narrowed by the search, the agent and the milestone filter. */
function filteredBoardTasks(){const needle=searchFold(query);return boardTasks().filter(item=>Boolean(item.archivedAt)===archiveView&&taskMatchesQuery(item,needle)&&(!providerFilter||taskProvider(item)===providerFilter)&&taskMatchesMilestone(item));}
// Whether a project has running terminals or agent runs; the projects with running agents are found once per state.
function projectTerminalsRunning(id){
  if(!canDo('terminal',id))return false;
  const entry=projectShells.get(id);
  return entry?.loaded?entry.items.some(run=>run.status==='running'):state.projectTerminalStatus?.[id]===true;
}
const projectsWithRunningAgents=()=>derived('runningProjects',stateVersion,()=>{const owner=new Map(state.tasks.map(task=>[task.id,task.projectId]));return new Set(state.runs.filter(run=>run.status==='running').map(run=>owner.get(run.taskId)).filter(Boolean));});

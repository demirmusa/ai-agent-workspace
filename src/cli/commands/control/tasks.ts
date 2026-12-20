import { Option, type Command } from 'commander';
import { aiProviders } from '../../../control-server/ai-providers/index.js';
import { booleanOption, ids, inheritableBooleanOption, journalCommand, pagedList, pageOptions, print, projectRef, request, segment } from './client.js';
import { RUN_ID_ENV } from '../../../shared/core/control-endpoint.js';

/** "claude:weekly:180" starts the ready task when the weekly window resets within 180 minutes; bucket windows add their length: gemini:bucket:pro:60:1440. */
function parseUsageTrigger(spec: string): Record<string, unknown> {
  const [provider, window, ...rest] = spec.split(':');
  const bucket = window === 'bucket';
  const [id, within, length] = bucket ? rest : [undefined, ...rest];
  const defaults: Record<string, number> = { short: 300, weekly: 10080 };
  const windowMinutes = Number(length ?? (bucket ? NaN : defaults[window ?? '']));
  if (!provider || !window || (bucket && !id) || !within || !Number.isInteger(Number(within)) || !Number.isInteger(windowMinutes)) throw new Error('--usage-trigger must look like provider:short|weekly:minutes, provider:bucket:id:minutes:windowMinutes, or none.');
  return { provider, window: bucket ? `bucket:${id}` : window, windowMinutes, withinMinutes: Number(within) };
}

/** The custom command of `--executable` and `--args` (a JSON string array); `--executable none` removes it. */
function commandField(options: Record<string, any>): Record<string, unknown> {
  if (options.executable === undefined) {
    if (options.args !== undefined) throw new Error('--args needs --executable');
    return {};
  }
  if (options.executable === 'none') {
    if (options.args !== undefined) throw new Error('--args cannot be combined with --executable none');
    return { command: null };
  }
  const args: unknown = (() => { try { return JSON.parse(options.args ?? '[]'); } catch { return undefined; } })();
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) throw new Error('--args must be a JSON string array');
  return { command: { executable: options.executable, args } };
}

/** Body fields shared by `tasks create` and `tasks update`. */
function extraTaskFields(options: Record<string, any>): Record<string, unknown> {
  const autoMerge = inheritableBooleanOption(options.autoMerge, '--auto-merge');
  return { ...commandField(options), ...(options.baseBranch === undefined ? {} : { baseBranch: options.baseBranch }), ...(options.workflow === undefined ? {} : { workflowId: options.workflow === 'none' ? null : options.workflow }), ...(options.requestedActions === undefined ? {} : { requestedActions: ids(options.requestedActions) }),
    ...(options.scheduledAt === undefined ? {} : { scheduledAt: options.scheduledAt === 'none' ? null : options.scheduledAt }),
    ...(options.usageTrigger === undefined ? {} : { usageTrigger: options.usageTrigger === 'none' ? null : parseUsageTrigger(options.usageTrigger) }),
    ...(options.account === undefined ? {} : { account: options.account === 'none' ? null : options.account }),
    ...(options.milestone === undefined ? {} : { milestoneId: options.milestone === 'none' ? null : options.milestone }),
    ...(options.tags === undefined ? {} : { tags: ids(options.tags) }), ...(options.blockedBy === undefined ? {} : { dependencyRefs: ids(options.blockedBy) }), ...(options.terminal === undefined ? {} : { terminalMode: options.terminal }), ...(autoMerge === undefined ? {} : { autoMerge }), ...(options.pullRequest === undefined ? {} : { pullRequest: { number: Number(options.pullRequest), ...(options.headSha ? { headSha: options.headSha } : {}) } }) };
}

export function registerTaskCommands(control: Command): void {
  const tasks = control.command('tasks').description('Create and manage tasks without GitHub.');
  tasks.command('search <query>').description('Search Blocked-by references server-side without importing issues.').requiredOption('--project <id>').option('--exclude <id>', 'task being edited').option('--limit <number>', 'page size', '20').option('--cursor <cursor>')
    .action(async (query, options, command) => {
      const params = new URLSearchParams({ projectId: options.project, q: query, limit: options.limit });
      if (options.exclude) params.set('excludeTaskId', options.exclude);
      if (options.cursor) params.set('cursor', options.cursor);
      print(await request(command, `/api/tasks/search?${params}`));
    });
  tasks.command('show <id>').action(async (id, _options, command) => print(await request(command, `/api/tasks/${segment(id)}`)));
  pageOptions(tasks.command('list').option('--project <id>').option('--status <status>', 'filter by task status; comma-separated for several').option('--milestone <id>', "filter by milestone ID; 'none' lists tasks without one")
    .option('--archived <which>', "'false' (not archived), 'true' (archived) or 'all'", 'all').option('--search <text>', 'title, description, task key, work item number or label'))
    .action(async (options, command) => print(await pagedList(command, '/api/tasks', { projectId: options.project && projectRef(options.project), status: options.status, milestoneId: options.milestone, archived: options.archived, q: options.search }, options)));
  tasks.command('create <projectId> <title>').option('--description <text>', 'task instructions', '').option('--provider <provider>', `${aiProviders.ids().join(', ')} or command`)
    .option('--agent <id>', 'agent definition ID; inherit its provider and model').option('--skills <ids>', 'additional comma-separated skill IDs')
    .option('--model <model>').option('--account <id>', "provider account to run as (Claude Code: claude-swap account number); 'none' uses the default login").option('--status <status>', 'initial status', 'backlog').option('--priority <number>', 'High=3, Medium=2, Low=1; higher values run first', '2').option('--depends-on <ids>', 'comma-separated prerequisite task IDs').option('--auto-start', 'automatically run when ready', false)
    .option('--executable <file>', 'custom command executable').option('--args <json>', 'custom command arguments as JSON array (default [])')
    .option('--workflow <id>').option('--requested-actions <names>', 'semantic follow-up actions, such as deploy').option('--tags <tags>').option('--milestone <id>', "project milestone ID; 'none' leaves the task without one (new tasks default to the current milestone)").option('--blocked-by <references>', 'comma-separated local task IDs or linked GitHub #issue numbers; empty clears').addOption(new Option('--terminal <mode>').choices(['stream', 'pty'])).option('--auto-merge <boolean>', 'true, false or inherit').option('--pull-request <number>').option('--head-sha <sha>').option('--base-branch <branch>', 'source branch for the task')
    .option('--scheduled-at <time>', 'a ready task starts at this date and time (ISO 8601, local time without an offset)')
    .option('--usage-trigger <spec>', 'start the ready task when a quota window is about to reset: provider:short|weekly:minutes, or none')
    .action(async (projectId, title, options, command) => {
      print(await request(command, '/api/tasks', 'POST', { projectId: projectRef(projectId), title, description: options.description, ...extraTaskFields(options), ...(options.agent ? { agentId: options.agent, provider: null, model: null } : {}), ...(options.provider ? { provider: options.provider } : {}), ...(options.skills !== undefined ? { skillIds: ids(options.skills) } : {}), status: options.status, priority: Number(options.priority), autoStart: options.autoStart, dependsOn: options.dependsOn?.split(',').filter(Boolean) ?? [], ...(options.model ? { model: options.model } : {}) }));
    });
  tasks.command('update <id>').option('--title <text>').option('--description <text>').option('--status <status>').option('--provider <provider>').option('--model <model>').option('--account <id>', "provider account to run as (Claude Code: claude-swap account number); 'none' uses the default login").option('--priority <number>').option('--auto-start <boolean>', 'true or false').option('--depends-on <ids>')
    .option('--agent <id>', 'agent definition ID, or none to unassign').option('--skills <ids>', 'additional comma-separated skill IDs; empty clears selection')
    .option('--inherit-provider', 'clear task provider override').option('--inherit-model', 'clear task model override')
    .option('--workflow <id>', 'workflow ID or none').option('--requested-actions <names>').option('--tags <tags>').option('--milestone <id>', "project milestone ID; 'none' leaves the task without one (new tasks default to the current milestone)").option('--blocked-by <references>', 'comma-separated local task IDs or linked GitHub #issue numbers; empty clears').addOption(new Option('--terminal <mode>').choices(['stream', 'pty'])).option('--auto-merge <boolean>', 'true, false or inherit').option('--pull-request <number>').option('--head-sha <sha>').option('--base-branch <branch>', 'source branch for the task')
    .option('--executable <file>', 'custom command executable, or none to remove the command').option('--args <json>', 'custom command arguments as JSON array (default []); needs --executable')
    .option('--scheduled-at <time>', 'start time for the ready task, or none to clear')
    .option('--usage-trigger <spec>', 'provider:short|weekly:minutes, or none to clear')
    .action(async (id, options, command) => {
      const autoStart = booleanOption(options.autoStart, '--auto-start');
      // The command's options become `command`; they are not task fields themselves.
      const { executable: _executable, args: _args, ...fields } = options;
      print(await request(command, `/api/tasks/${segment(id)}`, 'PATCH', { ...fields, ...extraTaskFields(options), ...(options.agent !== undefined ? { agentId: options.agent === 'none' ? null : options.agent, provider: null, model: null } : {}), ...(options.inheritProvider ? { provider: null } : options.provider ? { provider: options.provider } : {}), ...(options.inheritModel ? { model: null } : options.model ? { model: options.model } : {}), ...(options.skills !== undefined ? { skillIds: ids(options.skills) } : {}), ...(autoStart === undefined ? {} : { autoStart }), ...(options.priority === undefined ? {} : { priority: Number(options.priority) }), ...(options.dependsOn !== undefined ? { dependsOn: options.dependsOn.split(',').filter(Boolean) } : {}) }));
    });
  tasks.command('delete <id>').option('--delete-issue', 'also delete the linked GitHub issue (requires repository admin access)').action(async (id, options, command) => print(await request(command, `/api/tasks/${segment(id)}${options.deleteIssue ? '?deleteIssue=true' : ''}`, 'DELETE')));
  tasks.command('run <id>').action(async (id, _options, command) => print(await request(command, `/api/tasks/${segment(id)}/run`, 'POST', {})));
  journalCommand(tasks.command('messages <id>').description('The task\'s messages, oldest first.'), (id) => `/api/tasks/${segment(id)}/messages`);
  journalCommand(tasks.command('events <id>').description('The task\'s events, oldest first.'), (id) => `/api/tasks/${segment(id)}/events`);
  tasks.command('message <id> <text>').option('--agent <id>', 'author agent ID', process.env.AIWS_AGENT_ID).option('--run <id>', 'author run ID', process.env[RUN_ID_ENV])
    .action(async (id, text, options, command) => print(await request(command, `/api/tasks/${segment(id)}/messages`, 'POST', { text, authorType: options.run || options.agent ? 'agent' : 'user', ...(options.agent ? { agentId: options.agent } : {}), ...(options.run ? { runId: options.run } : {}) })));
}

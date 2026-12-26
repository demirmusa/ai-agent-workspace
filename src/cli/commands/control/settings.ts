import { Option, type Command } from 'commander';
import { aiProviders, type ProviderUsage, type UsageWindow } from '../../../control-server/ai-providers/index.js';
import { executionBackends } from '../../../control-server/execution-backends/index.js';
import { CHANGE_DETECTION_MODES } from '../../../control-server/types.js';
import { addWorkerOptions, booleanOption, codeHostId, print, request, segment, workerOptions } from './client.js';

function withRemaining(window: UsageWindow) {
  return { ...window, remainingPercent: window.usedPercent === null ? null : 100 - window.usedPercent };
}

/** Control-service settings, provider quotas, code host accounts and the general workspace. */
export function registerSettingsCommands(control: Command): void {
  control.command('quotas').description('Show remaining quota percentages and reset times for added providers and their accounts.')
    .addOption(new Option('--provider <id>', 'check only this provider').choices(aiProviders.ids()))
    .option('--refresh', 'allow a remote check subject to provider cooldowns')
    .action(async (options, command) => {
      const query = new URLSearchParams();
      if (options.provider) query.set('provider', options.provider);
      if (options.refresh) query.set('refresh', '1');
      const { timestamp, providers }: { timestamp: string; providers: ProviderUsage[] } =
        await request(command, `/api/token-usage${query.size ? `?${query}` : ''}`);
      print({ timestamp, providers: providers.map((card) => ({
        ...card, short: withRemaining(card.short), weekly: withRemaining(card.weekly),
        buckets: card.buckets?.map((bucket) => ({ ...bucket, window: withRemaining(bucket.window) })),
      })) });
    });
  const settings = control.command('settings').description('Configure worker execution and code host polling.');
  settings.command('show').action(async (_options, command) => print((await request(command, '/api/state')).settings));
  const set = settings.command('set').description('Change settings; --worker-* options set the worker defaults of every project that sets none.').addOption(new Option('--task-merge-mode <mode>').choices(['pull-request', 'branch']))
    .addOption(new Option('--execution-mode <mode>').choices(executionBackends.ids()))
    .addOption(new Option('--default-provider <provider>').choices(aiProviders.ids()))
    .option('--add-provider <ids>', `comma-separated providers to add (${aiProviders.ids().join(', ')} or a custom provider id): task pickers offer them and token usage shows them`)
    .option('--remove-provider <ids>', 'comma-separated providers to remove; the default provider cannot be removed')
    .addOption(new Option('--review-slot <mode>', 'whether a task waiting in review keeps its execution slot (keep) or frees it for the next task (release)').choices(['keep', 'release']))
    .option('--docker-image <image>').option('--max-concurrent <count>').option('--auto-sync-seconds <seconds>')
    .addOption(new Option('--change-detection <mode>', 'how automatic sync learns about changes on code hosts that send webhooks: polling, webhook (webhooks, with a slow poll as fallback) or both').choices([...CHANGE_DETECTION_MODES])).option('--agent-trigger <word>', 'word that addresses the agent in code host work items and comments, for example /ai')
    .option('--replay-retention-days <days>', 'after this many days a finished task run keeps only the end of its terminal replay; 0 keeps replays whole')
    .option('--audit-retention-days <days>', 'days the audit log keeps a record; 0 keeps every record')
    .addOption(new Option('--controller-claims <state>', 'repository claims between controllers: on makes this controller claim each connected repository on the code host and work only on the ones it holds (several control centers); off (default) reads and writes no claim').choices(['on', 'off']))
    .option('--worker-images <list>', 'comma-separated images team administrators may choose for their projects besides --docker-image; a prefix ends in *, none empties the list')
    .option('--discovery <host>', 'opt-in discovery: scan this code host for repositories with a .aiws.yml (or --discovery-topic) and add them as projects; off turns it off')
    .option('--discovery-interval <minutes>', 'minutes between discovery scans (5 to 1440, default 60)').option('--discovery-topic <topic>', 'repositories with this topic opt in too; none removes it')
    .option('--discovery-connect <boolean>', 'connect each discovered project to the code host: true or false');
  addWorkerOptions(set);
  set.action(async (options, command) => print(await request(command, '/api/settings', 'PATCH', {
      ...await discoveryOptions(command, options), ...await addedProvidersOption(command, options),
      ...(workerOptions(options) ? { worker: workerOptions(options) } : {}),
      ...(options.workerImages === undefined ? {} : { workerImages: options.workerImages === 'none' ? [] : String(options.workerImages).split(',').map((item) => item.trim()).filter(Boolean) }),
      ...(options.taskMergeMode ? { taskMergeMode: options.taskMergeMode } : {}), ...(options.reviewSlot ? { reviewSlot: options.reviewSlot } : {}),
      ...(options.defaultProvider ? { defaultProvider: options.defaultProvider } : {}),
      ...(options.executionMode ? { executionMode: options.executionMode } : {}), ...(options.dockerImage ? { dockerImage: options.dockerImage } : {}),
      ...(options.maxConcurrent !== undefined ? { maxConcurrent: Number(options.maxConcurrent) } : {}), ...(options.autoSyncSeconds !== undefined ? { autoSyncSeconds: Number(options.autoSyncSeconds) } : {}),
      ...(options.changeDetection ? { changeDetection: options.changeDetection } : {}),
      ...(options.agentTrigger !== undefined ? { agentTrigger: options.agentTrigger } : {}),
      ...(options.replayRetentionDays !== undefined ? { replayRetentionDays: Number(options.replayRetentionDays) } : {}),
      ...(options.auditRetentionDays !== undefined ? { auditRetentionDays: Number(options.auditRetentionDays) } : {}),
      ...(options.controllerClaims ? { controllerClaims: options.controllerClaims === 'on' } : {}),
    })));
  control.command('workspace').description('Show the general workspace: a folder for automations outside any repository.').action(async (_options, command) => print(await request(command, '/api/workspace')));
  const hosts = control.command('code-hosts').description('Code hosts (such as GitHub) that plugins provide: repositories, work items, comments and pull requests.');
  hosts.command('list').description('List the registered code hosts, their capabilities and whether their plugin is on.').action(async (_options, command) => print(await request(command, '/api/code-hosts')));
  hosts.command('polling').description('Show how automatic sync watches the code hosts: each organization or account polled, its last poll, waits and remaining request budget, and the webhook endpoints with the deliveries they took.')
    .action(async (_options, command) => print(await request(command, '/api/code-hosts/polling')));
  hosts.command('status [host]').description('Show the account a code host uses and the access it lacks (default: the first code host).')
    .action(async (host, _options, command) => print(await request(command, `/api/code-hosts/${segment(await codeHostId(command, host))}/auth`)));
  hosts.command('repositories [host]').description('List the repositories a code host can reach and their clone URLs, for projects create --clone (default: the first code host).')
    .action(async (host, _options, command) => print(await request(command, `/api/code-hosts/${segment(await codeHostId(command, host))}/repositories`)));
  hosts.command('authorize [host]').description('Start the code host sign-in on the control-center computer (GitHub: gh device login with repo and project scopes).')
    .action(async (host, _options, command) => print(await request(command, `/api/code-hosts/${segment(await codeHostId(command, host))}/authorize`, 'POST', {})));
}

/** The addedProviders setting --add-provider and --remove-provider give, over the current one; empty when neither was given. */
async function addedProvidersOption(command: Command, options: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  if (options.addProvider === undefined && options.removeProvider === undefined) return {};
  const ids = (value: string | undefined): string[] => (value ?? '').split(',').map((item) => item.trim()).filter(Boolean);
  const settings = await request(command, '/api/settings'), current = (settings.addedProviders ?? []) as string[];
  const custom = ((settings.customProviders ?? []) as Array<{ id: string }>).map((item) => item.id);
  const add = ids(options.addProvider), remove = ids(options.removeProvider), unknown = [...add, ...remove].find((id) => !aiProviders.has(id) && !custom.includes(id));
  if (unknown) throw new Error(`Unknown provider ${unknown}. Choose ${aiProviders.names('or', 'id')}${custom.length ? ` or a custom provider (${custom.join(', ')})` : ''}.`);
  return { addedProviders: [...new Set([...current, ...add])].filter((id) => !remove.includes(id)) };
}
/** The repositoryDiscovery setting the --discovery* options give, over the current one; undefined when none was given. */
async function discoveryOptions(command: Command, options: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  if ([options.discovery, options.discoveryInterval, options.discoveryTopic, options.discoveryConnect].every((value) => value === undefined)) return {};
  if (options.discovery === 'off') return { repositoryDiscovery: null };
  const current = (await request(command, '/api/settings')).repositoryDiscovery as Record<string, unknown> | undefined, connect = booleanOption(options.discoveryConnect, '--discovery-connect');
  const host = options.discovery ?? current?.host;
  if (!host) throw new Error('Name the code host to scan with --discovery <host>.');
  const next: Record<string, unknown> = { ...current, host, ...(options.discoveryInterval === undefined ? {} : { intervalMinutes: Number(options.discoveryInterval) }), ...(connect === undefined ? {} : { connect }) };
  if (options.discoveryTopic !== undefined) { if (options.discoveryTopic === 'none') delete next.topic; else next.topic = options.discoveryTopic; }
  return { repositoryDiscovery: next };
}

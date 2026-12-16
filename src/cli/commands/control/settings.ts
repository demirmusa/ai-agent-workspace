import { Option, type Command } from 'commander';
import { aiProviders } from '../../../control-server/ai-providers/index.js';
import { executionBackends } from '../../../control-server/execution-backends/index.js';
import { CHANGE_DETECTION_MODES } from '../../../control-server/types.js';
import { addWorkerOptions, print, request, segment, workerOptions } from './client.js';

/** Control-service settings, the code host accounts it uses and the general workspace. */
export function registerSettingsCommands(control: Command): void {
  const settings = control.command('settings').description('Configure worker execution and code host polling.');
  settings.command('show').action(async (_options, command) => print((await request(command, '/api/state')).settings));
  const set = settings.command('set').description('Change settings; --worker-* options set the worker defaults of every project that sets none.').addOption(new Option('--task-merge-mode <mode>').choices(['pull-request', 'branch']))
    .addOption(new Option('--execution-mode <mode>').choices(executionBackends.ids()))
    .addOption(new Option('--default-provider <provider>').choices(aiProviders.ids()))
    .addOption(new Option('--review-slot <mode>', 'whether a task waiting in review keeps its execution slot (keep) or frees it for the next task (release)').choices(['keep', 'release']))
    .option('--docker-image <image>').option('--max-concurrent <count>').option('--auto-sync-seconds <seconds>')
    .addOption(new Option('--change-detection <mode>', 'how automatic sync learns about changes on code hosts that send webhooks: polling, webhook (webhooks, with a slow poll as fallback) or both').choices([...CHANGE_DETECTION_MODES])).option('--agent-trigger <word>', 'word that addresses the agent in code host work items and comments, for example /ai')
    .option('--replay-retention-days <days>', 'after this many days a finished task run keeps only the end of its terminal replay; 0 keeps replays whole')
    .option('--audit-retention-days <days>', 'days the audit log keeps a record; 0 keeps every record')
    .option('--worker-images <list>', 'comma-separated images team administrators may choose for their projects besides --docker-image; a prefix ends in *, none empties the list');
  addWorkerOptions(set);
  set.action(async (options, command) => print(await request(command, '/api/settings', 'PATCH', {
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

/** The named code host, or the first one the service registered. */
async function codeHostId(command: Command, host: string | undefined): Promise<string> {
  if (host) return host;
  const [first] = await request(command, '/api/code-hosts') as Array<{ id: string }>;
  if (!first) throw new Error('No code host is registered.');
  return first.id;
}

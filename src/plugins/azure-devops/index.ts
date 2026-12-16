import type { CodeHostProvider } from '../../control-server/code-hosts.js';
import { ControlError } from '../../control-server/types.js';
import type { BuiltInPlugin } from '../index.js';
import { AZURE_DEVOPS_HOST, type AzureApiOptions } from './api.js';
import { AZURE_DEVOPS_ENV, AzureCredentials, azureCredentialSettings, blank, type AzureCli, type AzureCredentialSettings } from './auth.js';
import { changeScope, pollChanges } from './changes.js';
import { AzureDevOps, validateConnection, type ConnectOptions } from './client.js';
import { listComments, postComment, reactToComment } from './comments.js';
import { createTaskPullRequest, deleteRemoteBranch, mergePullRequest, pullRequestChanges } from './pulls.js';
import { AZURE_DEVOPS_WEBHOOK_ENV, azureWebhooks, azureWebhookSecret } from './webhooks.js';
import { deleteWorkItem, downloadWorkItems, exportTags, lookupWorkItem, projectTags, syncWorkItems } from './work-items.js';

/**
 * The built-in Azure DevOps plugin (manifest: assets/plugins/aiws-azure-devops): Azure Repos repositories and pull
 * requests, Azure Boards work items with their states, tags and comments, change polling and service hooks, behind the
 * provider-neutral interface of control-server/code-hosts.ts. Design and API mapping: DESIGN.md in this folder.
 */
export const AZURE_DEVOPS_PLUGIN_ID = 'aiws.azure-devops';
export { AZURE_DEVOPS_HOST };

/** Azure DevOps as a code host; every call goes through one AzureDevOps client. `webhookSecret` turns on webhook intake (or the error reading it gave). */
export function azureDevOpsCodeHost(client: AzureDevOps, webhookSecret?: string | Error): CodeHostProvider {
  const { api, boards, credentials } = client, heldSecrets = typeof webhookSecret === 'string' ? [webhookSecret] : [];
  const azureImage = (url: URL): boolean => {
    const base = new URL(api.url);
    return (url.protocol === 'https:' || (url.protocol === 'http:' && base.protocol === 'http:')) && !url.username && !url.password && url.host === base.host
      && /^\/[^/]+\/[^/]+\/_apis\/wit\/attachments\/[0-9a-f-]{36}$/i.test(url.pathname);
  };
  return {
    id: AZURE_DEVOPS_HOST, name: 'Azure DevOps',
    identity: {
      status: () => client.authStatus(),
      authorize: async () => credentials.source === 'azure-cli'
        ? { launched: false, command: 'az login', message: 'Run az login in a terminal on the control-center computer, then check the status again.' }
        : { launched: false, command: '', message: 'Azure DevOps access comes from the service configuration (a personal access token or a Microsoft Entra ID service principal). Change it there.' },
      credentialEnv: [AZURE_DEVOPS_ENV.token, AZURE_DEVOPS_ENV.clientSecret, AZURE_DEVOPS_WEBHOOK_ENV.secret],
      secrets: () => [...credentials.secrets(), ...heldSecrets],
      // Only service credentials go to Git; a desktop's Azure CLI login keeps Git's own credential helper.
      ...(credentials.forGit() ? { gitCredentials: () => credentials.gitCredentials() } : {}),
    },
    repositories: {
      fromRemote: (url) => api.fromRemote(url),
      detect: (path) => client.detect(path),
      cloneUrl: (repository) => api.cloneUrl(repository),
      list: () => client.repositories(),
      file: (repository, path) => client.file(repository, path),
    },
    connections: {
      validate: validateConnection,
      connect: (project, options) => client.connect(project.repositoryPath, options as ConnectOptions),
    },
    workItems: {
      noun: 'work item',
      sync: (project, tasks, options) => syncWorkItems(boards, project, tasks, options),
      download: (project, tasks, options) => downloadWorkItems(boards, project, tasks, options),
      lookup: (project, number) => lookupWorkItem(boards, project, number),
      delete: (project, link) => deleteWorkItem(boards, project, link),
    },
    labels: { list: (project) => projectTags(boards, project), export: () => exportTags() },
    users: { lookup: (login) => client.user(login) },
    comments: {
      list: (project, since) => listComments(boards, project, since),
      post: (project, workItem, body) => postComment(boards, project, workItem, body),
      react: (project, commentId, reaction, workItem) => reactToComment(boards, project, commentId, reaction, workItem),
    },
    pullRequests: {
      create: (project, task) => createTaskPullRequest(api, project, task),
      changes: (project, task) => pullRequestChanges(api, project, task),
      merge: (project, task) => mergePullRequest(api, project, task, (organization) => client.selfId(organization)),
      deleteBranch: (project, branch) => deleteRemoteBranch(api, project, branch),
    },
    changes: { scope: changeScope, poll: (query) => pollChanges(boards, query) },
    ...(webhookSecret === undefined ? {} : { webhooks: azureWebhooks(webhookSecret) }),
    images: {
      allows: azureImage,
      async headers(url) { if (!azureImage(url)) return {}; return { authorization: (await credentials.credential()).authorization }; },
    },
  };
}

/** The Azure DevOps code host the environment configures (see DESIGN.md); `options` replace the environment in tests. */
export function azureDevOpsFromEnvironment(env: NodeJS.ProcessEnv = process.env, options: AzureApiOptions & { azureCli?: AzureCli } = {}): CodeHostProvider {
  let settings: AzureCredentialSettings | Error, webhookSecret: string | Error | undefined;
  try { settings = azureCredentialSettings(env); } catch (error) { settings = error as Error; }
  try { webhookSecret = azureWebhookSecret(env); } catch (error) { webhookSecret = error as Error; }
  const url = options.url ?? blank(env[AZURE_DEVOPS_ENV.url]);
  if (url !== undefined && !/^https?:\/\/[^\s]+$/i.test(url)) settings = new ControlError(`${AZURE_DEVOPS_ENV.url} must be an http(s) address.`);
  const request = options.request ?? fetch;
  const client = new AzureDevOps(new AzureCredentials(settings, request, options.azureCli), { ...options, ...(url ? { url } : {}), request, ...(blank(env[AZURE_DEVOPS_ENV.organization]) ? { organization: blank(env[AZURE_DEVOPS_ENV.organization])! } : {}) });
  return azureDevOpsCodeHost(client, webhookSecret);
}

export const azureDevOpsPlugin: BuiltInPlugin = {
  id: AZURE_DEVOPS_PLUGIN_ID,
  // AIWS_AZURE_DEVOPS_TOKEN(_FILE) is a personal access token; AIWS_AZURE_DEVOPS_TENANT_ID/CLIENT_ID with a client secret or
  // a federated token file (AZURE_FEDERATED_TOKEN_FILE) is a Microsoft Entra ID service principal; else the Azure CLI login.
  codeHost: () => azureDevOpsFromEnvironment(),
};
export { AzureDevOps } from './client.js';
export { AzureCredentials } from './auth.js';

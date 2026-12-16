import { createHash, timingSafeEqual } from 'node:crypto';
import type { CodeHostChange, CodeHostWebhookDelivery, CodeHostWebhookRequest, CodeHostWebhooks } from '../../control-server/code-hosts.js';
import { ControlError, type Project } from '../../control-server/types.js';
import { azureConnection, azureRepositoryFromRemote, parseRepository, sameName } from './api.js';
import { readSecret } from './auth.js';
import { underArea } from './changes.js';

/**
 * Azure DevOps service hooks (the Web Hooks consumer): Azure DevOps calls AIWS when work items, their comments, pull
 * requests or pushes change, so automatic sync reacts within seconds. Service hooks do not sign their deliveries; the
 * subscription carries a shared secret instead, as the Basic authentication password (any user name) or as the HTTP
 * header `X-AIWS-Webhook-Secret`. It is compared in constant time; a secret in the URL is not accepted, as URLs end up
 * in logs. A delivery only names what changed; the sync then reads Azure DevOps itself.
 */
export const AZURE_DEVOPS_WEBHOOK_ENV = { secret: 'AIWS_AZURE_DEVOPS_WEBHOOK_SECRET', secretFile: 'AIWS_AZURE_DEVOPS_WEBHOOK_SECRET_FILE' } as const;
export const WEBHOOK_SECRET_HEADER = 'x-aiws-webhook-secret';
/** Shorter secrets are refused: a shared secret is only as strong as its length. */
export const MIN_WEBHOOK_SECRET_LENGTH = 16;

/** The configured webhook secret, or undefined when none is; a short or unreadable one throws an error that never contains it. */
export function azureWebhookSecret(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const secret = readSecret(env, AZURE_DEVOPS_WEBHOOK_ENV.secret, AZURE_DEVOPS_WEBHOOK_ENV.secretFile);
  if (secret !== undefined && secret.length < MIN_WEBHOOK_SECRET_LENGTH) throw new ControlError(`The Azure DevOps webhook secret must have at least ${MIN_WEBHOOK_SECRET_LENGTH} characters; use a long random value.`);
  return secret;
}

/** Equal in constant time, whatever the lengths: both sides are hashed first. */
const sameSecret = (given: string, secret: string): boolean => timingSafeEqual(createHash('sha256').update(given).digest(), createHash('sha256').update(secret).digest());
const header = (request: CodeHostWebhookRequest, name: string): string | undefined => { const value = request.headers[name]; return typeof value === 'string' ? value : undefined; };

/** Whether the request carries the secret: as the Basic authentication password or in X-AIWS-Webhook-Secret. Never throws. */
export function validAzureSecret(request: CodeHostWebhookRequest, secret: string): boolean {
  try {
    let given: string | undefined;
    const authorization = header(request, 'authorization')?.trim();
    if (authorization && /^basic\s+/i.test(authorization)) {
      const decoded = Buffer.from(authorization.replace(/^basic\s+/i, ''), 'base64').toString('utf8'), colon = decoded.indexOf(':');
      if (colon >= 0) given = decoded.slice(colon + 1);
    }
    given ??= header(request, WEBHOOK_SECRET_HEADER);
    // Compare even without a secret, so a missing one takes as long as a wrong one.
    const matches = sameSecret(given ?? '', secret);
    return given !== undefined && matches && Buffer.isBuffer(request.body);
  } catch { return false; }
}

/** The organization of a delivery: from its account container or a resource URL. */
function organizationOf(payload: any): string | undefined {
  for (const value of [payload?.resourceContainers?.account?.baseUrl, payload?.resourceContainers?.collection?.baseUrl, payload?.resource?.url, payload?.resource?._links?.self?.href]) {
    if (typeof value !== 'string') continue;
    try {
      const url = new URL(value), host = url.hostname.toLowerCase(), first = url.pathname.split('/').filter(Boolean)[0];
      const legacy = /^([a-z0-9][a-z0-9-]*)\.visualstudio\.com$/.exec(host)?.[1];
      if (legacy) return legacy;
      if (first && !first.startsWith('_')) return decodeURIComponent(first);
    } catch { /* Try the next one. */ }
  }
  return undefined;
}

/** What one delivery reports for the connected `projects`: changes name only repositories they connect, as their connections write them. */
export function azureDelivery(request: CodeHostWebhookRequest, projects: Project[]): CodeHostWebhookDelivery {
  const payload = JSON.parse(request.body.toString('utf8')) as any;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new ControlError('The delivery has no JSON object.');
  const id = payload.id, event = payload.eventType;
  if (typeof id !== 'string' || !id || typeof event !== 'string') throw new ControlError('Not an Azure DevOps service hook delivery.');
  const organization = organizationOf(payload), changes: CodeHostChange[] = [];
  const connected = projects.flatMap((project) => { const connection = azureConnection(project), repository = connection ? parseRepository(connection.repository) : null; return connection && repository && sameName(repository.organization, organization) ? [{ connection, repository }] : []; });
  const resource = payload.resource ?? {};
  if (event.startsWith('workitem.')) {
    const fields = resource.revision?.fields ?? resource.fields ?? {}, workItem = Number(resource.workItemId ?? resource.id);
    // A move between area paths names the old one in the update's changed fields.
    const areas = [fields['System.AreaPath'], resource.fields?.['System.AreaPath']?.oldValue, resource.fields?.['System.AreaPath']?.newValue].filter((value) => typeof value === 'string');
    for (const { connection, repository } of connected) {
      if (!sameName(fields['System.TeamProject'], repository.project) || !areas.some((area) => underArea(area, connection.areaPath))) continue;
      changes.push({ kind: event === 'workitem.commented' ? 'comment' : 'workItem', repository: connection.repository, ...(Number.isSafeInteger(workItem) ? { workItem } : {}) });
    }
  } else if (event.startsWith('git.pullrequest.') || event === 'ms.vss-code.git-pullrequest-comment-event' || event === 'git.push') {
    const pull = event === 'ms.vss-code.git-pullrequest-comment-event' ? resource.pullRequest : resource;
    const repositoryInfo = pull?.repository, project = repositoryInfo?.project?.name, name = repositoryInfo?.name;
    const remote = typeof repositoryInfo?.remoteUrl === 'string' ? azureRepositoryFromRemote(repositoryInfo.remoteUrl) : null;
    for (const { connection, repository } of connected) {
      const same = remote ? sameName(remote, connection.repository) : sameName(project, repository.project) && sameName(name, repository.name);
      if (!same) continue;
      if (event === 'git.push') changes.push({ kind: 'repository', repository: connection.repository });
      else changes.push({ kind: 'pullRequest', repository: connection.repository, ...(Number.isSafeInteger(pull?.pullRequestId) ? { workItem: pull.pullRequestId } : {}) });
    }
  }
  return { id, changes };
}

/** Azure DevOps's webhook capability; `secret` is the configured secret, or the error reading it gave. */
export function azureWebhooks(secret: string | Error): CodeHostWebhooks {
  if (secret instanceof Error) return { error: secret.message, verify: () => false, parse: () => { throw new ControlError('Azure DevOps webhooks are not configured.'); } };
  return { verify: (request) => validAzureSecret(request, secret), parse: (request, projects) => azureDelivery(request, projects) };
}

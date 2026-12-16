import { CodeHostRateLimited } from '../../control-server/code-hosts.js';
import { ControlError } from '../../control-server/types.js';
import { GitHubUnavailable, repositoryApi, type GitHubApi } from './api.js';

/**
 * Repository claims on GitHub: the repository variable AIWS_CONTROLLER (an Actions variable) holds the id of the
 * controller that owns the repository's work. Creating a variable that exists fails with 409, so of two controllers
 * that claim an unclaimed repository at once exactly one wins. Everyone who may read the repository's variables sees
 * the claim; it stays when a controller restarts and goes only when the controller releases it or an administrator
 * deletes or replaces it.
 */
export const CLAIM_VARIABLE = 'AIWS_CONTROLLER';
const PERMISSION_HINT = 'A GitHub App needs the repository permission Variables (read and write), a classic token the repo scope and a fine-grained token Variables (read and write) on the repository.';

const variables = (repository: string): string => `${repositoryApi(repository)}/actions/variables`;
/** GitHub's message of a refused variable request, with what the credential needs; rate limits and outages pass unchanged. */
function refused(error: unknown): unknown {
  if (error instanceof CodeHostRateLimited || error instanceof GitHubUnavailable || !(error instanceof ControlError)) return error;
  return new ControlError(`GitHub refused the repository variable ${CLAIM_VARIABLE}: ${error.message.replace(/^GitHub: /, '')}. ${PERMISSION_HINT}`, error.statusCode);
}
async function failure(response: Response): Promise<Error> {
  if (response.status >= 500) return new GitHubUnavailable(`GitHub is unavailable (${response.status}).`, 502);
  const value = await response.json().catch(() => undefined) as { message?: string } | undefined;
  return refused(new ControlError(`GitHub: ${value?.message ?? response.status}`, 502)) as Error;
}

/** The controller the repository's claim names, or null when it has none. Read with its ETag, so an unchanged claim costs no rate limit. */
export async function repositoryClaim(api: GitHubApi, repository: string): Promise<string | null> {
  let variable: { value?: unknown } | undefined;
  try { variable = await api.conditionalApi<{ value?: unknown }>(`${variables(repository)}/${CLAIM_VARIABLE}`, undefined, true); } catch (error) { throw refused(error); }
  return typeof variable?.value === 'string' && variable.value.trim() ? variable.value.trim() : null;
}

/** Claims the repository for `controller` unless a controller claims it already; returns the controller that claims it afterwards. */
export async function claimRepository(api: GitHubApi, repository: string, controller: string): Promise<string> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await api.send(variables(repository), 'POST', { name: CLAIM_VARIABLE, value: controller });
    if (response.status === 201) return controller;
    if (response.status !== 409) throw await failure(response);
    // Another controller created the variable first; it may also have released it again since.
    const holder = await repositoryClaim(api, repository);
    if (holder) return holder;
  }
  throw new ControlError(`The claim of ${repository} changed while AIWS claimed it; try again.`, 409);
}

/** Replaces the repository's claim with `controller`, whoever held it. */
export async function takeOverRepository(api: GitHubApi, repository: string, controller: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const updated = await api.send(`${variables(repository)}/${CLAIM_VARIABLE}`, 'PATCH', { name: CLAIM_VARIABLE, value: controller });
    if (updated.status === 204 || updated.status === 200) return;
    if (updated.status !== 404) throw await failure(updated);
    const created = await api.send(variables(repository), 'POST', { name: CLAIM_VARIABLE, value: controller });
    if (created.status === 201) return;
    if (created.status !== 409) throw await failure(created);
  }
  throw new ControlError(`The claim of ${repository} changed while AIWS took it over; try again.`, 409);
}

/** Deletes the repository's claim while it names `controller`; a claim of another controller stays. */
export async function releaseRepository(api: GitHubApi, repository: string, controller: string): Promise<void> {
  if (await repositoryClaim(api, repository) !== controller) return;
  const response = await api.send(`${variables(repository)}/${CLAIM_VARIABLE}`, 'DELETE', undefined);
  if (response.status !== 204 && response.status !== 404) throw await failure(response);
}

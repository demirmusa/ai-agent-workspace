import { vi } from 'vitest';
import { ControlGitHub } from '../../../plugins/github/client.js';

/**
 * For tests that replace the GitHub client's requests with spies: repository claims (plugins/github/claims.ts) are kept
 * in memory instead of in api.github.com's repository variables, so a sync claims its repository without a network call.
 * Returns the claims by repository. Undone by vi.restoreAllMocks().
 */
export function claimGitHubRepositoriesInMemory(): Map<string, string> {
  const claims = new Map<string, string>();
  vi.spyOn(ControlGitHub.prototype, 'repositoryClaim').mockImplementation(async (repository) => claims.get(repository) ?? null);
  vi.spyOn(ControlGitHub.prototype, 'claimRepository').mockImplementation(async (repository, controller) => { if (!claims.has(repository)) claims.set(repository, controller); return claims.get(repository)!; });
  vi.spyOn(ControlGitHub.prototype, 'takeOverRepository').mockImplementation(async (repository, controller) => { claims.set(repository, controller); });
  vi.spyOn(ControlGitHub.prototype, 'releaseRepository').mockImplementation(async (repository, controller) => { if (claims.get(repository) === controller) claims.delete(repository); });
  return claims;
}

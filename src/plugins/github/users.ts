import type { CodeHostUser } from '../../control-server/code-hosts.js';
import { ControlError } from '../../control-server/types.js';
import type { GitHubApi } from './api.js';

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, ID = /^\d{1,20}$/;

/**
 * A GitHub account by login (or by its numeric id), for linking it to an AIWS user. The numeric id is what AIWS keeps:
 * a login can be renamed and then taken by someone else. Null when GitHub has no such account. Accounts are public, so
 * with a GitHub App the lookup uses an installation token of any account the app acts for (not the looked-up account's).
 */
export async function lookupUser(api: GitHubApi, login: string): Promise<CodeHostUser | null> {
  const name = login.trim().replace(/^@/, '');
  if (!LOGIN.test(name) && !ID.test(name)) throw new ControlError('A GitHub account is a login (letters, digits and dashes) or a numeric user id.');
  let response: Response;
  try { response = await api.send(ID.test(name) ? `user/${name}` : `users/${encodeURIComponent(name)}`, 'GET', undefined, await api.publicScope()); }
  catch (error) { throw error instanceof ControlError && error.statusCode === 503 ? new ControlError(`AIWS cannot look up GitHub accounts: ${error.message}`, 503) : error; }
  if (response.status === 404) return null;
  const value = await response.json().catch(() => undefined) as Record<string, unknown> | undefined;
  if (!response.ok) throw new ControlError(`GitHub did not return the account ${name} (${response.status}).`, 502);
  if (!Number.isSafeInteger(value?.id) || typeof value?.login !== 'string') throw new ControlError('GitHub returned no account.', 502);
  return { id: String(value.id), login: value.login, ...(typeof value.name === 'string' && value.name ? { name: value.name } : {}), ...(typeof value.html_url === 'string' ? { url: value.html_url } : {}) };
}

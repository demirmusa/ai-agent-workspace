import type { CodeHostSignIn, CodeHostSignInUser } from '../../control-server/code-hosts.js';
import { ControlError } from '../../control-server/types.js';

/**
 * Sign-in with GitHub through a GitHub OAuth app, for multi-user services without an identity provider. The service
 * owns the flow (state, PKCE, session, who is allowed); this module only builds GitHub's authorization address and
 * turns a code into the GitHub user, with their organizations and teams as groups. The user's access token is used
 * for those reads only and revoked afterwards.
 */
export const GITHUB_OAUTH_ENV = { clientId: 'AIWS_GITHUB_OAUTH_CLIENT_ID', clientSecret: 'AIWS_GITHUB_OAUTH_CLIENT_SECRET' } as const;
/** read:org lets organizations and teams that restrict OAuth apps still be read as groups once an owner approves the app. */
export const GITHUB_SIGN_IN_SCOPES = ['read:user', 'user:email', 'read:org'] as const;
export interface GitHubSignInSettings { clientId: string; clientSecret: string; webUrl?: string; apiUrl?: string }

/** The OAuth app from the environment; undefined while it is not configured, so the host offers no sign-in. */
export function githubSignInSettings(env: NodeJS.ProcessEnv = process.env): GitHubSignInSettings | undefined {
  const clientId = env[GITHUB_OAUTH_ENV.clientId]?.trim(), clientSecret = env[GITHUB_OAUTH_ENV.clientSecret]?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : undefined;
}

export function githubSignIn(settings: GitHubSignInSettings, request: typeof fetch = fetch): CodeHostSignIn {
  const web = settings.webUrl ?? 'https://github.com', api = settings.apiUrl ?? 'https://api.github.com';
  const call = async (url: string, init: RequestInit): Promise<{ ok: boolean; status: number; value: any }> => {
    const response = await request(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(15_000), headers: { accept: 'application/json', 'user-agent': 'aiws-control', ...init.headers } });
    return { ok: response.ok, status: response.status, value: await response.json().catch(() => undefined) };
  };
  const read = async (path: string, token: string): Promise<any> => {
    const { ok, status, value } = await call(`${api}/${path}`, { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' } });
    if (!ok) throw new ControlError(`GitHub did not return ${path} (${status}).`, 502);
    return value;
  };
  return {
    authorizationUrl({ redirectUri, state, codeChallenge }) {
      const url = new URL(`${web}/login/oauth/authorize`);
      const parameters = { client_id: settings.clientId, redirect_uri: redirectUri, scope: GITHUB_SIGN_IN_SCOPES.join(' '), state, code_challenge: codeChallenge, code_challenge_method: 'S256', allow_signup: 'false' };
      for (const [name, value] of Object.entries(parameters)) url.searchParams.set(name, value);
      return url.href;
    },
    async complete({ code, redirectUri, codeVerifier }): Promise<CodeHostSignInUser> {
      const exchange = await call(`${web}/login/oauth/access_token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_id: settings.clientId, client_secret: settings.clientSecret, code, redirect_uri: redirectUri, code_verifier: codeVerifier }) });
      const token: unknown = exchange.value?.access_token;
      if (!exchange.ok || typeof token !== 'string' || !token) throw new ControlError(`GitHub did not accept the sign-in code (${exchange.status}${typeof exchange.value?.error === 'string' ? ` ${exchange.value.error.slice(0, 80)}` : ''}).`);
      try {
        const [user, emails, orgs, teams] = await Promise.all([read('user', token), read('user/emails?per_page=100', token).catch(() => []), read('user/orgs?per_page=100', token).catch(() => []), read('user/teams?per_page=100', token).catch(() => [])]);
        if (typeof user?.id !== 'number' || typeof user.login !== 'string') throw new ControlError('GitHub returned no user.', 502);
        const primary = Array.isArray(emails) ? emails.find((item: any) => item?.primary && item.verified && typeof item.email === 'string') : undefined;
        const groups = [
          ...(Array.isArray(orgs) ? orgs.map((org: any) => org?.login).filter((login: unknown): login is string => typeof login === 'string') : []),
          ...(Array.isArray(teams) ? teams.map((team: any) => typeof team?.organization?.login === 'string' && typeof team.slug === 'string' ? `${team.organization.login}/${team.slug}` : undefined).filter((name: unknown): name is string => !!name) : []),
        ];
        return { subject: String(user.id), login: user.login, ...(typeof user.name === 'string' && user.name ? { name: user.name } : {}), ...(primary ? { email: primary.email, emailVerified: true } : {}), groups };
      } finally {
        // The session does not need GitHub access; the token is revoked (best effort).
        await call(`${api}/applications/${encodeURIComponent(settings.clientId)}/token`, { method: 'DELETE', headers: { authorization: `Basic ${Buffer.from(`${settings.clientId}:${settings.clientSecret}`).toString('base64')}`, accept: 'application/vnd.github+json', 'content-type': 'application/json' }, body: JSON.stringify({ access_token: token }) }).catch(() => undefined);
      }
    },
  };
}

import { ControlError } from '../../types.js';
import type { ApiTokens } from '../../auth/api-tokens.js';
import type { Directory } from '../../auth/directory.js';
import { route, type Route, type RouteContext } from './context.js';

/** /api/tokens: personal and service API tokens of a multi-user service (auth/api-tokens.ts checks who may see, create and revoke which). */
function apiTokens(c: RouteContext): { tokens: ApiTokens; roles: Directory } {
  if (!c.app.auth.tokens || !c.app.directory) throw new ControlError('API tokens exist only with sign-in: set AIWS_AUTH_OIDC_ISSUER or AIWS_AUTH_CODE_HOST. A single-user service uses AIWS_CONTROL_TOKEN.', 404);
  return { tokens: c.app.auth.tokens, roles: c.app.directory };
}

export const tokenRoutes: readonly Route[] = [
  route('GET', 'tokens', (c) => { const { tokens, roles } = apiTokens(c); return c.send(200, tokens.list(c.principal, roles)); }),
  // The token is in this reply only; it cannot be read again.
  route('POST', 'tokens', async (c) => { const { tokens, roles } = apiTokens(c); return c.send(201, await tokens.create(c.principal, await c.body(), roles)); }),
  route('DELETE', 'tokens/:token', async (c) => { const { tokens, roles } = apiTokens(c); await tokens.revoke(c.principal, c.args.token!, roles); return c.ok(); }),
];

import type { IncomingMessage, ServerResponse } from 'node:http';
import { OIDC_METHOD, type Authentication } from '../../auth/authentication.js';
import type { AuthUser } from '../../auth/store.js';
import { SignInError } from '../../auth/oidc.js';
import { bearerToken, readCookie, setCookie } from '../request.js';
import { route, type Route } from './context.js';

/**
 * Sign-in over HTTP. The browser navigates to /auth/login/<method> and comes back to /auth/callback/<method> (outside
 * /api, because the identity provider's redirect is a cross-site navigation); the UI reads /api/auth/* as JSON.
 */

const LOGIN_COOKIE_SECONDS = 10 * 60;

function sessionCookie(auth: Authentication, response: ServerResponse, id: string | null): void {
  setCookie(response, auth.sessionCookie, id ?? '', { secure: auth.secure, maxAgeSeconds: id ? (auth.options?.sessionHours ?? 12) * 60 * 60 : 0 });
}
function redirect(response: ServerResponse, location: string): void {
  response.writeHead(302, { Location: location, 'Cache-Control': 'no-store' }); response.end();
}
/** A failed sign-in (or account link) returns to the app with only a reason code, which the sign-in dialog (or the app) explains. */
const failure = (error: unknown, parameter = 'sign-in-error'): string => `/?${parameter}=${error instanceof SignInError ? error.reason : 'invalid'}`;

/** Handles /auth/login/<method> and /auth/callback/<method>; false for any other path. */
export async function authNavigation(auth: Authentication, request: IncomingMessage, response: ServerResponse, url: URL, path: string): Promise<boolean> {
  const match = /^\/auth\/(login|callback)\/([a-z][a-z0-9-]{1,40})$/.exec(path);
  if (!match || request.method !== 'GET' || !auth.signIn) return false;
  const [, step, method] = match as unknown as [string, 'login' | 'callback', string];
  if (step === 'login') {
    try {
      const { location, state } = await auth.start(method);
      setCookie(response, auth.loginCookie, state, { secure: auth.secure, maxAgeSeconds: LOGIN_COOKIE_SECONDS });
      redirect(response, location);
    } catch (error) { auth.failed(method, error); redirect(response, failure(error)); }
    return true;
  }
  const state = readCookie(request, auth.loginCookie), current = auth.session(request)?.user;
  setCookie(response, auth.loginCookie, '', { secure: auth.secure, maxAgeSeconds: 0 });
  try {
    const result = await auth.complete(method, url.searchParams, state, current);
    // A linked account keeps the person's session; the app says which account was linked.
    if ('linked' in result) redirect(response, `/?account-linked=${encodeURIComponent(result.linked)}`);
    else { sessionCookie(auth, response, result.id); redirect(response, '/'); }
  } catch (error) { auth.failed(method, error); redirect(response, failure(error, current ? 'account-link-error' : 'sign-in-error')); }
  return true;
}

/** /api/auth/*: the sign-in configuration, the current session, token sign-in and sign-out. */
export const authRoutes: readonly Route[] = [
  route('GET', 'auth/config', (c) => c.send(200, c.app.auth.config())),
  route('GET', 'auth/session', (c) => {
    const auth = c.app.auth;
    // `teams` lets the UI offer team administration; route permissions are checked on the server.
    // `accounts`: the person's linked code host accounts, which the account menu lists; `linkedBy` marks one an administrator linked (it does not sign in).
    const person = (user: AuthUser, method: string) => ({ id: user.id, name: user.name, ...(user.email ? { email: user.email } : {}), ...(user.login ? { login: user.login } : {}), admin: user.admin, method, teams: c.app.directory ? c.app.directory.teamRoles(user) : [],
      accounts: user.identities.filter((identity) => identity.method !== OIDC_METHOD).map((identity) => ({ method: identity.method, ...(identity.login ? { login: identity.login } : {}), ...(identity.linkedBy ? { linkedBy: identity.linkedBy } : {}) })) });
    // The CLI and the desktop app connect with an API token as a bearer: who it acts for, without a cookie or CSRF token.
    const bearer = bearerToken(c.request), verified = bearer === undefined ? undefined : auth.tokens?.verify(bearer);
    if (verified) {
      const { token, user } = verified;
      return c.send(200, { ...auth.config(), user: user ? person(user, 'api-token') : null, token: { id: token.id, kind: token.kind, name: token.name, scopes: token.scopes, ...(token.teamId ? { teamId: token.teamId, role: token.role } : {}), ...(token.expiresAt ? { expiresAt: token.expiresAt } : {}) } });
    }
    const found = auth.session(c.request);
    return c.send(200, { ...auth.config(), user: found ? person(found.user, found.session.method) : null,
      ...(found ? { csrfToken: found.session.csrf, expiresAt: new Date(found.session.expiresAt).toISOString() } : {}) });
  }),
  route('POST', 'auth/token', async (c) => {
    const auth = c.app.auth, body = await c.body() as { token?: unknown; method?: unknown } | null;
    const result = await auth.tokenSignIn(body?.token, body?.method, c.request.socket.remoteAddress ?? 'unknown');
    if ('start' in result) { setCookie(c.response, auth.loginCookie, result.start.state, { secure: auth.secure, maxAgeSeconds: LOGIN_COOKIE_SECONDS }); return c.send(200, { redirect: result.start.location }); }
    sessionCookie(auth, c.response, result.session);
    return c.send(200, { signedIn: true });
  }),
  // Linking a code host account starts like a sign-in with the host, from the signed-in person's session (with its CSRF token).
  route('POST', 'auth/link/:method', async (c) => {
    const auth = c.app.auth, start = await auth.startLink(c.principal, c.args.method!);
    setCookie(c.response, auth.loginCookie, start.state, { secure: auth.secure, maxAgeSeconds: LOGIN_COOKIE_SECONDS });
    return c.send(200, { redirect: start.location });
  }),
  route('POST', 'auth/logout', async (c) => {
    await c.app.auth.signOut(c.request);
    sessionCookie(c.app.auth, c.response, null);
    return c.ok();
  }),
];

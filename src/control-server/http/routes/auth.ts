import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Authentication } from '../../auth/authentication.js';
import { SignInError } from '../../auth/oidc.js';
import { readCookie, setCookie } from '../request.js';
import type { RouteContext, RouteHandler } from './context.js';

/**
 * Sign-in over HTTP. The browser navigates to /auth/login/<method> and comes back to /auth/callback/<method> (outside
 * /api, because the identity provider's redirect is a cross-site navigation); the UI reads /api/auth/* as JSON.
 */

/** API requests answered before authentication: the sign-in page needs them while nobody is signed in. */
export const PUBLIC_AUTH_REQUESTS: ReadonlySet<string> = new Set(['GET /api/auth/config', 'GET /api/auth/session', 'POST /api/auth/token']);
const LOGIN_COOKIE_SECONDS = 10 * 60;

function sessionCookie(auth: Authentication, response: ServerResponse, id: string | null): void {
  setCookie(response, auth.sessionCookie, id ?? '', { secure: auth.secure, maxAgeSeconds: id ? (auth.options?.sessionHours ?? 12) * 60 * 60 : 0 });
}
function redirect(response: ServerResponse, location: string): void {
  response.writeHead(302, { Location: location, 'Cache-Control': 'no-store' }); response.end();
}
/** A failed sign-in returns to the app with only a reason code, which the sign-in dialog explains. */
const failure = (error: unknown): string => `/?sign-in-error=${error instanceof SignInError ? error.reason : 'invalid'}`;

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
  const state = readCookie(request, auth.loginCookie);
  setCookie(response, auth.loginCookie, '', { secure: auth.secure, maxAgeSeconds: 0 });
  try {
    const { id } = await auth.complete(method, url.searchParams, state);
    sessionCookie(auth, response, id);
    redirect(response, '/');
  } catch (error) { auth.failed(method, error); redirect(response, failure(error)); }
  return true;
}

/** /api/auth/*: the sign-in configuration, the current session, token sign-in and sign-out. */
export const authRoutes: Record<string, RouteHandler> = {
  async auth(c: RouteContext) {
    const auth = c.app.auth;
    if (c.method === 'GET' && c.id === 'config' && !c.action) return c.send(200, auth.config());
    if (c.method === 'GET' && c.id === 'session' && !c.action) {
      const found = auth.session(c.request);
      // `teams` lets the UI offer team administration; route permissions are checked on the server.
      const teams = found && c.app.directory ? c.app.directory.teamRoles(found.user) : [];
      return c.send(200, { ...auth.config(), user: found ? { id: found.user.id, name: found.user.name, ...(found.user.email ? { email: found.user.email } : {}), ...(found.user.login ? { login: found.user.login } : {}), admin: found.user.admin, method: found.session.method, teams } : null,
        ...(found ? { csrfToken: found.session.csrf, expiresAt: new Date(found.session.expiresAt).toISOString() } : {}) });
    }
    if (c.method === 'POST' && c.id === 'token' && !c.action) {
      const body = await c.body() as { token?: unknown; method?: unknown } | null;
      const result = await auth.tokenSignIn(body?.token, body?.method, c.request.socket.remoteAddress ?? 'unknown');
      if ('start' in result) { setCookie(c.response, auth.loginCookie, result.start.state, { secure: auth.secure, maxAgeSeconds: LOGIN_COOKIE_SECONDS }); return c.send(200, { redirect: result.start.location }); }
      sessionCookie(auth, c.response, result.session);
      return c.send(200, { signedIn: true });
    }
    if (c.method === 'POST' && c.id === 'logout' && !c.action) {
      await auth.signOut(c.request);
      sessionCookie(auth, c.response, null);
      return c.ok();
    }
    return false;
  },
};

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ControlService } from '../../service.js';
import type { PluginManager } from '../../plugins.js';
import type { TokenUsageMonitor } from '../../token-usage.js';
import type { ProviderDetector } from '../../provider-detection.js';
import type { ErrorLog } from '../../error-log.js';
import type { Authentication, Principal } from '../../auth/authentication.js';
import type { Directory } from '../../auth/directory.js';
import type { ProviderCredentials } from '../../auth/provider-credentials.js';
import type { Access, Permissions } from '../../auth/permissions.js';
import type { StateStream } from '../state-stream.js';
import { readJsonBody, sendJson } from '../request.js';

/** What the API routes work with; built once by the server. */
export interface RouteServices {
  service: ControlService; plugins: PluginManager; tokenUsage: TokenUsageMonitor; providerDetector: ProviderDetector; errorLog: ErrorLog; auth: Authentication;
  /** Users, teams and roles; only with sign-in (multi-user mode). */
  directory: Directory | undefined;
  /** Teams' provider credentials; only with sign-in. */
  credentials: ProviderCredentials | undefined;
  /** Who may do what (auth/permissions.ts); every route passes its check before it runs. */
  permissions: Permissions;
  /** The `/api/events` feed, filtered for each listener. */
  stream: StateStream;
  /** Reports, or with `install` installs, the bundled plugin development skill. */
  pluginSkill(install: boolean, force?: boolean): Promise<unknown>;
}

/** One API request split as /api/<resource>/<id>/<action>/<parts[4]>/...; `args` holds the named segments of its route. */
export class RouteContext {
  readonly parts: string[]; readonly resource: string | undefined; readonly id: string | undefined; readonly action: string | undefined;
  readonly query: URLSearchParams;
  /** Who sent the request; set by the server before a route runs. Public sign-in requests stay `anonymous`. */
  principal: Principal = { kind: 'anonymous' };
  /** The values of the route pattern's `:name` segments, such as `args.task` for `tasks/:task`; set when the route is found. */
  args: Readonly<Record<string, string>> = {};
  constructor(readonly request: IncomingMessage, readonly response: ServerResponse, readonly url: URL, readonly path: string, readonly method: string, readonly app: RouteServices) {
    this.parts = path.split('/').filter(Boolean); this.resource = this.parts[1]; this.id = this.parts[2]; this.action = this.parts[3]; this.query = url.searchParams;
  }
  get service(): ControlService { return this.app.service; }
  private principalAccess: Access | undefined;
  /** What the principal may see; list routes show only these projects and their records. */
  get access(): Access { return this.principalAccess ??= this.app.permissions.access(this.principal); }
  private parsedBody: Promise<unknown> | undefined;
  /** The JSON body, read once: a permission check may read it before the route. `maximum` raises the default 2 MiB limit for uploads. */
  body(maximum?: number): Promise<unknown> { return this.parsedBody ??= readJsonBody(this.request, maximum); }
  /** The JSON body if the route or its permission check read it; never starts reading (the audit record reads it after the route). */
  readBody(): Promise<unknown> | undefined { return this.parsedBody; }
  /** The value the route answered with (`send`), for the audit record of a created record. */
  reply: unknown;
  /** Query parameters as a plain object, for list and page options. */
  params(): Record<string, string> { return Object.fromEntries(this.query); }
  /** Sends a JSON reply; returns true so a route can `return c.send(...)`. */
  send(code: number, value: unknown): true { this.reply = value; sendJson(this.response, code, value); return true; }
  ok(): true { return this.send(200, { ok: true }); }
}

/**
 * One API route: `method` and a `path` pattern after /api/ (http/route-pattern.ts), such as `tasks/:task/run`. Who may
 * call it is declared in route-permissions.ts; a route without a declaration is refused for everyone.
 */
export interface Route { readonly method: string; readonly path: string; handle(c: RouteContext): Promise<unknown> }
/** Declares a route; the handler answers through `c.send` and may throw a ControlError. */
export const route = (method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, handle: (c: RouteContext) => Promise<unknown> | unknown): Route => ({ method, path, handle: async (c) => handle(c) });
/** The key routes and their permissions share: `GET tasks/:task`. */
export const routeKey = (route: Pick<Route, 'method' | 'path'>): string => `${route.method} ${route.path}`;

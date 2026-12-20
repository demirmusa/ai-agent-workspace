import { compareSpecificity, matchPath, patternParts } from '../route-pattern.js';
import { routeKey, type Route } from './context.js';
import { systemRoutes } from './system.js';
import { catalogRoutes } from './catalog.js';
import { pluginRoutes } from './plugins.js';
import { projectRoutes } from './projects.js';
import { taskRunRoutes } from './tasks.js';
import { authRoutes } from './auth.js';
import { directoryRoutes } from './directory.js';
import { tokenRoutes } from './tokens.js';
import { auditRoutes } from './audit.js';
import { journalRoutes } from './journal.js';

/** Every route of the control API; each resource has exactly one owner module. */
export const API_ROUTES: readonly Route[] = [...systemRoutes, ...catalogRoutes, ...pluginRoutes, ...projectRoutes, ...taskRunRoutes, ...authRoutes, ...directoryRoutes, ...tokenRoutes, ...auditRoutes, ...journalRoutes];

/** Finds the route of a request: the most specific pattern of its method that matches (route-pattern.ts). */
export class Router {
  private readonly byMethod = new Map<string, { route: Route; parts: string[] }[]>();
  constructor(readonly routes: readonly Route[] = API_ROUTES) {
    const keys = new Set<string>();
    for (const route of routes) {
      const key = routeKey(route);
      if (keys.has(key)) throw new Error(`Route ${key} is declared twice.`);
      keys.add(key);
      const list = this.byMethod.get(route.method) ?? [];
      list.push({ route, parts: patternParts(route.path) }); this.byMethod.set(route.method, list);
    }
    for (const list of this.byMethod.values()) list.sort((a, b) => compareSpecificity(a.parts, b.parts));
  }
  /** The route and its named segments for a method and the path's segments after /api/. */
  find(method: string, path: readonly string[]): { route: Route; args: Record<string, string> } | undefined {
    for (const { route, parts } of this.byMethod.get(method) ?? []) {
      const args = matchPath(parts, path);
      if (args) return { route, args };
    }
    return undefined;
  }
}

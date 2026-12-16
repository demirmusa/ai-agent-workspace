/**
 * Path patterns of the control API, plugin routes and run token grants: segments separated by `/`, where `:name`
 * matches one segment and `*` matches the rest of the path (also nothing). The one matcher every route table uses.
 */

/** A pattern's segments; leading, trailing and doubled slashes do not count. */
export const patternParts = (pattern: string): string[] => pattern.split('/').filter(Boolean);

/** The values of the pattern's `:name` segments (and `*` for the rest), or null when the path does not match. */
export function matchPath(pattern: readonly string[], path: readonly string[]): Record<string, string> | null {
  const values: Record<string, string> = {};
  for (let index = 0; index < pattern.length; index++) {
    const part = pattern[index]!;
    if (part === '*') { values['*'] = path.slice(index).join('/'); return values; }
    const segment = path[index]; if (segment === undefined) return null;
    if (part.startsWith(':')) values[part.slice(1)] = segment; else if (part !== segment) return null;
  }
  return pattern.length === path.length ? values : null;
}

/**
 * Orders patterns that match the same path: at the first segment where they differ, a fixed name wins over a `:name`,
 * which wins over `*`. So `tasks/search` is found before `tasks/:task`, whatever order the routes were declared in.
 */
export function compareSpecificity(a: readonly string[], b: readonly string[]): number {
  const rank = (part: string | undefined): number => part === undefined ? 3 : part === '*' ? 2 : part.startsWith(':') ? 1 : 0;
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = rank(a[index]) - rank(b[index]);
    if (difference) return difference;
  }
  return 0;
}

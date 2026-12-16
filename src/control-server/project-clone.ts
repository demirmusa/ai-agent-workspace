import { existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gitAuthUrl, gitClone, gitQuery, type GitAuthResolver } from './git.js';
import { ControlError } from './types.js';

/**
 * Projects added by cloning a repository URL: which URLs may be cloned, which folder of the managed projects root a
 * clone goes to, and the clone itself. The service clones with the code host's credentials (git.ts askpass), so a URL
 * never carries them.
 */

/** A repository URL the service may clone and the folder name it suggests. */
export interface CloneSource { url: string; name: string }
/** What a clone left: its folder and the branch its HEAD names (empty for an empty repository). */
export interface ClonedRepository { path: string; head: string; headExists: boolean }

const MAX_URL = 2_048;
const FOLDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** Device names Windows refuses as folder names, with or without an extension. */
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;
/** Folders with the suggested name and a numeric suffix tried before giving up. */
const MAX_SUFFIX = 100;

/**
 * The URL to clone and the folder name it suggests. Only HTTPS (plain HTTP only to this computer) without a user name or
 * password in it, without a query, fragment, whitespace or backslash; it must name a repository path.
 */
export function cloneSource(value: unknown): CloneSource {
  if (typeof value !== 'string' || !value.trim()) throw new ControlError('clone.url is required.');
  const url = value.trim();
  if (url.length > MAX_URL || /[\s\\\u0000-\u001f\u007f]/.test(url)) throw new ControlError('clone.url is not a valid repository URL.');
  if (!gitAuthUrl(url)) throw new ControlError('clone.url must be an HTTPS URL without a user name or password (plain HTTP only from this computer). Credentials come from the code host, never from the URL.');
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new ControlError('clone.url is not a valid repository URL.'); }
  if (parsed.search || parsed.hash || url.includes('?') || url.includes('#')) throw new ControlError('clone.url must not have a query or fragment.');
  const last = parsed.pathname.split('/').filter(Boolean).at(-1);
  if (!last) throw new ControlError('clone.url names no repository.');
  let name = last;
  try { name = decodeURIComponent(last); } catch { /* The raw segment is sanitized below. */ }
  return { url, name: cloneFolderName(name.replace(/\.git$/i, '')) };
}

/**
 * A folder name in the projects root: letters, digits, dot, dash and underscore, starting with a letter or digit, never
 * ending with a dot and never a Windows device name. `chosen` names are checked as given; names taken from a URL are
 * made to fit.
 */
export function cloneFolderName(value: string, chosen = false): string {
  if (chosen) {
    if (!FOLDER.test(value) || value.endsWith('.') || WINDOWS_DEVICE.test(value)) throw new ControlError('clone.folder must be one folder name of letters, digits, ".", "-" or "_" (at most 100), starting with a letter or digit.');
    return value;
  }
  let name = value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 90).replace(/[.]+$/, '');
  if (!name) name = 'repository';
  return WINDOWS_DEVICE.test(name) ? `${name.replace(/\./g, '-')}-repository` : name;
}

/** Path comparison as the file system does it: case-insensitive on Windows. */
const pathKey = (path: string): string => process.platform === 'win32' ? path.toLowerCase() : path;

/**
 * Clones into the managed projects root. A folder that exists or is being cloned into is never used: a chosen folder
 * fails, a suggested name gets -2, -3… A failed clone leaves no folder behind.
 */
export class ProjectCloner {
  private readonly cloning = new Set<string>();
  constructor(private readonly root: () => string, private readonly gitAuth: GitAuthResolver | undefined) {}

  /** The folder a clone of `name` goes to: always a direct child of the projects root. */
  target(name: string, chosen: boolean): string {
    const configured = this.root();
    mkdirSync(configured, { recursive: true });
    const root = realpathSync.native(configured);
    for (let index = 1; index <= (chosen ? 1 : MAX_SUFFIX); index++) {
      const path = join(root, index === 1 ? name : `${name}-${index}`);
      if (dirname(path) !== root) throw new ControlError('The clone folder must be inside the projects root.');
      if (!existsSync(path) && !this.cloning.has(pathKey(path))) return path;
    }
    throw new ControlError(chosen ? `The folder ${name} already exists in the projects root. Choose another folder name.` : `Folders named ${name} already exist in the projects root. Choose a folder name.`, 409);
  }

  /** Clones `source` into a new folder of the projects root (`folder` when given) and hands it to `use`; when `use` throws, the folder is removed again. */
  async clone<T>(source: CloneSource, folder: string | undefined, use: (repository: ClonedRepository) => T): Promise<T> {
    const path = this.target(folder ?? source.name, folder !== undefined), key = pathKey(path);
    this.cloning.add(key);
    try {
      try { await gitClone(source.url, path, this.gitAuth); }
      catch (error) { throw new ControlError(cloneFailure(source.url, (error as Error).message), (error as ControlError).statusCode ?? 409); }
      const head = gitQuery(path, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
      const headExists = !!head && !!gitQuery(path, ['rev-parse', '--verify', '--quiet', `refs/heads/${head}^{commit}`]);
      return use({ path, head, headExists });
    } catch (error) {
      rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      throw error;
    } finally { this.cloning.delete(key); }
  }
}

/** A clone error for people: Git's own (already without credentials) and, when Git could not sign in, what to do about it. */
function cloneFailure(url: string, message: string): string {
  const unauthenticated = /could not read (?:Username|Password)|Authentication failed|terminal prompts disabled|returned error: 40[13]|Repository not found/i.test(message);
  return `Could not clone ${url}. ${message}${unauthenticated ? '\nCheck the URL, and give the service access to the repository through its code host (Settings → Git, or the host\'s token on a server).' : ''}`;
}

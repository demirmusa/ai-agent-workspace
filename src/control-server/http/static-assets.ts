import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { createHash } from 'node:crypto';
import { packageResource } from '../../shared/core/assets.js';
import { isPathInside } from '../../shared/core/paths.js';
import { IMAGE_CONTENT_TYPES } from '../../shared/core/media-types.js';
import { ControlError } from '../types.js';
import { BUNDLE_PAGE, BUNDLE_PREFIX, UiBundle, stampPage, stampedUrls } from './ui-bundle.js';
import { NATIVE_CONTRACT } from '../../shared/contract/native-contract.js';

/**
 * Serves the control UI (or its production bundle), its vendor libraries and plugin files with validators, so a reload
 * costs only 304 replies. The separate UI server (`aiws control ui`, rust/crates/aiws-ui) serves the same files by the
 * same tables of the contract.
 */
const assets = NATIVE_CONTRACT.staticAssets;
const CONTENT_TYPES: Readonly<Record<string, string>> = { ...assets.contentTypes, ...IMAGE_CONTENT_TYPES };
const VENDOR: Readonly<Record<string, string>> = assets.vendor;
/** Monaco loads its own modules, workers and stylesheet by name, so its whole browser build (`monaco.root`) is served under one prefix. */
const MONACO = assets.monaco;
/** Plugin files: /plugins/<id>/<version stamp>/<path>; the stamp only changes the URL so updated modules are not served from cache. */
const PLUGIN_ASSET = new RegExp(assets.pluginAssetPattern);
/**
 * Paths the control service answers itself, also when it serves no UI: its API (WebSockets included), its sign-in pages
 * and the files of installed plugins. A separate UI server (`aiws control ui`) forwards exactly these to it.
 * `shared/contract/vectors/service-paths.json` holds the cases both run.
 */
export function isServicePath(path: string): boolean {
  return assets.servicePathPrefixes.some((prefix) => path.startsWith(prefix)) || PLUGIN_ASSET.test(path);
}
const COMPRESSIBLE = new Set(assets.compressible);
const CACHE_LIMITS = assets.cacheLimits;
const gzipAsync = promisify(gzip);
const GZIP = new RegExp(assets.gzipPattern, 'i');
const notFound = (): ControlError => new ControlError('UI asset not found. Build/install the control center assets.', 404);
const moduleLookup = createRequire(import.meta.url).resolve;

/**
 * A file of a vendor package (`vendor` and `monaco.root` of the contract, paths below `node_modules`): in the first
 * `node_modules` folder up from here that has it, as Node.js looks up packages; the UI server looks it up the same way
 * from its package. Undefined when no folder has it.
 */
function moduleFile(relative: string): string | undefined {
  return (moduleLookup.paths(relative) ?? []).map((folder) => resolve(folder, relative)).find((file) => existsSync(file));
}

/** `bytes` reserves room for the gzip copy made on first compressed request. */
interface CachedAsset { tag: string; body: Promise<Buffer>; gzip?: Promise<Buffer>; bytes: number }

export class StaticAssets {
  private readonly cache = new Map<string, CachedAsset>();
  private cachedBytes = 0;
  private readonly vendor = new Map<string, string>();
  private readonly bundle: UiBundle | undefined;

  /**
   * `pluginAsset` maps an installed plugin's id and relative path to its file. `bundleDirectory` holds the production
   * bundle (`dist/ui-bundle`) with its built page; without it, or while it is out of date, the source page is served,
   * which names the individual files.
   */
  constructor(private readonly root: string, private readonly pluginAsset: (id: string, path: string) => Promise<string>, bundleDirectory?: string) {
    this.bundle = bundleDirectory ? new UiBundle(bundleDirectory, (url) => this.file(url)) : undefined;
  }

  /** The file served for a page URL (also how the build finds the vendor files and icons the page names). */
  async file(path: string): Promise<string> {
    const vendor = VENDOR[path];
    if (vendor) return this.vendorFile(path, vendor);
    if (path.startsWith(MONACO.prefix)) {
      const root = this.vendorFile(MONACO.prefix, MONACO.root);
      const file = resolve(root, path.slice(MONACO.prefix.length));
      if (!isPathInside(root, file)) throw new ControlError('Invalid asset path.', 403);
      return file;
    }
    const plugin = PLUGIN_ASSET.exec(path);
    if (plugin) return this.pluginAsset(plugin[1]!, plugin[2]!);
    if (this.bundle && path.startsWith(BUNDLE_PREFIX)) return this.bundle.file(path);
    const file = resolve(this.root, path === '/' ? BUNDLE_PAGE : path.slice(1));
    if (!isPathInside(this.root, file)) throw new ControlError('Invalid asset path.', 403);
    return file;
  }

  /** A vendor file, looked up once it is found; one that is not installed is not found (404). */
  private vendorFile(url: string, relative: string): string {
    let file = this.vendor.get(url);
    if (!file) {
      file = moduleFile(relative);
      if (!file) throw notFound();
      this.vendor.set(url, file);
    }
    return file;
  }

  /**
   * Files are revalidated (`no-cache`), so edited UI files show on the next load; unchanged ones answer 304. The page itself
   * names every local script, stylesheet and icon with a `?v=` stamp (`stampPage`), and a stamped URL is cached for good: a
   * reload reads them from the browser cache instead of waiting for hundreds of 304s. The built page is served as the build
   * wrote it; only the source page, served while the bundle is out of date, is stamped here.
   */
  async serve(request: IncomingMessage, response: ServerResponse, path: string, versioned = false): Promise<void> {
    const method = request.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') throw new ControlError('Method not allowed.', 405);
    const page = path === '/' || path === `/${BUNDLE_PAGE}`, built = page ? await this.bundle?.page() : undefined;
    const file = built ?? await this.file(page ? `/${BUNDLE_PAGE}` : path), info = await stat(file).catch(() => undefined);
    if (!info?.isFile()) throw notFound();
    const pageBody = built ? await readFile(built) : page ? await this.stampedPage(file) : undefined;
    const extension = extname(file).toLowerCase(), size = pageBody?.length ?? info.size;
    const compress = COMPRESSIBLE.has(extension) && size >= CACHE_LIMITS.compressMin && GZIP.test(String(request.headers['accept-encoding'] ?? ''));
    // The page follows the files it stamps, so only its content validates it.
    const version = pageBody ? `p${createHash('sha1').update(pageBody).digest('base64url').slice(0, 16)}` : `${info.size.toString(36)}-${Math.floor(info.mtimeMs).toString(36)}`;
    const tag = `W/"${version}${compress ? '-gz' : ''}"`;
    const headers: Record<string, string> = { 'Content-Type': CONTENT_TYPES[extension] ?? 'application/octet-stream', 'Cache-Control': versioned && !page ? 'public, max-age=31536000, immutable' : 'no-cache', ETag: tag,
      ...(page ? {} : { 'Last-Modified': info.mtime.toUTCString() }), ...(COMPRESSIBLE.has(extension) ? { Vary: 'Accept-Encoding' } : {}) };
    if (fresh(request, tag, page ? Number.NaN : info.mtimeMs)) { response.writeHead(304, headers); response.end(); return; }
    if (method === 'HEAD' && !compress) { response.writeHead(200, { ...headers, 'Content-Length': String(size) }); response.end(); return; }
    const asset: CachedAsset = pageBody ? { tag, body: Promise.resolve(pageBody), bytes: pageBody.length } : this.load(file, tag.replace(/-gz"$/, '"'), info.size);
    let body = await asset.body;
    if (compress) {
      asset.gzip ??= gzipAsync(body);
      try { body = await asset.gzip; } catch (error) { delete asset.gzip; throw error; }
      headers['Content-Encoding'] = 'gzip';
    }
    headers['Content-Length'] = String(body.length);
    response.writeHead(200, headers); response.end(method === 'HEAD' ? undefined : body);
  }

  /** The source page with a `?v=<size>-<mtime>` stamp on every local script, stylesheet and icon it names. */
  private async stampedPage(file: string): Promise<Buffer> {
    const html = (await readFile(file)).toString('utf8');
    const stamps = new Map(await Promise.all(stampedUrls(html).map(async (url): Promise<[string, string]> => {
      const info = await this.file(url).then((path) => stat(path)).catch(() => undefined);
      return [url, info?.isFile() ? `${info.size.toString(36)}-${Math.floor(info.mtimeMs).toString(36)}` : ''];
    })));
    return Buffer.from(stampPage(html, stamps));
  }

  /** File contents, kept in a small LRU cache keyed by the file's size and modification time. */
  private load(file: string, tag: string, size: number): CachedAsset {
    const cached = this.cache.get(file);
    if (cached?.tag === tag) { this.cache.delete(file); this.cache.set(file, cached); return cached; }
    if (cached) this.forget(file, cached);
    // Reserve the entry before yielding. Concurrent requests share the same read and gzip and count it once.
    const asset: CachedAsset = { tag, bytes: size * 2, body: readFile(file).then((body) => {
      if (body.length !== size && this.cache.get(file) === asset) this.forget(file, asset);
      return body;
    }, () => {
      if (this.cache.get(file) === asset) this.forget(file, asset);
      throw notFound();
    }) };
    if (size > CACHE_LIMITS.fileBytes) return asset;
    this.cache.set(file, asset); this.cachedBytes += asset.bytes;
    for (const [key, entry] of this.cache) { if (this.cache.size <= CACHE_LIMITS.entries && this.cachedBytes <= CACHE_LIMITS.bytes) break; this.forget(key, entry); }
    return asset;
  }
  private forget(file: string, entry: CachedAsset): void { this.cache.delete(file); this.cachedBytes -= entry.bytes; }
}

/**
 * The UI's files as the control service serves them: `staticDir` (default: the package's control-ui) with its production
 * bundle `uiBundleDir` (default: the package's dist/ui-bundle unless `staticDir` names other files; `bundleEnv` of the
 * contract set to off serves the individual files even when a current bundle exists).
 */
export async function uiAssets(options: { staticDir?: string | undefined; uiBundleDir?: string | undefined }, pluginAsset: (id: string, path: string) => Promise<string>): Promise<StaticAssets> {
  const bundleDir = process.env[assets.bundleEnv] === 'off' ? undefined : options.uiBundleDir ?? (options.staticDir ? undefined : await packageResource('dist', 'ui-bundle'));
  return new StaticAssets(resolve(options.staticDir ?? await packageResource('control-ui')), pluginAsset, bundleDir && resolve(bundleDir));
}

/** True when the browser's copy is current: a matching ETag, or (without one) a Last-Modified that is not older. */
function fresh(request: IncomingMessage, tag: string, modifiedMs: number): boolean {
  const match = request.headers['if-none-match'];
  if (match) return match.split(',').some((value) => value.trim() === tag || value.trim() === '*');
  const since = Date.parse(String(request.headers['if-modified-since'] ?? ''));
  return Number.isFinite(since) && Math.floor(modifiedMs / 1000) * 1000 <= since;
}

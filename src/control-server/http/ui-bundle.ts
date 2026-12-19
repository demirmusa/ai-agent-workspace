import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { isPathInside } from '../../shared/core/paths.js';
import { ControlError } from '../types.js';
import { NATIVE_CONTRACT } from '../../shared/contract/native-contract.js';

/**
 * The production bundle of the control UI, as a server reads it. `index.html` names every classic script and stylesheet
 * in load order, and it stays the only list: `npm run build` (`scripts/ui-bundle.ts`, the only code that reads or rewrites
 * the page's tags) joins each run of consecutive local files of one kind into one minified file with a source map, and
 * writes them under `dist/ui-bundle` (served at `/bundle/`) together with the page naming them (`index.html`) and a
 * manifest. A server never parses the page: it serves files and applies one rule.
 *
 * The rule: the built page is served while the manifest has this version and every entry of its `hashes` still holds,
 * that is, the file the UI serves for each page URL there (the source `/index.html` and every bundled file) has that
 * content hash (`assetHash`). Otherwise, or without a manifest or a built page, the source `index.html` is served, which
 * names the separate files. So an edited file, or a file added to or moved in `index.html`, is served on its own at the
 * next reload without a build. Either page then gets the same `?v=` stamps (static-assets.ts).
 */
export const BUNDLE_PREFIX = NATIVE_CONTRACT.staticAssets.bundlePrefix;
export const BUNDLE_MANIFEST = NATIVE_CONTRACT.staticAssets.bundleManifest;
export const BUNDLE_MANIFEST_VERSION = NATIVE_CONTRACT.staticAssets.bundleManifestVersion;
/** The built page's name in the bundle folder; the source page's URL is `/` + the same name. */
export const BUNDLE_PAGE = NATIVE_CONTRACT.staticAssets.bundlePage;

export type AssetKind = 'script' | 'style';
/** `bundles` lists each bundle file and the page URLs it holds; `hashes` maps each source page URL to its content hash. */
export interface BundleManifest { version: typeof BUNDLE_MANIFEST_VERSION; bundles: { kind: AssetKind; url: string; sources: string[] }[]; hashes: Record<string, string> }

/** The content hash the manifest keeps per source file: SHA-256, base64url without padding. */
export const assetHash = (content: Buffer | string): string => createHash('sha256').update(content).digest('base64url');

/** A built bundle on disk, and whether it still matches the files it was built from. */
export class UiBundle {
  private manifest: { key: string; value: BundleManifest | undefined } | undefined;
  private readonly hashes = new Map<string, { key: string; hash: string }>();

  /** `source` maps a page URL to the file the UI serves for it. */
  constructor(readonly directory: string, private readonly source: (url: string) => Promise<string>) {}

  /** The bundle file for a `/bundle/` URL. */
  file(path: string): string {
    const file = resolve(this.directory, path.slice(BUNDLE_PREFIX.length));
    if (!isPathInside(this.directory, file)) throw new ControlError('Invalid asset path.', 403);
    return file;
  }

  /** The built page while the bundle is current (see the rule above), else undefined: serve the source page. */
  async page(): Promise<string | undefined> {
    const manifest = await this.read(), page = resolve(this.directory, BUNDLE_PAGE);
    if (!manifest || !(await stat(page).catch(() => undefined))?.isFile()) return undefined;
    const current = await Promise.all(Object.entries(manifest.hashes).map(async ([url, hash]) => await this.hash(url).catch(() => undefined) === hash));
    return current.every(Boolean) ? page : undefined;
  }

  private async read(): Promise<BundleManifest | undefined> {
    const file = resolve(this.directory, BUNDLE_MANIFEST), info = await stat(file).catch(() => undefined);
    if (!info?.isFile()) return undefined;
    const key = `${info.size}-${info.mtimeMs}`;
    if (this.manifest?.key !== key) {
      let value: BundleManifest | undefined;
      try { const parsed = JSON.parse(await readFile(file, 'utf8')) as BundleManifest; if (parsed.version === BUNDLE_MANIFEST_VERSION) value = parsed; } catch { value = undefined; }
      this.manifest = { key, value };
    }
    return this.manifest.value;
  }

  /** A file's content hash, read again only when its size or modification time changed. */
  private async hash(url: string): Promise<string> {
    const file = await this.source(url), info = await stat(file), key = `${info.size}-${info.mtimeMs}`;
    const cached = this.hashes.get(url);
    if (cached?.key === key) return cached.hash;
    const hash = assetHash(await readFile(file));
    this.hashes.set(url, { key, hash });
    return hash;
  }
}

import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { isPathInside } from '../../shared/core/paths.js';
import { ControlError } from '../types.js';
import { NATIVE_CONTRACT } from '../../shared/contract/native-contract.js';

/**
 * The production bundle of the control UI. `index.html` names every classic script and stylesheet in load order, and it
 * stays the only list: `npm run build` (`scripts/build-ui.ts`) joins each run of consecutive local files of one kind into
 * one minified file with a source map under `dist/ui-bundle`, served at `/bundle/`. The page names the bundle only while
 * the files it was built from are unchanged, so an edited file is served on its own at the next reload without a build.
 */
export const BUNDLE_PREFIX = NATIVE_CONTRACT.staticAssets.bundlePrefix;
export const BUNDLE_MANIFEST = NATIVE_CONTRACT.staticAssets.bundleManifest;

export type AssetKind = 'script' | 'style';
/** A script or stylesheet tag of the page, in document order. `local` ones are bundled: classic scripts and stylesheets of the UI itself. */
export interface PageAsset { kind: AssetKind; url: string | undefined; local: boolean; tag: string; start: number; end: number }
/** Consecutive local files of one kind with the same tag attributes, served as the bundle file `url`. */
export interface BundleGroup { kind: AssetKind; url: string; sources: string[]; assets: PageAsset[] }
export interface BundleManifest { version: 1; bundles: { kind: AssetKind; url: string; sources: string[] }[]; hashes: Record<string, string> }

// Comments are matched only so that a tag inside one is skipped. Inline scripts and styles count as tags without a URL.
const TAGS = /<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script\s*>|<style\b[^>]*>[\s\S]*?<\/style\s*>|<link\b[^>]*>/gi;
const attribute = (tag: string, name: string): string | undefined => new RegExp(`\\s${name}\\s*=\\s*"([^"]*)"`, 'i').exec(tag.slice(0, tag.indexOf('>') + 1))?.[1];

/** Vendor libraries (`/vendor/`) and other origins are never bundled; neither are module scripts, which have scopes of their own. */
export function isLocalAsset(url: string): boolean {
  return url.startsWith('/') && !url.startsWith('//') && !url.startsWith('/vendor/') && !url.startsWith(BUNDLE_PREFIX);
}

/** Every script and stylesheet tag of the page, in document order. */
export function pageAssets(html: string): PageAsset[] {
  const assets: PageAsset[] = [];
  for (const match of html.matchAll(TAGS)) {
    const tag = match[0], start = match.index, end = start + tag.length, name = /^<(\w+)/.exec(tag)?.[1]?.toLowerCase();
    if (name === 'script') {
      const url = attribute(tag, 'src'), type = attribute(tag, 'type');
      assets.push({ kind: 'script', url, local: Boolean(url && isLocalAsset(url) && (!type || /^(text|application)\/javascript$/i.test(type))), tag, start, end });
    } else if (name === 'style') assets.push({ kind: 'style', url: undefined, local: false, tag, start, end });
    else if (name === 'link' && attribute(tag, 'rel')?.toLowerCase() === 'stylesheet') {
      const url = attribute(tag, 'href');
      assets.push({ kind: 'style', url, local: Boolean(url && isLocalAsset(url) && !attribute(tag, 'media')), tag, start, end });
    }
  }
  return assets;
}

/**
 * The bundles of the page: each run of local files of one kind becomes one file, placed where the run's first tag was.
 * Any other tag of the same kind (a vendor library, an inline style) ends the run, so the load order and the cascade stay
 * exactly as `index.html` gives them. The first script bundle is `/bundle/ui.js`, the next `/bundle/ui-2.js`.
 */
export function bundleGroups(html: string): BundleGroup[] {
  const groups: BundleGroup[] = [], open = new Map<AssetKind, { group: BundleGroup; signature: string }>(), counts = new Map<AssetKind, number>();
  for (const asset of pageAssets(html)) {
    if (!asset.local || !asset.url) { open.delete(asset.kind); continue; }
    const signature = asset.tag.replace(asset.url, ''), current = open.get(asset.kind);
    if (current?.signature === signature) { current.group.sources.push(asset.url); current.group.assets.push(asset); continue; }
    const count = (counts.get(asset.kind) ?? 0) + 1; counts.set(asset.kind, count);
    const group: BundleGroup = { kind: asset.kind, url: `${BUNDLE_PREFIX}ui${count > 1 ? `-${count}` : ''}.${asset.kind === 'script' ? 'js' : 'css'}`, sources: [asset.url], assets: [asset] };
    groups.push(group); open.set(asset.kind, { group, signature });
  }
  return groups;
}

/** The page naming the bundles: each group's first tag points at its bundle, the group's other tags (and their lines) are gone. */
export function bundledPage(html: string, groups: BundleGroup[]): string {
  const edits = groups.flatMap((group) => group.assets.map((asset, index) => ({ asset, replacement: index ? '' : asset.tag.replace(asset.url!, group.url) })))
    .sort((left, right) => left.asset.start - right.asset.start);
  let page = '', position = 0;
  for (const { asset, replacement } of edits) {
    let start = asset.start, end = asset.end;
    if (!replacement) {
      // A removed tag alone on its line takes the line with it.
      const lineStart = html.lastIndexOf('\n', start - 1) + 1, newline = /^\r?\n/.exec(html.slice(end));
      if (/^[ \t]*$/.test(html.slice(lineStart, start)) && newline) { start = Math.max(lineStart, position); end += newline[0].length; }
    }
    page += html.slice(position, start) + replacement; position = end;
  }
  return page + html.slice(position);
}

/** The content hash the manifest keeps per bundled file. */
export const assetHash = (content: Buffer | string): string => createHash('sha256').update(content).digest('base64url');

/** A built bundle on disk, and whether it still matches the page and the files it was built from. */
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

  /**
   * The page with the bundles in place of the files they hold, or the page unchanged when there is no bundle, or when it
   * was built from another page or from files that changed since: an edited file, a file added to or moved in index.html.
   */
  async page(html: string): Promise<string> {
    const manifest = await this.read();
    if (!manifest) return html;
    const groups = bundleGroups(html);
    const same = groups.length === manifest.bundles.length && groups.every((group, index) => {
      const built = manifest.bundles[index]!;
      return built.kind === group.kind && built.url === group.url && built.sources.length === group.sources.length && built.sources.every((url, position) => url === group.sources[position]);
    });
    if (!same) return html;
    const current = await Promise.all(Object.entries(manifest.hashes).map(async ([url, hash]) => await this.hash(url).catch(() => undefined) === hash));
    return current.every(Boolean) ? bundledPage(html, groups) : html;
  }

  private async read(): Promise<BundleManifest | undefined> {
    const file = resolve(this.directory, BUNDLE_MANIFEST), info = await stat(file).catch(() => undefined);
    if (!info?.isFile()) return undefined;
    const key = `${info.size}-${info.mtimeMs}`;
    if (this.manifest?.key !== key) {
      let value: BundleManifest | undefined;
      try { const parsed = JSON.parse(await readFile(file, 'utf8')) as BundleManifest; if (parsed.version === 1) value = parsed; } catch { value = undefined; }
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

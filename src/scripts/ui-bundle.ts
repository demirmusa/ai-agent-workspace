/**
 * Builds the control UI's production bundle (see `control-server/http/ui-bundle.ts` for how a server serves it): every run
 * of local scripts and stylesheets that `index.html` names becomes one minified file, in exactly the page's order, with a
 * source map that leads back to the original files, and the page is rewritten to name them, with a content-hash `?v=`
 * stamp on every local file it names. Scripts stay classic scripts: they are minified one by one and joined, never turned
 * into modules, so their top-level declarations keep sharing one global scope. This file is the only reader of the page's
 * script and stylesheet tags; servers only check the manifest's hashes and serve the built page as it is.
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { transform } from 'esbuild';
import { isPathInside } from '../shared/core/paths.js';
import { BUNDLE_MANIFEST, BUNDLE_MANIFEST_VERSION, BUNDLE_PAGE, BUNDLE_PREFIX, assetHash, stampPage, stampedUrls, type AssetKind, type BundleManifest } from '../control-server/http/ui-bundle.js';
import { StaticAssets } from '../control-server/http/static-assets.js';

/** A script or stylesheet tag of the page, in document order. `local` ones are bundled: classic scripts and stylesheets of the UI itself. */
export interface PageAsset { kind: AssetKind; url: string | undefined; local: boolean; tag: string; start: number; end: number }
/** Consecutive local files of one kind with the same tag attributes, served as the bundle file `url`. */
export interface BundleGroup { kind: AssetKind; url: string; sources: string[]; assets: PageAsset[] }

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

/** One file of a bundle: its minified code and the source map of that code. */
interface Section { code: string; map: unknown }

const lines = (text: string): number => text.split('\n').length - 1;

/**
 * The bundle of one group. A script bundle is strict code: a classic script's `'use strict'` counts only at its very start,
 * so the bundle starts with one for all of its files. Its source map is an index map, one section per file.
 */
async function bundle(ui: string, group: BundleGroup, hashes: Record<string, string>): Promise<{ code: string; map: string }> {
  const script = group.kind === 'script', sections: Section[] = [];
  for (const url of group.sources) {
    const file = resolve(ui, url.slice(1));
    if (!isPathInside(ui, file)) throw new Error(`${url} is outside the UI folder.`);
    const content = await readFile(file);
    hashes[url] = assetHash(content);
    // The map sits in /bundle/, so `..` + the page URL leads the browser to the original file.
    const result = await transform(content.toString('utf8'), { loader: script ? 'js' : 'css', minify: true, sourcemap: 'external', sourcefile: `..${url}`, charset: 'utf8', legalComments: 'none' });
    for (const warning of result.warnings) console.warn(`${url}: ${warning.text}`);
    sections.push({ code: result.code.endsWith('\n') ? result.code : `${result.code}\n`, map: JSON.parse(result.map) });
  }
  let code = script ? '"use strict";\n' : '';
  const name = group.url.slice(BUNDLE_PREFIX.length), offsets = [];
  for (const section of sections) { offsets.push({ offset: { line: lines(code), column: 0 }, map: section.map }); code += section.code; }
  // Joined, the files are one program: a top-level name declared twice, which separate files would only report when the
  // second one loads, fails the build here instead of breaking the whole page.
  if (script) await transform(code, { loader: 'js' });
  code += script ? `//# sourceMappingURL=${name}.map\n` : `/*# sourceMappingURL=${name}.map */\n`;
  return { code, map: JSON.stringify({ version: 3, file: name, sections: offsets }) };
}

/**
 * Writes the bundles of `ui/index.html`, the page naming them and their manifest into `out`, replacing what was there. The
 * page names each bundle and every other local file (icons, vendor files) with its content hash as the `?v=` stamp. The
 * manifest hashes the source page first, then every bundled file, then those other files, so a server can tell from it
 * alone whether the built page, stamps included, still stands for the files it would serve.
 */
export async function buildUiBundle(ui: string, out: string): Promise<BundleManifest> {
  const source = await readFile(join(ui, BUNDLE_PAGE)), html = source.toString('utf8'), groups = bundleGroups(html);
  const hashes: Record<string, string> = { [`/${BUNDLE_PAGE}`]: assetHash(source) }, stamps = new Map<string, string>();
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  for (const group of groups) {
    const { code, map } = await bundle(ui, group, hashes), name = group.url.slice(BUNDLE_PREFIX.length);
    await writeFile(join(out, name), code);
    await writeFile(join(out, `${name}.map`), map);
    stamps.set(group.url, assetHash(code));
  }
  // The other files are found where the server finds them (a vendor file in node_modules), so they hash the same there. A
  // URL without a file (one in a comment) stays unstamped and unhashed, as it does in the source page.
  const page = bundledPage(html, groups), files = new StaticAssets(ui, () => Promise.reject(new Error('The page names no plugin files.')));
  for (const url of stampedUrls(page).filter((url) => !stamps.has(url))) {
    const content = await files.file(url).then((file) => readFile(file)).catch(() => undefined);
    if (content) stamps.set(url, hashes[url] = assetHash(content));
  }
  await writeFile(join(out, BUNDLE_PAGE), stampPage(page, stamps));
  const manifest: BundleManifest = { version: BUNDLE_MANIFEST_VERSION, bundles: groups.map(({ kind, url, sources }) => ({ kind, url, sources })), hashes };
  await writeFile(join(out, BUNDLE_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

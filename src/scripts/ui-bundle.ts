/**
 * Builds the control UI's production bundle (see `control-server/http/ui-bundle.ts`): every run of local scripts and
 * stylesheets that `index.html` names becomes one minified file, in exactly the page's order, with a source map that
 * leads back to the original files. Scripts stay classic scripts: they are minified one by one and joined, never turned
 * into modules, so their top-level declarations keep sharing one global scope.
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { transform } from 'esbuild';
import { isPathInside } from '../shared/core/paths.js';
import { BUNDLE_MANIFEST, BUNDLE_PREFIX, assetHash, bundleGroups, type BundleGroup, type BundleManifest } from '../control-server/http/ui-bundle.js';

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

/** Writes the bundles of `ui/index.html` and their manifest into `out`, replacing what was there. */
export async function buildUiBundle(ui: string, out: string): Promise<BundleManifest> {
  const groups = bundleGroups(await readFile(join(ui, 'index.html'), 'utf8')), hashes: Record<string, string> = {};
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  for (const group of groups) {
    const { code, map } = await bundle(ui, group, hashes), name = group.url.slice(BUNDLE_PREFIX.length);
    await writeFile(join(out, name), code);
    await writeFile(join(out, `${name}.map`), map);
  }
  const manifest: BundleManifest = { version: 1, bundles: groups.map(({ kind, url, sources }) => ({ kind, url, sources })), hashes };
  await writeFile(join(out, BUNDLE_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

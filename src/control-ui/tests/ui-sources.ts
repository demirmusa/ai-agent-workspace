import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Script, type Context } from 'node:vm';
import { BUNDLE_MANIFEST, BUNDLE_PREFIX, assetHash, type AssetKind, type BundleManifest } from '../../control-server/http/ui-bundle.js';
import { pageAssets } from '../../scripts/ui-bundle.js';

// The interface's own scripts and stylesheets, in the order index.html loads them. Tests read them from here
// so splitting a file only changes index.html.
const root = new URL('../', import.meta.url);

async function indexHtml(): Promise<string> {
  return readFile(new URL('index.html', root), 'utf8');
}

/** The files the production bundle holds: the build's own reading of the page (scripts/ui-bundle.ts). */
function localPaths(html: string, kind: AssetKind): string[] {
  return pageAssets(html).filter(asset => asset.kind === kind && asset.local).map(asset => asset.url!.slice(1));
}

async function joined(paths: string[], separator: string): Promise<string> {
  return (await Promise.all(paths.map(path => readFile(new URL(path, root), 'utf8')))).join(separator);
}

/** Relative paths of the local scripts index.html loads, in order. */
export async function uiScriptPaths(): Promise<string[]> {
  return localPaths(await indexHtml(), 'script');
}

/** Relative paths of the local stylesheets index.html loads, in order. */
export async function uiStylePaths(): Promise<string[]> {
  return localPaths(await indexHtml(), 'style');
}

/** The application shell's scripts: the files under app/. */
export const isAppScript = (path: string): boolean => path.startsWith('app/');

/**
 * The local scripts as one program. Classic scripts share one global scope, so evaluating them together behaves like
 * the browser loading them one after another. `filter` limits the program to some of them (in index.html order).
 */
export async function uiScriptSource(filter: (path: string) => boolean = () => true): Promise<string> {
  return joined((await uiScriptPaths()).filter(filter), '\n;\n');
}

/** Every local stylesheet, concatenated in load order. */
export async function uiStyleSource(): Promise<string> {
  return joined(await uiStylePaths(), '\n');
}

/**
 * Runs the local scripts in a happy-dom window one by one, as the browser does: each is its own classic script in the
 * window's global scope, so top-level declarations are shared but a script cannot use what a later one declares.
 * With `AIWS_UI_TEST_BUNDLE` set to a built bundle folder (`dist/ui-bundle`), a run of every script runs the production
 * bundle instead, so the same tests check it.
 */
export async function runUiScripts(window: object, filter?: (path: string) => boolean): Promise<void> {
  const bundle = process.env.AIWS_UI_TEST_BUNDLE;
  if (bundle && !filter) {
    const manifest = JSON.parse(await readFile(join(bundle, BUNDLE_MANIFEST), 'utf8')) as BundleManifest;
    for (const url of manifest.bundles.flatMap(item => item.sources)) {
      if (assetHash(await readFile(new URL(url.slice(1), root))) !== manifest.hashes[url]) throw new Error(`${bundle} is older than ${url}; run npm run build.`);
    }
    for (const { url } of manifest.bundles.filter(item => item.kind === 'script')) {
      const name = url.slice(BUNDLE_PREFIX.length);
      new Script(await readFile(join(bundle, name), 'utf8'), { filename: name }).runInContext(window as Context);
    }
    return;
  }
  for (const path of (await uiScriptPaths()).filter(filter ?? (() => true))) {
    new Script(await readFile(new URL(path, root), 'utf8'), { filename: path }).runInContext(window as Context);
  }
}

/**
 * Closes a test window for good. happy-dom keeps every window's frame in a shared browser context until
 * `happyDOM.close()`; `window.close()` leaves it there, so a long test file would keep every window in memory.
 * `idle` reports whether the page still has requests in flight: closing empties the document, so the page's
 * own responses must land before that or their renders fail on a closed window.
 */
export async function closeWindow(window: { happyDOM: { abort(): Promise<void>; close(): Promise<void> }; dispatchEvent(event: unknown): boolean; Event: new (type: string) => unknown }, idle: () => boolean = () => true): Promise<void> {
  window.dispatchEvent(new window.Event('pagehide'));
  for (const end = Date.now() + 5000; Date.now() < end;) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (idle()) break;
  }
  await window.happyDOM.abort();
  await window.happyDOM.close();
}

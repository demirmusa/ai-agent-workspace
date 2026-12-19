import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { SourceMap } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { startControlServer, type RunningControlServer } from '../server.js';
import { buildUiBundle, bundleGroups, bundledPage, pageAssets } from '../../scripts/ui-bundle.js';
import { assetHash, stampedUrls } from '../http/ui-bundle.js';

const realUi = fileURLToPath(new URL('../../control-ui/', import.meta.url));
const roots: string[] = [], servers: RunningControlServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
function temp(): string { const root = mkdtempSync(join(tmpdir(), 'aiws-ui-bundle-')); roots.push(root); return root; }

const PAGE = `<!doctype html>
<head>
  <link rel="icon" href="/icons/a.svg">
  <link rel="stylesheet" href="/styles.css">
  <link rel="stylesheet" href="/styles/b.css">
  <link rel="stylesheet" href="/vendor/lib.css">
  <script src="/vendor/lib.js" defer></script>
  <script src="/one.js" defer></script>
  <!-- <script src="/old.js" defer></script> -->
  <script src="/two.js" defer></script>
  <script src="/app/main.js" defer></script>
</head><body><p>page</p></body>`;
/** A small UI folder: an icon, two stylesheets, a vendor library between them and the scripts, and three scripts sharing top-level names. */
function smallUi(): string {
  const ui = join(temp(), 'ui'); mkdirSync(join(ui, 'styles'), { recursive: true }); mkdirSync(join(ui, 'app')); mkdirSync(join(ui, 'icons')); mkdirSync(join(ui, 'vendor'));
  writeFileSync(join(ui, 'index.html'), PAGE);
  writeFileSync(join(ui, 'icons', 'a.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>\n');
  writeFileSync(join(ui, 'vendor', 'lib.css'), '.lib { color: red; }\n');
  writeFileSync(join(ui, 'vendor', 'lib.js'), 'window.lib = 1;\n');
  writeFileSync(join(ui, 'styles.css'), ':root { --accent: blue; }\n');
  writeFileSync(join(ui, 'styles', 'b.css'), '.b { color: var(--accent); }\n');
  writeFileSync(join(ui, 'one.js'), "'use strict';\n// A top-level helper the next scripts use.\nconst greeting = name => `hello ${name}`;\n");
  writeFileSync(join(ui, 'two.js'), "(function () {\n  'use strict';\n  window.second = greeting('two');\n})();\n");
  writeFileSync(join(ui, 'app', 'main.js'), "'use strict';\nfunction started() { return this; }\nwindow.result = [greeting('main'), second, started() === undefined];\n");
  return ui;
}
async function serve(ui: string, uiBundleDir: string): Promise<RunningControlServer> {
  const server = await startControlServer({ host: '127.0.0.1', port: 0, dataDir: join(temp(), 'data'), staticDir: ui, uiBundleDir }); servers.push(server);
  return server;
}
const page = async (server: RunningControlServer): Promise<string> => (await fetch(`${server.url}/`)).text();
const urls = (html: string): string[] => pageAssets(html).map((asset) => asset.url?.replace(/\?v=.*/, '') ?? '');

describe('UI production bundle', () => {
  it('joins each run of local files in page order and keeps vendor files, comments and other tags where they are', () => {
    const groups = bundleGroups(PAGE);
    expect(groups.map(({ kind, url, sources }) => ({ kind, url, sources }))).toEqual([
      { kind: 'style', url: '/bundle/ui.css', sources: ['/styles.css', '/styles/b.css'] },
      { kind: 'script', url: '/bundle/ui.js', sources: ['/one.js', '/two.js', '/app/main.js'] },
    ]);
    const html = bundledPage(PAGE, groups);
    expect(urls(html)).toEqual(['/bundle/ui.css', '/vendor/lib.css', '/vendor/lib.js', '/bundle/ui.js']);
    expect(html).toContain('<link rel="icon" href="/icons/a.svg">\n  <link rel="stylesheet" href="/bundle/ui.css">\n  <link rel="stylesheet" href="/vendor/lib.css">');
    expect(html).toContain('<script src="/bundle/ui.js" defer></script>\n  <!-- <script src="/old.js" defer></script> -->\n</head>');
  });

  it('starts a new bundle after a vendor file, an inline style or a tag with other attributes, and leaves module scripts alone', () => {
    const html = '<link rel="stylesheet" href="/a.css"><style>.x{}</style><link rel="stylesheet" href="/b.css"><link rel="stylesheet" href="/c.css" media="print">'
      + '<script src="/a.js" defer></script><script src="/vendor/v.js" defer></script><script src="/b.js" defer></script><script src="/c.js" async></script><script type="module" src="/d.js"></script>';
    expect(bundleGroups(html).map(({ url, sources }) => [url, sources])).toEqual([
      ['/bundle/ui.css', ['/a.css']], ['/bundle/ui-2.css', ['/b.css']], ['/bundle/ui.js', ['/a.js']], ['/bundle/ui-2.js', ['/b.js']], ['/bundle/ui-3.js', ['/c.js']],
    ]);
  });

  it('builds minified files that keep the scripts\' shared scope and strictness, with source maps back to each file', async () => {
    const ui = smallUi(), out = join(temp(), 'bundle');
    const manifest = await buildUiBundle(ui, out);
    expect(manifest.bundles.map((bundle) => bundle.url)).toEqual(['/bundle/ui.css', '/bundle/ui.js']);
    // The other files the built page names are hashed too, so an updated icon or vendor file also makes it out of date.
    expect(Object.keys(manifest.hashes)).toEqual(['/index.html', '/styles.css', '/styles/b.css', '/one.js', '/two.js', '/app/main.js', '/icons/a.svg', '/vendor/lib.css', '/vendor/lib.js']);
    expect(manifest.hashes['/icons/a.svg']).toBe(assetHash(readFileSync(join(ui, 'icons', 'a.svg'))));
    // The build writes the page naming the bundles with content-hash stamps, so a server only checks the hashes and serves it.
    const code = readFileSync(join(out, 'ui.js'), 'utf8'), stamp = (url: string, hash: string) => `"${url}?v=${hash}"`;
    expect(readFileSync(join(out, 'index.html'), 'utf8')).toBe(bundledPage(PAGE, bundleGroups(PAGE))
      .replace('"/bundle/ui.js"', stamp('/bundle/ui.js', assetHash(code))).replace('"/bundle/ui.css"', stamp('/bundle/ui.css', assetHash(readFileSync(join(out, 'ui.css')))))
      .replace(/"(\/(?:icons|vendor)\/[^"]+)"/g, (_all, url: string) => stamp(url, manifest.hashes[url]!)));
    expect(code.startsWith('"use strict";\n')).toBe(true);
    expect(code).not.toContain('A top-level helper');
    expect(code.trimEnd().endsWith('//# sourceMappingURL=ui.js.map')).toBe(true);
    const window: Record<string, unknown> = {}; window.window = window;
    runInNewContext(code, window);
    expect(window.result).toEqual(['hello main', 'hello two', true]);
    const lines = code.split('\n'), line = lines.findIndex((text) => text.includes('function started(')), map = new SourceMap(JSON.parse(readFileSync(join(out, 'ui.js.map'), 'utf8')));
    expect(map.findEntry(line, lines[line]!.indexOf('function started('))).toMatchObject({ originalSource: '../app/main.js', originalLine: 1 });
    const css = readFileSync(join(out, 'ui.css'), 'utf8');
    expect(css.indexOf('--accent:blue')).toBeLessThan(css.indexOf('.b{'));
    expect(css.trimEnd().endsWith('/*# sourceMappingURL=ui.css.map */')).toBe(true);
  });

  it('fails the build when two scripts declare the same top-level name', async () => {
    const ui = smallUi();
    writeFileSync(join(ui, 'app', 'main.js'), "'use strict';\nconst greeting = 1;\n");
    await expect(buildUiBundle(ui, join(temp(), 'bundle'))).rejects.toThrow(/greeting/);
  });

  it('serves the bundle while the files are unchanged and the separate files as soon as one is edited, added or turned off', async () => {
    const ui = smallUi(), out = join(temp(), 'bundle');
    await buildUiBundle(ui, out);
    const server = await serve(ui, out);
    // The built page is served exactly as the build wrote it, stamps included: nothing rewrites it at serve time.
    const built = await fetch(`${server.url}/`);
    expect(built.headers.get('cache-control')).toBe('no-cache');
    expect(await built.text()).toBe(readFileSync(join(out, 'index.html'), 'utf8'));
    expect(urls(await page(server))).toEqual(['/bundle/ui.css', '/vendor/lib.css', '/vendor/lib.js', '/bundle/ui.js']);
    const script = await fetch(`${server.url}/bundle/ui.js?v=1`), map = await fetch(`${server.url}/bundle/ui.js.map`);
    expect(script.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(script.headers.get('cache-control')).toContain('immutable');
    expect(await script.text()).toBe(readFileSync(join(out, 'ui.js'), 'utf8'));
    expect(map.headers.get('content-type')).toBe('application/json; charset=utf-8');
    // /bundle/ serves only the bundles and their maps: the built page only as / while it is current, so a stale one cannot be fetched.
    for (const name of ['index.html', 'manifest.json', 'missing.js']) expect((await fetch(`${server.url}/bundle/${name}`)).status).toBe(404);
    // An edit shows at the next load, without a build; the same content again (only a newer time) brings the bundle back.
    const original = readFileSync(join(ui, 'two.js'), 'utf8');
    writeFileSync(join(ui, 'two.js'), `${original}// edited\n`);
    // The source page the server falls back to gets its stamps (size and modification time) at serve time.
    const fallback = await page(server), info = statSync(join(ui, 'two.js'));
    expect(urls(fallback)).toEqual(['/styles.css', '/styles/b.css', '/vendor/lib.css', '/vendor/lib.js', '/one.js', '/two.js', '/app/main.js']);
    expect(fallback).toContain(`"/two.js?v=${info.size.toString(36)}-${Math.floor(info.mtimeMs).toString(36)}"`);
    writeFileSync(join(ui, 'two.js'), original); utimesSync(join(ui, 'two.js'), new Date(), new Date(Date.now() + 5000));
    expect(urls(await page(server))).toContain('/bundle/ui.js');
    // So does an updated icon or vendor file: the built page's stamp for it would be stale.
    const icon = readFileSync(join(ui, 'icons', 'a.svg'));
    writeFileSync(join(ui, 'icons', 'a.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="1"/>\n');
    expect(urls(await page(server))).toContain('/app/main.js');
    writeFileSync(join(ui, 'icons', 'a.svg'), icon);
    expect(urls(await page(server))).toContain('/bundle/ui.js');
    // Any edit of the page itself, too: the built page is a copy of the old one.
    writeFileSync(join(ui, 'index.html'), PAGE.replace('<p>page</p>', '<p>edited</p>'));
    const edited = await page(server);
    expect(edited).toContain('<p>edited</p>');
    expect(urls(edited)).toContain('/app/main.js');
    // A file added to the page is not in the bundle, so the page names the separate files until the next build.
    writeFileSync(join(ui, 'three.js'), "'use strict';\n");
    writeFileSync(join(ui, 'index.html'), PAGE.replace('<script src="/app/main.js" defer></script>', '<script src="/three.js" defer></script>\n  <script src="/app/main.js" defer></script>'));
    expect(urls(await page(server))).toContain('/three.js');
    await buildUiBundle(ui, out);
    expect(urls(await page(server))).toEqual(['/bundle/ui.css', '/vendor/lib.css', '/vendor/lib.js', '/bundle/ui.js']);
    const previous = process.env.AIWS_UI_BUNDLE; process.env.AIWS_UI_BUNDLE = 'off';
    try { expect(urls(await page(await serve(ui, out)))).toContain('/app/main.js'); } finally { if (previous === undefined) delete process.env.AIWS_UI_BUNDLE; else process.env.AIWS_UI_BUNDLE = previous; }
  });

  it('bundles every local file of the real page into one script and one stylesheet, and every script is strict code', async () => {
    const html = readFileSync(join(realUi, 'index.html'), 'utf8'), out = join(temp(), 'bundle');
    const manifest = await buildUiBundle(realUi, out), local = pageAssets(html).filter((asset) => asset.local);
    expect(manifest.bundles.map((bundle) => bundle.url)).toEqual(['/bundle/ui.css', '/bundle/ui.js']);
    expect(manifest.bundles.flatMap((bundle) => bundle.sources)).toEqual([...local.filter((asset) => asset.kind === 'style'), ...local.filter((asset) => asset.kind === 'script')].map((asset) => asset.url));
    const vendor = pageAssets(html).filter((asset) => !asset.local).map((asset) => asset.url);
    expect(vendor.length).toBeGreaterThan(0);
    expect(urls(bundledPage(html, bundleGroups(html))).filter((url) => !url.startsWith('/bundle/'))).toEqual(vendor);
    // Every file the built page names has its stamp, the vendor files (from node_modules) and the icon included.
    expect(Object.keys(manifest.hashes)).toEqual(expect.arrayContaining([...vendor, '/icons/aiws.svg']));
    expect(stampedUrls(readFileSync(join(out, 'index.html'), 'utf8'))).toEqual([]);
    // The bundle is one strict script, so a file that is not strict on its own would behave differently in it.
    const sloppy = local.filter((asset) => asset.kind === 'script').map((asset) => asset.url!).filter((url) => {
      const code = readFileSync(join(realUi, url.slice(1)), 'utf8').replace(/^(?:\s+|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*/, '');
      return !/^(['"])use strict\1/.test(code) && !/^\((?:function\s*\([^)]*\)|\([^)]*\)\s*=>)\s*\{\s*(['"])use strict\1/.test(code);
    });
    expect(sloppy).toEqual([]);
  });
});

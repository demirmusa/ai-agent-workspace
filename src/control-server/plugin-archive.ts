import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { folderFiles, readZipEntries, writeZipArchive } from '../shared/core/zip-archive.js';
import { PLUGIN_LIMITS, fail, pluginRelativePath, readManifest, type PluginManifest } from './plugin-manifest.js';

export { writeZipArchive } from '../shared/core/zip-archive.js';

/** Plugin packages: ZIP archives in and out (shared/core/zip-archive.ts), and the checked file list of a plugin folder. */
/** Reads a plugin ZIP into path → content. Symbolic links, encrypted entries and paths outside the plugin folder are refused. */
export function readZipArchive(data: Buffer): Map<string, Buffer> {
  const entries = readZipEntries(data, PLUGIN_LIMITS, (name) => pluginRelativePath(name, 'ZIP entry'), fail);
  const files = new Map([...entries].map(([path, file]) => [path, file.content]));
  // Zipping a folder puts everything under that folder's name; such a single top folder is the plugin root.
  if (files.has('plugin.json')) return files;
  const roots = new Set([...files.keys()].map((path) => path.split('/')[0]));
  const root = roots.size === 1 ? [...roots][0] : undefined;
  if (!root || !files.has(`${root}/plugin.json`)) fail('The archive must contain plugin.json at its root or in one top-level folder.');
  return new Map([...files].map(([path, content]) => [path.slice(root!.length + 1), content]));
}

/** Validates a plugin folder and packs it as a ZIP that the Plugins page or `aiws control plugins install` accepts. */
export function packPluginFolder(directory: string): { manifest: PluginManifest; archive: Buffer; files: number } {
  const root = resolve(directory), manifest = readManifest(root), paths = walkFolder(root);
  return { manifest, archive: writeZipArchive(new Map(paths.map((path) => [path, readFileSync(join(root, ...path.split('/')))]))), files: paths.length };
}
/** The files of a plugin folder; symbolic links and oversized folders are refused. */
export function walkFolder(root: string): string[] { return folderFiles(root, PLUGIN_LIMITS, 'Plugins', fail).map((file) => file.path); }

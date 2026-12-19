import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The package's folder, name and version, read from `src/package.json`, their only owner (the Rust binary reads the
 * same file at build time). It is the nearest package.json above this module in every layout: the sources (`shared/`),
 * tsc's output (`dist/shared/`), the CLI bundle (`dist/cli/`), the npm package and the container image (`/app`). It is
 * read at run time rather than imported, because a JSON import would make tsc write a second package.json into `dist`.
 */
function packageManifest(): { folder: string; name: string; version: string } {
  for (let folder = dirname(fileURLToPath(import.meta.url)); ; folder = dirname(folder)) {
    const file = join(folder, 'package.json');
    if (existsSync(file)) {
      const { name, version } = JSON.parse(readFileSync(file, 'utf8')) as { name?: unknown; version?: unknown };
      if (typeof name !== 'string' || typeof version !== 'string') throw new Error(`${file} has no name or version.`);
      return { folder, name, version };
    }
    if (dirname(folder) === folder) throw new Error(`No package.json was found above ${fileURLToPath(import.meta.url)}.`);
  }
}

const manifest = packageManifest();
/** The package folder: `src` in the repository, the installed package's folder, `/app` in the container image. */
export const PACKAGE_ROOT = manifest.folder;
export const PACKAGE_NAME = manifest.name;
export const PACKAGE_VERSION = manifest.version;
export const RUNTIME_API_VERSION = '1';

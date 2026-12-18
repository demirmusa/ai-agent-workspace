/** `npm run build` ends here: the control UI's production bundle in dist/ui-bundle. See "Build and run" in wiki/Development.md. */
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { buildUiBundle } from './ui-bundle.js';

// dist/scripts/build-ui.js → the package folder (src).
const root = fileURLToPath(new URL('../../', import.meta.url));
const ui = `${root}control-ui`, out = `${root}dist/ui-bundle`;
const manifest = await buildUiBundle(ui, out);
for (const { url, sources } of manifest.bundles) {
  const { size } = await stat(`${out}/${url.slice(url.lastIndexOf('/') + 1)}`);
  console.log(`${url}: ${sources.length} files, ${(size / 1024).toFixed(0)} KiB`);
}

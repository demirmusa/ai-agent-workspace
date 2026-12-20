/**
 * `node scripts/stage-ui.mjs <folder>`: copies the files the separate UI server (`aiws control ui`) serves into
 * `<folder>`, laid out as the package it serves: `control-ui` (without its tests), the production bundle
 * `dist/ui-bundle`, and the vendor libraries and Monaco under `node_modules`. The container image's `ui` target is this
 * folder plus the native binary in `native/bin` (src/control-server/docker/Dockerfile.control).
 *
 * The vendor files come from the contract (`staticAssets.vendor` and `staticAssets.monaco`), the table both UI servers
 * serve them by, so the list has one owner. Run after `npm run build`; plain JavaScript, so it needs no build itself.
 *
 * `node scripts/stage-ui.mjs --prune <node_modules>` removes those vendor packages from a `node_modules` folder instead:
 * the worker image's TypeScript CLI never loads them, since only a UI page does.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const contract = JSON.parse(readFileSync(join(packageRoot, 'shared/contract/native-contract.json'), 'utf8')).staticAssets;

/** The relative paths, under `node_modules`, of every vendor file and folder the UI server serves. */
export function vendorPaths() {
  return [...Object.values(contract.vendor), contract.monaco.root];
}

/** The packages the vendor files belong to (`@xterm/xterm` of `@xterm/xterm/lib/xterm.js`), each once. */
export function vendorPackages() {
  const name = (relative) => relative.split('/').slice(0, relative.startsWith('@') ? 2 : 1).join('/');
  return [...new Set(vendorPaths().map(name))];
}

/** Copies the UI's files from `source` (a built package) to `target`; throws when one is missing. */
export function stageUi(target, source = packageRoot) {
  const copy = (relative, filter) => {
    const from = join(source, relative);
    if (!existsSync(from)) throw new Error(`${from} is missing: run npm run build (and npm ci) first.`);
    mkdirSync(dirname(join(target, relative)), { recursive: true });
    cpSync(from, join(target, relative), { recursive: true, filter });
  };
  rmSync(target, { recursive: true, force: true });
  const tests = join(source, 'control-ui', 'tests');
  copy('control-ui', (file) => file !== tests && !file.startsWith(tests + sep));
  copy(join('dist', 'ui-bundle'));
  for (const relative of vendorPaths()) copy(join('node_modules', ...relative.split('/')));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [first, second] = process.argv.slice(2);
  if (!first || (first === '--prune' && !second)) {
    console.error('Usage: node scripts/stage-ui.mjs <folder> | --prune <node_modules>');
    process.exit(1);
  }
  if (first === '--prune') {
    for (const name of vendorPackages()) rmSync(join(resolve(second), ...name.split('/')), { recursive: true, force: true });
  } else {
    stageUi(resolve(first));
  }
}

import { cp, rm } from 'node:fs/promises';
import { sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// The README, license, example plugins and the Rust sources of the native binary stay in the repository root and are
// staged only when packaging. The installed package builds the binary from rust/ (scripts/build-native.mjs).
const repository = new URL('../../', import.meta.url);
const application = new URL('../', import.meta.url);
const rustTarget = fileURLToPath(new URL('rust/target', repository));
const skipped = {
  examples: (source) => /[\\/](reference|screenshots)([\\/]|$)/.test(source),
  rust: (source) => source === rustTarget || source.startsWith(rustTarget + sep),
};
for (const name of ['README.md', 'LICENSE', 'examples', 'rust']) {
  const target = fileURLToPath(new URL(name, application));
  if (process.argv.includes('--clean')) {
    await rm(target, { recursive: true, force: true });
    continue;
  }
  await cp(fileURLToPath(new URL(name, repository)), target, {
    recursive: true,
    filter: (source) => !skipped[name]?.(source),
  });
}

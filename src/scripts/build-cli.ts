/**
 * `npm run build`, after tsc: the `aiws` command (package.json `bin`, dist/cli/index.js) as one bundled entry. Every
 * command runs a new process (workers call it twice per run, agents for each question), and loading the compiled CLI
 * file by file cost several hundred milliseconds. See "CLI bundle" in wiki/Development.md.
 */
import { build, type Plugin } from 'esbuild';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// dist/scripts/build-cli.js → the package folder (src).
const root = fileURLToPath(new URL('../../', import.meta.url));
const out = resolve(root, 'dist/cli');

/**
 * Modules the bundle loads from tsc's output instead of carrying a copy: the servers `aiws control serve` and
 * `aiws control ui` start (they find their files next to their own modules), and the logger, whose AiwsError the
 * entry point's error handler recognizes in errors from either side. A module with process-wide state that both the CLI
 * and the server import belongs here too (see "CLI bundle" in wiki/Development.md).
 */
const SEPARATE = ['control-server/server.ts', 'control-server/ui-server.ts', 'shared/core/logger.ts'].map((path) => resolve(root, path));

const separate: Plugin = {
  name: 'aiws-separate-modules',
  setup(bundle) {
    bundle.onResolve({ filter: /^\.\.?\// }, (args) => {
      const source = resolve(args.resolveDir, args.path.replace(/\.js$/, '.ts'));
      if (!SEPARATE.includes(source)) return undefined;
      // Every bundle file is written to dist/cli itself, so one relative path serves them all.
      const compiled = resolve(root, 'dist', relative(root, source)).replace(/\.ts$/, '.js');
      return { path: `./${relative(out, compiled).replaceAll('\\', '/')}`, external: true };
    });
  },
};

const result = await build({
  absWorkingDir: root,
  entryPoints: { index: 'cli/index.ts' },
  outdir: out,
  bundle: true,
  // Each command's implementation stays in its own chunk, loaded only when the command runs.
  splitting: true,
  chunkNames: 'chunk-[hash]',
  format: 'esm',
  platform: 'node',
  target: 'node22',
  // Dependencies load from node_modules as before, and only when the code that needs them runs.
  packages: 'external',
  sourcemap: true,
  plugins: [separate],
  metafile: true,
  logLevel: 'warning',
});
const files = Object.keys(result.metafile.outputs).filter((file) => file.endsWith('.js'));
console.log(`dist/cli/index.js: ${files.length} files, ${(files.reduce((sum, file) => sum + result.metafile.outputs[file]!.bytes, 0) / 1024).toFixed(0)} KiB`);

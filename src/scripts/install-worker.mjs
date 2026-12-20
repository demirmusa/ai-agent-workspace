// BuildKit mounts the build stage read-only. Only the selected global packages enter the worker layer.
import { execFileSync } from 'node:child_process';
import { lstatSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { aiProviders } from '../dist/control-server/ai-providers/service.js';

const choice = process.env.WORKER_PROVIDER ?? 'all';
const selected = (choice === 'all' ? aiProviders.list() : [aiProviders.require(choice)])
  .filter(provider => provider.workerPackage);
if (!selected.length) throw new Error(`No stock worker package for ${choice}`);
const packages = selected.map(({ workerPackage: { name, version, versionArg } }) =>
  `${name}@${process.env[versionArg] || version}`);
const run = (command, args) => execFileSync(command, args, { stdio: 'inherit' });
run('npm', ['install', '--global', ...packages]);
for (const { executable, workerPackage: { name, standalone } } of selected) {
  if (!standalone) continue;
  const directory = join(execFileSync('npm', ['root', '--global'], { encoding: 'utf8' }).trim(), name);
  // Drop alternate CPU packages only if the installer left a real executable behind.
  if (!lstatSync(join(directory, standalone)).isFile()) throw new Error(`Missing standalone ${executable}`);
  rmSync(join(directory, 'node_modules'), { recursive: true, force: true });
  run(executable, ['--version']);
}

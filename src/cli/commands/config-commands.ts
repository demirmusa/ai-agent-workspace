import type { Command } from 'commander';
import type { RunWithContext } from './context.js';

// Each action imports its implementation when it runs, so registering the commands (and --help) loads none of them.
const configureModule = () => import('./configure.js');
const reviewModule = () => import('./review.js');

/** Tracked repository settings, review settings, the Docker host target and the Projects board setup. */
export function registerConfigCommands(program: Command, run: RunWithContext): void {
  const config = program.command('config').description('Inspect repository configuration.');
  config
    .command('validate')
    .description('Validate tracked configuration and generated-file ownership.')
    .action(async (_options, command) => {
      await run(command, async (context) => (await import('./validate-config.js')).runValidateConfig(context));
    });

  config.command('show').description('Print all validated settings as JSON.')
    .action(async (_options, command) => run(command, async (context) => (await configureModule()).runConfigShow(context)));
  config.command('get <path>').description('Read a dotted setting path, e.g. agents.profiles.0.model.')
    .action(async (path, _options, command) => run(command, async (context) => (await configureModule()).runConfigShow(context, path)));
  config.command('set <path> <value>').description('Atomically set a string or JSON value after full validation.')
    .action(async (path, value, _options, command) => run(command, async (context) => (await configureModule()).runConfigSet(context, path, value)));
  config.command('import <file>').description('Validate and replace all settings from a JSON file.')
    .action(async (file, _options, command) => run(command, async (context) => (await configureModule()).runConfigImport(context, file)));
  program.command('configure').description('Interactively edit all repository settings.')
    .action(async (_options, command) => run(command, async (context) => (await configureModule()).runConfigure(context)));
  program.command('menu').description('Open the interactive control center.')
    .action(async (_options, command) => run(command, async (context) => (await import('./menu.js')).runMenu(context)));
  program.command('models [provider]').description('List available provider models (OpenCode includes free models).')
    .action(async (provider, _options, command) => run(command, async (context) => (await import('./login.js')).runModels(context, { provider: provider ?? 'opencode' })));
  const review = program.command('review').description('Configure and request read-only PR reviews.');
  for (const [name, value] of [['enable', 'true'], ['disable', 'false']] as const) {
    review.command(name).description(`${name} PR review in repository settings.`)
      .action(async (_options, command) => run(command, async (context) => (await configureModule()).runConfigSet(context, 'review.enabled', value)));
  }
  review.command('profile <id>').description('Choose a configured agent profile for reviews (null uses default).')
    .action(async (id, _options, command) => run(command, async (context) => (await reviewModule()).runReviewProfile(context, id)));
  review.command('profiles <ids...>').description('Review with several configured profiles, in order.')
    .action(async (ids, _options, command) => run(command, async (context) => (await configureModule()).runConfigSet(context, 'review.profiles', JSON.stringify(ids))));
  review.command('run <number>').description('Dispatch a PR review using the committed default-branch settings.')
    .action(async (number, _options, command) => run(command, async (context) => (await reviewModule()).runReview(context, number)));
  review.command('show').description('Show review settings.')
    .action(async (_options, command) => run(command, async (context) => (await configureModule()).runConfigShow(context, 'review')));
  program.command('target').description('Show or configure the local/SSH Docker host.')
    .option('--show', 'show current host settings').option('--target <target>', 'local or ssh')
    .option('--host <host>', 'SSH host').option('--user <user>', 'SSH user').option('--port <port>', 'SSH port')
    .option('--identity <path>', 'SSH identity file').option('--state-dir <path>', 'absolute host state directory')
    .action(async (options, command) => run(command, async (context) => (await import('./target-settings.js')).runTargetSettings(context, options)));
  program.command('project-setup').description('Add missing configured Projects states while preserving existing cards.')
    .option('--dry-run', 'show missing states without changing the project', false)
    .action(async (options, command) => run(command, async (context) => (await import('./project-setup.js')).runProjectSetup(context, options)));
}

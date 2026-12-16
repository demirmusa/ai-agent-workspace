import { Option, type Command } from 'commander';
import { ids, print, request, segment } from './client.js';

const SCOPES = ['read', 'write', 'terminal', 'admin'];

/**
 * Personal and service API tokens of a multi-user service, and who the CLI is connected as. The CLI connects with the
 * token in AIWS_CONTROL_TOKEN (a personal token, a service token or the control token).
 */
export function registerTokenCommands(control: Command): void {
  control.command('whoami').description('Who AIWS_CONTROL_TOKEN connects as: the person and scopes of an API token, or the service\'s sign-in mode.')
    .action(async (_options, command) => print(await request(command, '/api/auth/session')));
  const tokens = control.command('tokens').description('Personal API tokens (for the CLI and the desktop app) and service tokens (for automation) of a multi-user service.');
  tokens.command('list').description('Your personal tokens, and the tokens of what you administer; never the tokens themselves.').action(async (_options, command) => print(await request(command, '/api/tokens')));
  tokens.command('create <name>').description('Create a token and print it once. A personal token is created in the browser; the control token or an administrator\'s session creates service tokens.')
    .option('--scopes <list>', `comma-separated: ${SCOPES.join(', ')} (read is always included)`, 'read')
    .option('--expires-in <days>', 'days until the token expires (default: never)')
    .option('--service', 'a service token for automation instead of a personal token', false)
    .option('--team <team>', 'team of a service token (id or name)')
    .addOption(new Option('--role <role>', 'role of a service token in its team').choices(['viewer', 'member', 'admin']).default('member'))
    .action(async (name, options, command) => {
      const scopes = ids(options.scopes), days = options.expiresIn === undefined ? undefined : Number(options.expiresIn);
      if (options.service && !options.team) throw new Error('--service needs --team.');
      const created = await request(command, '/api/tokens', 'POST', { name, scopes, ...(days === undefined ? {} : { expiresInDays: days }), ...(options.service ? { kind: 'service', team: options.team, role: options.role } : {}) });
      process.stderr.write('Store the token now: it is not shown again.\n');
      print(created);
    });
  tokens.command('revoke <id>').description('Revoke a token by its id; it stops working at once.').action(async (id, _options, command) => print(await request(command, `/api/tokens/${segment(id)}`, 'DELETE')));
}

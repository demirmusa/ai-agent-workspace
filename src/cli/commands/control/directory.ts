import { Option, type Command } from 'commander';
import { limitOption, print, projectRef, request, segment } from './client.js';

const ROLES = ['viewer', 'member', 'admin'];

/** A credential value: from the environment variable `--from-env` names, a hidden prompt, or standard input; never a command line argument. */
async function credentialValue(variable: string, fromEnv: string | undefined): Promise<string> {
  let value: string;
  if (fromEnv) value = process.env[fromEnv] ?? '';
  else if (process.stdin.isTTY) {
    const { password } = await import('@inquirer/prompts');
    value = await password({ message: `${variable} (stored encrypted for the team, not shown again)`, mask: '*' });
  }
  else { const chunks: Buffer[] = []; for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk)); value = Buffer.concat(chunks).toString('utf8'); }
  value = value.trim();
  if (!value) throw new Error(fromEnv ? `${fromEnv} is not set.` : 'No value: type it at the prompt or pipe it on standard input.');
  return value;
}
type Mapping = { method: string; group: string; role: string };

/** Users, teams, roles and team provider credentials of a multi-user service (sign-in configured); the control token acts as a system administrator. */
export function registerDirectoryCommands(control: Command): void {
  const users = control.command('users').description('People who signed in to a multi-user service, and system administrators.');
  users.command('list').action(async (_options, command) => print(await request(command, '/api/users')));
  users.command('admin <user> <admin>').description('Make a person (id, email or login) a system administrator (true) or take it away (false).')
    .action(async (user, admin, _options, command) => {
      if (admin !== 'true' && admin !== 'false') throw new Error('<admin> must be true or false.');
      print(await request(command, `/api/users/${segment(user)}`, 'PATCH', { admin: admin === 'true' }));
    });
  users.command('remove <user>').description('Remove a person, their sessions and the memberships added by hand.').action(async (user, _options, command) => print(await request(command, `/api/users/${segment(user)}`, 'DELETE')));
  users.command('link <user> <host> <account>').description('Link a person\'s account on a code host (such as github), looked up by its login and kept by its stable id: their comments and work items then act as them (system administrators).')
    .action(async (user, host, account, _options, command) => print(await request(command, `/api/users/${segment(user)}/accounts/${segment(host)}`, 'PUT', { account })));
  users.command('unlink <user> <host>').description('Unlink a person\'s code host account (the person or a system administrator).')
    .action(async (user, host, _options, command) => print(await request(command, `/api/users/${segment(user)}/accounts/${segment(host)}`, 'DELETE')));

  const teams = control.command('teams').description('Teams, members, roles (viewer, member, admin), IdP group mappings and project ownership.');
  teams.command('list').action(async (_options, command) => print(await request(command, '/api/teams')));
  teams.command('show <team>').description('A team by id or name.').action(async (team, _options, command) => print(await request(command, `/api/teams/${segment(team)}`)));
  const everyone = new Option('--everyone <role>', 'role every signed-in person has in the team, or none').choices([...ROLES, 'none']);
  const maxConcurrent = '--max-concurrent <count>', maxConcurrentHelp = 'most agents the team\'s projects run at once, or none for no team limit (system administrators only)';
  teams.command('create <name>').option('--description <text>').addOption(everyone).option(maxConcurrent, maxConcurrentHelp)
    .action(async (name, options, command) => print(await request(command, '/api/teams', 'POST', { name, ...(options.description ? { description: options.description } : {}), ...(options.everyone && options.everyone !== 'none' ? { everyone: options.everyone } : {}), ...(options.maxConcurrent !== undefined && options.maxConcurrent !== 'none' ? { maxConcurrent: limitOption(options.maxConcurrent) } : {}) })));
  teams.command('update <team>').option('--name <name>').option('--description <text>').addOption(everyone).option(maxConcurrent, maxConcurrentHelp)
    .action(async (team, options, command) => print(await request(command, `/api/teams/${segment(team)}`, 'PATCH', { ...(options.name ? { name: options.name } : {}), ...(options.description !== undefined ? { description: options.description } : {}), ...(options.everyone ? { everyone: options.everyone === 'none' ? null : options.everyone } : {}), ...(options.maxConcurrent !== undefined ? { maxConcurrent: limitOption(options.maxConcurrent) } : {}) })));
  teams.command('delete <team>').description('Delete a team that owns no projects; the default team stays.').action(async (team, _options, command) => print(await request(command, `/api/teams/${segment(team)}`, 'DELETE')));
  teams.command('add-member <team> <user>').description('Add a person (id, email or login) by hand, or change their hand-given role.').addOption(new Option('--role <role>').choices(ROLES).default('member'))
    .action(async (team, user, options, command) => print(await request(command, `/api/teams/${segment(team)}/members/${segment(user)}`, 'PUT', { role: options.role })));
  teams.command('remove-member <team> <user>').description('Remove a membership added by hand; group mappings keep theirs.').action(async (team, user, _options, command) => print(await request(command, `/api/teams/${segment(team)}/members/${segment(user)}`, 'DELETE')));
  /** Group mappings are a list on the team: read it, change it, save it. */
  const mappings = async (command: Command, team: string, change: (list: Mapping[]) => Mapping[]) => {
    const current = await request(command, `/api/teams/${segment(team)}`);
    print(await request(command, `/api/teams/${segment(current.id)}`, 'PATCH', { groups: change(current.groups as Mapping[]) }));
  };
  teams.command('map-group <team> <method> <group>').description('Give everyone whose sign-in method (oidc or a code host id such as github) reports the group a role in the team, at each sign-in.').addOption(new Option('--role <role>').choices(ROLES).default('member'))
    .action(async (team, method, group, options, command) => mappings(command, team, (list) => [...list.filter((item) => item.method !== method || item.group !== group), { method, group, role: options.role }]));
  teams.command('unmap-group <team> <method> <group>').action(async (team, method, group, _options, command) => mappings(command, team, (list) => {
    const kept = list.filter((item) => item.method !== method || item.group !== group);
    if (kept.length === list.length) throw new Error(`Group ${group} of ${method} is not mapped to the team.`);
    return kept;
  }));
  teams.command('credentials <team>').description('The team\'s provider credential variables: which are set (with their last characters), never their values, and where each provider\'s runs take credentials from.')
    .action(async (team, _options, command) => print(await request(command, `/api/teams/${segment(team)}/credentials`)));
  teams.command('set-credential <team> <variable>').description('Store the team\'s value of a provider credential variable (such as ANTHROPIC_API_KEY), encrypted; runs of the team\'s projects use it. The value comes from a hidden prompt, standard input or --from-env, never from the command line.')
    .option('--from-env <name>', 'read the value from this environment variable of the CLI')
    .action(async (team, variable, options, command) => print(await request(command, `/api/teams/${segment(team)}/credentials/${segment(variable)}`, 'PUT', { value: await credentialValue(variable, options.fromEnv) })));
  teams.command('remove-credential <team> <variable>').description('Remove the team\'s value; its runs use the installation\'s credentials again where allowed.')
    .action(async (team, variable, _options, command) => print(await request(command, `/api/teams/${segment(team)}/credentials/${segment(variable)}`, 'DELETE')));
  teams.command('installation-credentials <team> <allow|deny>').description('Whether runs of the team may use the installation\'s provider credentials for providers the team has none for (system administrators).')
    .action(async (team, choice, _options, command) => {
      if (choice !== 'allow' && choice !== 'deny') throw new Error('<allow|deny> must be allow or deny.');
      print(await request(command, `/api/teams/${segment(team)}/credentials`, 'PATCH', { installationCredentials: choice === 'allow' }));
    });
  teams.command('usage <team>').description('Runs, tokens and reported cost of the team\'s projects by provider and credential source.').option('--days <days>', 'how many days back (1 to 366)', '30')
    .action(async (team, options, command) => print(await request(command, `/api/teams/${segment(team)}/usage?days=${encodeURIComponent(options.days)}`)));
  teams.command('assign-project <team> <project>').description('Make the team the owner of a project (use the default team to undo).')
    .action(async (team, project, _options, command) => print(await request(command, `/api/teams/${segment(team)}/projects/${segment(projectRef(project))}`, 'PUT', {})));
}

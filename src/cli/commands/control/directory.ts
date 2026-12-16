import { Option, type Command } from 'commander';
import { print, projectRef, request, segment } from './client.js';

const ROLES = ['viewer', 'member', 'admin'];
type Mapping = { method: string; group: string; role: string };

/** Users, teams and roles of a multi-user service (sign-in configured); the control token acts as a system administrator. */
export function registerDirectoryCommands(control: Command): void {
  const users = control.command('users').description('People who signed in to a multi-user service, and system administrators.');
  users.command('list').action(async (_options, command) => print(await request(command, '/api/users')));
  users.command('admin <user> <admin>').description('Make a person (id, email or login) a system administrator (true) or take it away (false).')
    .action(async (user, admin, _options, command) => {
      if (admin !== 'true' && admin !== 'false') throw new Error('<admin> must be true or false.');
      print(await request(command, `/api/users/${segment(user)}`, 'PATCH', { admin: admin === 'true' }));
    });
  users.command('remove <user>').description('Remove a person, their sessions and the memberships added by hand.').action(async (user, _options, command) => print(await request(command, `/api/users/${segment(user)}`, 'DELETE')));

  const teams = control.command('teams').description('Teams, members, roles (viewer, member, admin), IdP group mappings and project ownership.');
  teams.command('list').action(async (_options, command) => print(await request(command, '/api/teams')));
  teams.command('show <team>').description('A team by id or name.').action(async (team, _options, command) => print(await request(command, `/api/teams/${segment(team)}`)));
  const everyone = new Option('--everyone <role>', 'role every signed-in person has in the team, or none').choices([...ROLES, 'none']);
  teams.command('create <name>').option('--description <text>').addOption(everyone)
    .action(async (name, options, command) => print(await request(command, '/api/teams', 'POST', { name, ...(options.description ? { description: options.description } : {}), ...(options.everyone && options.everyone !== 'none' ? { everyone: options.everyone } : {}) })));
  teams.command('update <team>').option('--name <name>').option('--description <text>').addOption(everyone)
    .action(async (team, options, command) => print(await request(command, `/api/teams/${segment(team)}`, 'PATCH', { ...(options.name ? { name: options.name } : {}), ...(options.description !== undefined ? { description: options.description } : {}), ...(options.everyone ? { everyone: options.everyone === 'none' ? null : options.everyone } : {}) })));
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
  teams.command('assign-project <team> <project>').description('Make the team the owner of a project (use the default team to undo).')
    .action(async (team, project, _options, command) => print(await request(command, `/api/teams/${segment(team)}/projects/${segment(projectRef(project))}`, 'PUT', {})));
}

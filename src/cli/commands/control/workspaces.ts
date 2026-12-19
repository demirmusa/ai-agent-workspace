import type { Command } from 'commander';
import { ids, print, request, segment } from './client.js';

/**
 * Workspaces group projects like virtual desktops (work, personal); the sidebar shows the projects of the open one.
 * `<workspace>` is a workspace id or name.
 */
export function registerWorkspaceCommands(control: Command): void {
  const workspaces = control.command('workspaces').description('Group projects into workspaces (such as work and personal); the sidebar lists the projects of the open workspace. Not the general workspace (aiws control workspace).');
  workspaces.command('list').description('List workspaces, the default one first, with the IDs of their projects.').action(async (_options, command) => print(await request(command, '/api/workspaces')));
  workspaces.command('create <name>').description('Create a workspace.').action(async (name, _options, command) => print(await request(command, '/api/workspaces', 'POST', { name })));
  workspaces.command('rename <workspace> <name>').description('Rename a workspace; the default one too.').action(async (workspace, name, _options, command) => print(await request(command, `/api/workspaces/${segment(workspace)}`, 'PATCH', { name })));
  workspaces.command('delete <workspace>').description('Delete a workspace; its projects return to the default workspace. The default workspace cannot be deleted.')
    .action(async (workspace, _options, command) => print(await request(command, `/api/workspaces/${segment(workspace)}`, 'DELETE')));
  workspaces.command('move <workspace> <projectIds>').description('Move projects (comma-separated IDs) to a workspace.')
    .action(async (workspace, projectIds, _options, command) => print(await request(command, `/api/workspaces/${segment(workspace)}/projects`, 'POST', { projectIds: ids(projectIds) })));
}

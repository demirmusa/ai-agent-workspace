import type { Command } from 'commander';
import { print, request } from './client.js';

/** Upkeep of the control service's database. */
export function registerMaintenanceCommands(control: Command): void {
  const maintenance = control.command('maintenance').description('Upkeep of the control database.');
  maintenance.command('vacuum').description('Return the database\'s free space to the file system now. The first time, on a database from an older version, this is a full VACUUM that pauses the service while it runs.')
    .action(async (_options, command) => print(await request(command, '/api/system/vacuum', 'POST', {})));
}

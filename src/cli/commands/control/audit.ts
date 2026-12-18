import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Option, type Command } from 'commander';
import { AUDIT_CATEGORIES, AUDIT_SOURCES } from '../../../control-server/audit-log.js';
import { print, projectRef, request } from './client.js';

/** The filters of GET /api/audit (audit-log.ts reads them), as options. */
function filters(command: Command): Command {
  return command.option('--category <list>', `comma-separated: ${AUDIT_CATEGORIES.join(', ')}`).option('--source <list>', `comma-separated: ${AUDIT_SOURCES.join(', ')}`)
    .option('--type <type>', 'a record type, or its prefix (task matches task.started, task.queued, ...)').option('--actor <id>', 'a user, API token or run id')
    .option('--project <project>', 'project id').option('--team <team>', 'team id').option('--since <time>', 'from this date or time (ISO 8601)').option('--until <time>', 'before this time; a date includes that whole day')
    .option('--search <text>', 'text in the message or details');
}
function query(options: Record<string, string | undefined>, extra: Record<string, string | undefined> = {}): string {
  const values = { category: options.category, source: options.source, type: options.type, actor: options.actor, projectId: options.project && projectRef(options.project), teamId: options.team, since: options.since, until: options.until, q: options.search, ...extra };
  const search = new URLSearchParams(Object.entries(values).filter((entry): entry is [string, string] => Boolean(entry[1])));
  return search.size ? `?${search}` : '';
}

/** The audit log of the control service, for system administrators: who changed what, when and from where. */
export function registerAuditCommands(control: Command): void {
  const audit = control.command('audit').description('The audit log: sign-ins, tokens, roles, projects, settings, task runs, answers, merges and plugins, with who, when and from where (system administrators).');
  filters(audit.command('list').description('The newest records first, a page at a time; pass the nextCursor of a page to --cursor for the next one.'))
    .option('--limit <count>', 'records per page, at most 500', '100').option('--cursor <cursor>', 'the nextCursor of the previous page')
    .action(async (options, command) => print(await request(command, `/api/audit${query(options, { limit: options.limit, cursor: options.cursor })}`)));
  filters(audit.command('export').description('Every matching record (at most 100000), newest first, as JSON or CSV.'))
    .addOption(new Option('--format <format>').choices(['json', 'csv']).default('json')).option('--output <file>', 'write to this file instead of the standard output')
    .action(async (options, command) => {
      const result = await request(command, `/api/audit/export${query(options, { format: options.format })}`);
      const text = typeof result === 'string' ? result : `${JSON.stringify(result, null, 2)}\n`;
      if (options.output) { await writeFile(resolve(options.output), text, { mode: 0o600 }); process.stderr.write(`Wrote ${resolve(options.output)}\n`); }
      else process.stdout.write(text);
    });
}

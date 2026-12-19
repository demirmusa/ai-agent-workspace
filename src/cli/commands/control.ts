import type { Command } from 'commander';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { DEFAULT_CONTROL_PORT, DEFAULT_CONTROL_URL, DEFAULT_UI_PORT } from '../../shared/core/control-endpoint.js';
import { NATIVE_CONTRACT } from '../../shared/contract/native-contract.js';
import { registerAgentCommands } from './control/agents.js';
import { registerAuditCommands } from './control/audit.js';
import { print, request } from './control/client.js';
import { registerDirectoryCommands } from './control/directory.js';
import { registerMaintenanceCommands } from './control/maintenance.js';
import { registerMilestoneCommands } from './control/milestones.js';
import { registerPluginCommands } from './control/plugins.js';
import { registerProjectCommands } from './control/projects.js';
import { registerQuestionCommands } from './control/questions.js';
import { registerRunCommands } from './control/runs.js';
import { registerScheduleCommands } from './control/schedules.js';
import { registerSettingsCommands } from './control/settings.js';
import { registerSkillCommands } from './control/skills.js';
import { registerTaskCommands } from './control/tasks.js';
import { registerTokenCommands } from './control/tokens.js';
import { registerTransferCommands } from './control/transfer.js';
import { registerWorkflowCommands } from './control/workflows.js';
import { registerWorkspaceCommands } from './control/workspaces.js';

export { controlRequest } from './control/client.js';

/**
 * `aiws control`: runs the local control service, and is a thin JSON client of its API (control/*.ts). Registering the
 * commands loads no server code: `serve` and `ui` import it when they run, so every other command starts quickly.
 */
export function registerControlCommands(program: Command): void {
  const control = program.command('control').description('Local-first Kanban, agent runs and the desktop backend.');
  control.option('--url <url>', `control server URL (default: AIWS_CONTROL_URL, the running local service, then ${DEFAULT_CONTROL_URL})`)
    .option('--json', 'machine-readable JSON', false);
  // The binary's commands never reach this tree (cli/index.ts hands them over), so the help names them here.
  const native = NATIVE_CONTRACT.nativeCommands.filter((path) => path.startsWith('control ')).map((path) => path.slice('control '.length));
  control.addHelpText('after', `\nCommands of the native aiws binary (aiws control <command> --help shows their options):\n  ${native.join(', ')}`);
  control.command('serve').description('Start the API and web UI; no GitHub account is required. With --no-ui the API alone (aiws control ui serves the UI on its own).')
    .option('--host <host>', 'listen address', process.env.AIWS_CONTROL_HOST ?? '127.0.0.1')
    .option('--port <port>', 'listen port', process.env.AIWS_CONTROL_PORT ?? String(DEFAULT_CONTROL_PORT))
    .option('--data-dir <path>', 'persistent control data directory', process.env.AIWS_CONTROL_DATA_DIR ?? process.env.AIWS_CONTROL_DATA ?? resolve(homedir(), '.aiws', 'control'))
    .option('--projects-root <path>', 'folder repositories cloned by URL go to (default: AIWS_CONTROL_PROJECTS_ROOT, else projects in the data directory)')
    .option('--worktrees-root <path>', 'folder new task worktrees go to (default: AIWS_CONTROL_WORKTREES_ROOT, else wt in the data directory)')
    .option('--no-ui', 'serve only the API, sign-in pages and plugin files, not the UI (default: AIWS_CONTROL_UI); the desktop app needs the UI, so connect it to a service with its UI or to the aiws control ui address')
    .action(async (options) => {
      const { startControlServer } = await import('../../control-server/server.js');
      const running = await startControlServer({ host: options.host, port: Number(options.port), dataDir: resolve(options.dataDir), ...(options.ui === false ? { ui: false } : {}), ...(options.projectsRoot ? { projectsRoot: resolve(options.projectsRoot) } : {}), ...(options.worktreesRoot ? { worktreesRoot: resolve(options.worktreesRoot) } : {}), ...(process.env.AIWS_CONTROL_TOKEN ? { token: process.env.AIWS_CONTROL_TOKEN } : {}) });
      process.stdout.write(`AI Agent Workspace: ${running.url}\n`);
      // The token itself is never printed: it stays in its 0600 file until the first administrator has signed in.
      if (running.auth.signIn) process.stdout.write(`Sign-in: ${running.auth.methods().map((method) => method.name).join(', ')} at ${running.auth.publicUrl}\n`);
      if (running.auth.bootstrapPending && running.auth.bootstrapFile) process.stdout.write(`First administrator: sign in with the bootstrap token in ${running.auth.bootstrapFile}\n`);
      const close = () => { void running.close().then(() => { process.exitCode = 0; }); };
      process.once('SIGINT', close); process.once('SIGTERM', close);
    });
  control.command('ui').description('Start the web UI alone: it serves the UI and forwards the API to a running control service (aiws control serve --no-ui).')
    .option('--controller <url>', `control service the UI forwards to (default: AIWS_UI_CONTROLLER_URL, else ${DEFAULT_CONTROL_URL})`, process.env.AIWS_UI_CONTROLLER_URL ?? DEFAULT_CONTROL_URL)
    .option('--host <host>', 'listen address', process.env.AIWS_UI_HOST ?? '127.0.0.1')
    .option('--port <port>', 'listen port', process.env.AIWS_UI_PORT ?? String(DEFAULT_UI_PORT))
    .action(async (options) => {
      const { startUiServer } = await import('../../control-server/ui-server.js');
      const running = await startUiServer({ host: options.host, port: Number(options.port), controllerUrl: options.controller });
      process.stdout.write(`AI Agent Workspace UI: ${running.url} (controller: ${running.controller})\n`);
      for (const warning of running.warnings) process.stderr.write(`Warning: ${warning}\n`);
      const close = () => { void running.close().then(() => { process.exitCode = 0; }); };
      process.once('SIGINT', close); process.once('SIGTERM', close);
    });
  control.command('state').action(async (_options, command) => print(await request(command, '/api/state')));
  registerAgentCommands(control);
  registerWorkflowCommands(control);
  registerSkillCommands(control);
  registerSettingsCommands(control);
  registerMaintenanceCommands(control);
  registerProjectCommands(control);
  registerPluginCommands(control);
  registerDirectoryCommands(control);
  registerTokenCommands(control);
  registerAuditCommands(control);
  registerTaskCommands(control);
  registerMilestoneCommands(control);
  registerWorkspaceCommands(control);
  registerScheduleCommands(control);
  registerRunCommands(control);
  registerQuestionCommands(control);
  registerTransferCommands(control);
}

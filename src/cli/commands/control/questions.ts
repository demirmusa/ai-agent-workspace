import type { Command } from 'commander';
import { pagedList, pageOptions, print, request, segment } from './client.js';

/** Answering operator questions. Asking one from inside a run is `aiws control ask` of the native binary. */
export function registerQuestionCommands(control: Command): void {
  const questions = control.command('questions').description('Agent-specific questions and answers.');
  pageOptions(questions.command('list').option('--status <status>', 'pending, answered or cancelled').option('--task <id>').option('--run <id>'))
    .action(async (options, command) => print(await pagedList(command, '/api/questions', { status: options.status, taskId: options.task, runId: options.run }, options)));
  questions.command('answer <id> <answer>').action(async (id, answer, _options, command) => print(await request(command, `/api/questions/${segment(id)}/answer`, 'POST', { answer })));
}

import type { Command } from 'commander';
import { print, request, segment } from './client.js';

/** Answering operator questions. Asking one from inside a run is `aiws control ask` of the native binary. */
export function registerQuestionCommands(control: Command): void {
  const questions = control.command('questions').description('Agent-specific questions and answers.');
  questions.command('list').action(async (_options, command) => print((await request(command, '/api/state')).questions));
  questions.command('answer <id> <answer>').action(async (id, answer, _options, command) => print(await request(command, `/api/questions/${segment(id)}/answer`, 'POST', { answer })));
}

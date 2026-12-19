/**
 * Input for a terminal's PTY from a console: typed text, or a console's answers to the questions a program asked the
 * terminal in its output (device attributes `ESC[c`, cursor position `ESC[6n`, modes `ESC[?2004$p`, colors `ESC]11;?`).
 *
 * Every console that shows a terminal parses its output with its own xterm, and each xterm answers those questions. The
 * program reads one answer; a second one (another window, another browser) arrives after it stopped waiting and is read
 * as typed text, so the shell or the agent's prompt shows `[?1;2c[?2004;1$y]11;rgb:1616/1515/1818\`. A console sends its
 * answers apart from typed text with `reply`: where the output stream stood after the output it answered. The first
 * answer for a stretch of output goes to the PTY; later answers to the same or earlier output do not.
 */
import { ControlError } from './types.js';

export interface TerminalInput { data: string; reply?: number }

const INPUT_LIMIT = 65536;

/** Reads the body of a terminal input request: `{ data }`, or `{ data, reply }` for a console's answers. */
export function terminalInput(value: unknown): TerminalInput {
  const body = (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as { data?: unknown; reply?: unknown };
  if (typeof body.data !== 'string' || body.data.length > INPUT_LIMIT) throw new ControlError(`Terminal input must be text (maximum ${INPUT_LIMIT} characters).`);
  if (body.reply === undefined) return { data: body.data };
  if (!Number.isSafeInteger(body.reply) || (body.reply as number) < 0) throw new ControlError('A terminal reply must name the output offset it answers.');
  return { data: body.data, reply: body.reply as number };
}

/** The furthest output offset each PTY has been answered for; a PTY's handle lives as long as its process. */
const answered = new WeakMap<object, number>();

/** Writes input to a PTY; returns false for answers to output that a console has answered already. */
export function writeTerminalInput(handle: { input?(data: string): void }, input: TerminalInput): boolean {
  if (input.reply !== undefined) {
    if (input.reply <= (answered.get(handle) ?? -1)) return false;
    answered.set(handle, input.reply);
  }
  handle.input?.(input.data);
  return true;
}

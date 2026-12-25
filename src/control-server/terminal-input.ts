/**
 * Input for a terminal's PTY from a console: typed text, or a console's answers to the questions a program asked the
 * terminal in its output (device attributes `ESC[c`, cursor position `ESC[6n`, modes `ESC[?2004$p`, colors `ESC]11;?`).
 *
 * Every console that shows a terminal parses its output with its own xterm, and each xterm answers those questions. The
 * program reads one answer; a second one (another window, another browser) arrives after it stopped waiting and is read
 * as typed text, so the shell or the agent's prompt shows `[?1;2c[?2004;1$y]11;rgb:1616/1515/1818\`. A console sends its
 * answers apart from typed text with `reply`: where the output stream stood after the output it answered. The first
 * answer for a stretch of output goes to the PTY; later answers to the same or earlier output do not.
 *
 * A console whose request got no answer sends it again with the same `id`, so input that did arrive is not typed twice.
 */
import { ControlError } from './types.js';

export interface TerminalInput { data: string; reply?: number; id?: string }

const INPUT_LIMIT = 65536;
const ID_LIMIT = 64;
/** How many of a PTY's latest request ids are kept; a repeat follows its original within seconds. */
const KEPT_IDS = 256;

/** Reads the body of a terminal input request: `{ data }`, or `{ data, reply }` for a console's answers, each with an optional `id`. */
export function terminalInput(value: unknown): TerminalInput {
  const body = (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as { data?: unknown; reply?: unknown; id?: unknown };
  if (typeof body.data !== 'string' || body.data.length > INPUT_LIMIT) throw new ControlError(`Terminal input must be text (maximum ${INPUT_LIMIT} characters).`);
  if (body.id !== undefined && (typeof body.id !== 'string' || !body.id || body.id.length > ID_LIMIT)) throw new ControlError(`A terminal input id must be text (maximum ${ID_LIMIT} characters).`);
  const input: TerminalInput = body.id === undefined ? { data: body.data } : { data: body.data, id: body.id };
  if (body.reply === undefined) return input;
  if (!Number.isSafeInteger(body.reply) || (body.reply as number) < 0) throw new ControlError('A terminal reply must name the output offset it answers.');
  return { ...input, reply: body.reply as number };
}

/** The furthest output offset each PTY has been answered for; a PTY's handle lives as long as its process. */
const answered = new WeakMap<object, number>();

const written = new WeakMap<object, Set<string>>();

/** Writes input to a PTY; returns false for a repeated request and for answers to output that was answered already. */
export function writeTerminalInput(handle: { input?(data: string): void }, input: TerminalInput): boolean {
  if (input.id !== undefined) {
    const ids = written.get(handle) ?? new Set<string>();
    if (ids.has(input.id)) return false;
    written.set(handle, ids.add(input.id));
    if (ids.size > KEPT_IDS) ids.delete(ids.values().next().value!);
  }
  if (input.reply !== undefined) {
    if (input.reply <= (answered.get(handle) ?? -1)) return false;
    answered.set(handle, input.reply);
  }
  handle.input?.(input.data);
  return true;
}

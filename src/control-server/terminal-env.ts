/**
 * The environment of a program in a terminal. The terminal is an xterm with truecolor, whatever environment the service
 * itself started in: a service launched from an agent's shell (Codex sets NO_COLOR=1 and CODEX_CI=1 there) or from a CI
 * job would otherwise pass its colorless settings to every terminal, and Claude, Codex, AGY and shells would print
 * without their colors. The PTY host imports nothing from the server, so this module imports nothing either.
 */

/** Variables that turn colors off for a program (or put it in a plain, non-interactive output mode) when present. */
const COLORLESS_WHEN_SET = ['NO_COLOR', 'NODE_DISABLE_COLORS', 'CODEX_CI'];
/** Variables that turn colors off only with these values. */
const COLORLESS_VALUES: Readonly<Record<string, readonly string[]>> = { FORCE_COLOR: ['0', 'false'], CLICOLOR: ['0'] };

export const TERMINAL_COLOR_ENV = { TERM: 'xterm-256color', COLORTERM: 'truecolor' } as const;

/** `env` without the variables that would turn the terminal's colors off, and with the terminal's own TERM and COLORTERM. */
export function terminalEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> {
  const result: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    // Windows names are case-insensitive: `No_Color` turns colors off as well, and a second `term` would shadow TERM.
    const name = key.toUpperCase();
    if (COLORLESS_WHEN_SET.includes(name) || name in TERMINAL_COLOR_ENV) continue;
    if (COLORLESS_VALUES[name]?.includes(String(value).trim().toLowerCase())) continue;
    result[key] = value;
  }
  return { ...result, ...TERMINAL_COLOR_ENV };
}

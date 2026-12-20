import { describe, expect, it } from 'vitest';
import { terminalEnv } from '../terminal-env.js';

describe('terminal environment', () => {
  it('drops what turns colors off and sets the xterm truecolor terminal', () => {
    const env = terminalEnv({ PATH: '/bin', NO_COLOR: '1', No_Color: '', CODEX_CI: '1', NODE_DISABLE_COLORS: '1', FORCE_COLOR: '0', CLICOLOR: '0', TERM: 'dumb', term: 'dumb', COLORTERM: '' });
    expect(env).toEqual({ PATH: '/bin', TERM: 'xterm-256color', COLORTERM: 'truecolor' });
  });

  it('keeps settings that ask for colors', () => {
    expect(terminalEnv({ FORCE_COLOR: '3', CLICOLOR: '1', CLICOLOR_FORCE: '1' })).toEqual({ FORCE_COLOR: '3', CLICOLOR: '1', CLICOLOR_FORCE: '1', TERM: 'xterm-256color', COLORTERM: 'truecolor' });
  });
});

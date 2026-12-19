import { afterEach, describe, expect, it, vi } from 'vitest';

// `aiws control serve` only passes its options on; the server is replaced here. `aiws control ui` is a command of the
// native binary.
const started = vi.hoisted(() => ({ control: [] as unknown[] }));
// Each command imports its server module when it runs, so the CLI's other commands load no server code.
vi.mock('../../control-server/server.js', async (original) => ({
  ...await original<typeof import('../../control-server/server.js')>(),
  startControlServer: vi.fn(async (options: unknown) => { started.control.push(options); return { url: 'http://127.0.0.1:1', auth: { signIn: undefined }, close: async () => undefined }; }),
}));
const { createProgram } = await import('../program.js');
const { isNativeCommand } = await import('../../shared/core/native-binary.js');

// The commands wait for SIGINT and SIGTERM to close their server; the stand-ins need no closing.
const run = (...args: string[]) => { vi.spyOn(process, 'once').mockImplementation(() => process); return createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', ...args]); };
afterEach(() => { started.control.length = 0; vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('starting the control service and the UI separately', () => {
  it('serves the UI with the service by default and leaves it out with --no-ui', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await run('serve', '--port', '56001', '--data-dir', 'data');
    expect(started.control[0]).toMatchObject({ port: 56001 }); expect(started.control[0]).not.toHaveProperty('ui');
    await run('serve', '--no-ui', '--port', '56001', '--data-dir', 'data');
    expect(started.control[1]).toMatchObject({ ui: false });
  });
  it('hands aiws control ui to the native binary, with its options and environment', () => {
    // The binary owns the command whole (rust/crates/aiws-ui); its options and environment are tested in
    // control-server/tests/control-ui-server.test.ts.
    for (const line of [['control', 'ui'], ['control', 'ui', '--controller', 'http://10.0.0.5:4317', '--host', '0.0.0.0', '--port', '56002'], ['-v', 'control', '--url', 'x', 'ui']]) expect(isNativeCommand(line), line.join(' ')).toBe(true);
    expect(createProgram().commands.find((command) => command.name() === 'control')!.commands.map((command) => command.name())).not.toContain('ui');
  });
});

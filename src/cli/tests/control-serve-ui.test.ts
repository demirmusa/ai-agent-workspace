import { afterEach, describe, expect, it, vi } from 'vitest';

// `aiws control serve` and `aiws control ui` only pass their options on; the servers are replaced here and tested in
// control-server/tests/control-ui-server.test.ts.
const started = vi.hoisted(() => ({ control: [] as unknown[], ui: [] as unknown[] }));
// Each command imports its server module when it runs, so the CLI's other commands load no server code.
vi.mock('../../control-server/server.js', async (original) => ({
  ...await original<typeof import('../../control-server/server.js')>(),
  startControlServer: vi.fn(async (options: unknown) => { started.control.push(options); return { url: 'http://127.0.0.1:1', auth: { signIn: undefined }, close: async () => undefined }; }),
}));
vi.mock('../../control-server/ui-server.js', async (original) => ({
  ...await original<typeof import('../../control-server/ui-server.js')>(),
  startUiServer: vi.fn(async (options: unknown) => { started.ui.push(options); return { url: 'http://127.0.0.1:2', controller: 'http://127.0.0.1:1', warnings: (options as { host?: string }).host === '0.0.0.0' ? ['Set the proxy secret.'] : [], close: async () => undefined }; }),
}));
const { createProgram } = await import('../program.js');

// The commands wait for SIGINT and SIGTERM to close their server; the stand-ins need no closing.
const run = (...args: string[]) => { vi.spyOn(process, 'once').mockImplementation(() => process); return createProgram().exitOverride().parseAsync(['node', 'aiws', 'control', ...args]); };
afterEach(() => { started.control.length = 0; started.ui.length = 0; vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('starting the control service and the UI separately', () => {
  it('serves the UI with the service by default and leaves it out with --no-ui', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await run('serve', '--port', '56001', '--data-dir', 'data');
    expect(started.control[0]).toMatchObject({ port: 56001 }); expect(started.control[0]).not.toHaveProperty('ui');
    await run('serve', '--no-ui', '--port', '56001', '--data-dir', 'data');
    expect(started.control[1]).toMatchObject({ ui: false });
  });
  it('starts the UI alone against a controller URL, from options or the environment', async () => {
    const output: string[] = [], errors: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((text) => { output.push(String(text)); return true; });
    vi.spyOn(process.stderr, 'write').mockImplementation((text) => { errors.push(String(text)); return true; });
    await run('ui', '--controller', 'http://10.0.0.5:4317', '--host', '0.0.0.0', '--port', '56002');
    expect(started.ui[0]).toEqual({ controllerUrl: 'http://10.0.0.5:4317', host: '0.0.0.0', port: 56002 });
    expect(output.join('')).toBe('AI Agent Workspace UI: http://127.0.0.1:2 (controller: http://127.0.0.1:1)\n');
    // The server's start-up warnings (such as a missing proxy secret) go to stderr.
    expect(errors.join('')).toBe('Warning: Set the proxy secret.\n');
    vi.stubEnv('AIWS_UI_CONTROLLER_URL', 'http://controller:4317'); vi.stubEnv('AIWS_UI_HOST', '0.0.0.0'); vi.stubEnv('AIWS_UI_PORT', '8080');
    await run('ui');
    expect(started.ui[1]).toEqual({ controllerUrl: 'http://controller:4317', host: '0.0.0.0', port: 8080 });
    vi.unstubAllEnvs();
    await run('ui');
    expect(started.ui[2]).toEqual({ controllerUrl: 'http://127.0.0.1:4317', host: '127.0.0.1', port: 4318 });
  });
});

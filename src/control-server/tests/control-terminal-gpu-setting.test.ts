import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startControlServer, type RunningControlServer } from '../server.js';

const roots: string[] = [], servers: RunningControlServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
async function boot(dataDir: string): Promise<RunningControlServer> {
  const server = await startControlServer({ port: 0, dataDir, staticDir: dataDir }); servers.push(server);
  return server;
}

describe('terminal GPU rendering setting', () => {
  it('is on by default, also in settings saved before it existed, and survives other saves and a restart', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiws-terminal-gpu-')); roots.push(root);
    const dataDir = join(root, 'data'); mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ maxConcurrent: 4 }));
    let server = await boot(dataDir);
    expect(server.service.store.state.settings.terminalGpu).toBe(true);
    const response = await fetch(`${server.url}/api/settings`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ terminalGpu: false }) });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { terminalGpu: unknown }).terminalGpu).toBe(false);
    expect(server.service.updateSettings({ maxConcurrent: 5 }).terminalGpu).toBe(false);
    expect(() => server.service.updateSettings({ terminalGpu: 'off' })).toThrow('terminalGpu');
    expect(server.service.store.state.settings.terminalGpu).toBe(false);
    await server.close(); servers.splice(servers.indexOf(server), 1);
    expect(JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8')).terminalGpu).toBe(false);
    server = await boot(dataDir);
    expect(server.service.store.state.settings.terminalGpu).toBe(false);
    expect(server.service.updateSettings({ terminalGpu: true }).terminalGpu).toBe(true);
  });
});

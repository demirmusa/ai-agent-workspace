import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { ControlService } from '../service.js';
import { startControlServer, type RunningControlServer } from '../server.js';
import { ProviderDetector } from '../provider-detection.js';
import { findExecutable } from '../../shared/core/command.js';

const roots: string[] = [], services: ControlService[] = [], servers: RunningControlServer[] = [];
function root(): string { const value = mkdtempSync(join(tmpdir(), 'aiws-provider-settings-')); roots.push(value); return value; }
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(services.splice(0).map((service) => service.close()));
  for (const value of roots.splice(0)) rmSync(value, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('provider settings', () => {
  it('keeps per-provider default and disabled models, never disabling the default model', async () => {
    const directory = root();
    const service = await ControlService.open({ dataDir: join(directory, 'data') }); services.push(service);
    expect(() => service.updateSettings({ defaultModels: { typo: 'x' } })).toThrow('defaultModels');
    expect(() => service.updateSettings({ disabledModels: { codex: 'x' } })).toThrow('disabledModels');
    const saved = service.updateSettings({ defaultModels: { codex: 'gpt-a' }, disabledModels: { codex: ['gpt-a', 'gpt-b'] } });
    expect(saved).toMatchObject({ defaultModels: { codex: 'gpt-a' }, disabledModels: { codex: ['gpt-b'] } });
    expect(service.updateSettings({ maxConcurrent: 2 })).toMatchObject({ defaultModels: { codex: 'gpt-a' }, disabledModels: { codex: ['gpt-b'] } });
    expect(service.updateSettings({ defaultModels: { codex: '' } }).defaultModels).toEqual({});
  });

  it('validates added providers, the default and custom providers, and blocks providers that are not added for new work', async () => {
    const directory = root(); const workspace = join(directory, 'workspace'); mkdirSync(workspace);
    const service = await ControlService.open({ dataDir: join(directory, 'data') }); services.push(service);
    // A new installation adds only the default provider; the others are added one by one.
    expect(service.snapshot().settings).toMatchObject({ defaultProvider: 'codex', addedProviders: ['codex'], customProviders: [] });
    expect(service.updateSettings({ addedProviders: ['codex', 'claude', 'opencode', 'agy', 'copilot'] }).addedProviders).toEqual(['codex', 'claude', 'opencode', 'agy', 'copilot']);
    expect(() => service.updateSettings({ addedProviders: ['claude'] })).toThrow('cannot be removed');
    expect(() => service.updateSettings({ addedProviders: ['codex', 'typo'] })).toThrow('addedProviders');
    expect(() => service.updateSettings({ addedProviders: [] })).toThrow('at least one');
    expect(() => service.updateSettings({ customProviders: [{ name: '', executable: 'x' }] })).toThrow('name');
    expect(() => service.updateSettings({ customProviders: [{ name: 'A', executable: '' }] })).toThrow('executable');
    expect(() => service.updateSettings({ customProviders: [{ name: 'Codex', id: 'codex', executable: 'x' }] })).toThrow('Invalid custom provider id');
    expect(() => service.updateSettings({ customProviders: [{ name: 'Same', executable: 'x' }, { name: 'same', executable: 'y' }] })).toThrow('twice');
    expect(() => service.updateSettings({ customProviders: [{ name: 'A', executable: 'x', args: ['a\nb'] }] })).toThrow('arguments');
    // Providers are kept in registry order, custom ones after them; defining a custom provider adds it.
    const settings = service.updateSettings({ defaultProvider: 'claude', addedProviders: ['copilot', 'claude', 'claude'], customProviders: [{ name: 'My Agent', executable: 'aider', args: ['--yes'], enabled: false }] });
    expect(settings).toMatchObject({ defaultProvider: 'claude', addedProviders: ['claude', 'copilot', 'my-agent'] });
    expect(settings.customProviders).toEqual([{ id: 'my-agent', name: 'My Agent', executable: 'aider', args: ['--yes'] }]);
    expect(service.updateSettings({ addedProviders: [...settings.addedProviders, 'agy'] }).addedProviders).toEqual(['claude', 'agy', 'copilot', 'my-agent']);
    // A removed custom provider stays defined and can be added again; deleting it takes it off the list.
    expect(service.updateSettings({ addedProviders: ['claude', 'copilot'] })).toMatchObject({ addedProviders: ['claude', 'copilot'], customProviders: [{ id: 'my-agent' }] });
    expect(() => service.updateSettings({ addedProviders: ['claude', 'unknown-tool'] })).toThrow('custom providers');
    expect(service.updateSettings({ addedProviders: ['my-agent', 'claude', 'copilot'] }).addedProviders).toEqual(['claude', 'copilot', 'my-agent']);
    expect(service.updateSettings({ customProviders: [] }).addedProviders).toEqual(['claude', 'copilot']);
    expect(() => service.updateSettings({ defaultProvider: 'codex' })).toThrow('cannot be removed');
    const project = service.createProject({ name: 'Providers', repositoryPath: workspace });
    expect(() => service.createTask({ projectId: project.id, title: 'Not added', provider: 'codex' })).toThrow('not added in work settings');
    expect(service.createTask({ projectId: project.id, title: 'Command', provider: 'command', command: { executable: 'node', args: [] } }).provider).toBe('command');
    const inherited = service.createTask({ projectId: project.id, title: 'Inherited' });
    expect(inherited.provider).toBe('claude');
    expect(service.updateTask(inherited.id, { title: 'Renamed' }).provider).toBe('claude');
    // Agent profiles take only added providers; one kept from before stays editable.
    expect(() => service.catalog.createAgent({ name: 'Codex agent', provider: 'codex' })).toThrow('not added in work settings');
    const agent = service.catalog.createAgent({ name: 'Copilot agent', provider: 'copilot' });
    service.updateSettings({ addedProviders: ['claude'] });
    expect(service.catalog.updateAgent(agent.id, { name: 'Still copilot' })).toMatchObject({ name: 'Still copilot', provider: 'copilot' });
    expect(() => service.catalog.updateAgent(agent.id, { provider: 'agy' })).toThrow('not added in work settings');
    // A project may add its own providers; its default always counts as added there.
    const local = service.updateProject(project.id, { providerSettings: { addedProviders: ['claude', 'codex'] } });
    expect(service.snapshot().resolvedProviderSettings[local.id]).toMatchObject({ addedProviders: ['codex', 'claude'] });
    expect(service.createTask({ projectId: project.id, title: 'Project codex', provider: 'codex' }).provider).toBe('codex');
    // Agent profiles belong to every project, so they follow the work settings, as the agent editor does.
    expect(() => service.catalog.createAgent({ name: 'Project codex agent', provider: 'codex' })).toThrow('not added in work settings');
    expect(() => service.updateProject(project.id, { providerSettings: { defaultProvider: 'agy', addedProviders: ['claude'] } })).toThrow('cannot be removed');
    service.updateProject(project.id, { providerSettings: { defaultProvider: 'agy' } });
    expect(service.snapshot().resolvedProviderSettings[local.id]).toMatchObject({ defaultProvider: 'agy', addedProviders: ['claude', 'agy'] });
    // A custom provider the project defines is added there.
    service.updateProject(project.id, { providerSettings: { customProviders: [{ name: 'Local tool', executable: 'tool' }] } });
    expect(service.snapshot().resolvedProviderSettings[local.id]).toMatchObject({ addedProviders: ['claude', 'local-tool'], customProviders: [{ id: 'local-tool' }] });
  });

  it('loads settings files written before added providers: every provider and custom provider left on is added', async () => {
    const directory = root(); const dataDir = join(directory, 'data'); mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ systemEnabled: true, defaultProvider: 'opencode', maxConcurrent: 2, executionMode: 'native', dockerImage: 'aiws-control-worker:local', autoSyncSeconds: 0, providerArgs: { codex: [], claude: [], opencode: [], agy: [] }, agentTrigger: '/ai' }));
    let service = await ControlService.open({ dataDir }); services.push(service);
    expect(service.snapshot().settings).toMatchObject({ defaultProvider: 'opencode', maxConcurrent: 2, addedProviders: ['codex', 'claude', 'opencode', 'agy', 'copilot'], customProviders: [] });
    await service.close(); services.splice(services.indexOf(service), 1);
    const saved = JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8')) as Record<string, unknown>;
    delete saved.addedProviders;
    // The old disabled list and custom switches: the default stays added, unknown names are dropped, every provider left on is added.
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ ...saved, defaultProvider: 'opencode', disabledProviders: ['claude', 'opencode', 'bogus', 'copilot'], customProviders: [{ id: 'good', name: 'Good', executable: 'good', enabled: true }, { name: '', executable: 'bad' }, { id: 'off', name: 'Off', executable: 'off', args: [], enabled: false }] }));
    service = await ControlService.open({ dataDir }); services.push(service);
    expect(service.snapshot().settings).toMatchObject({ defaultProvider: 'opencode', addedProviders: ['codex', 'opencode', 'agy', 'good'] });
    expect(service.snapshot().settings.customProviders).toEqual([{ id: 'good', name: 'Good', executable: 'good', args: [] }, { id: 'off', name: 'Off', executable: 'off', args: [] }]);
    expect(service.snapshot().settings).not.toHaveProperty('disabledProviders');
    await service.close(); services.splice(services.indexOf(service), 1);
    // Saved once migrated, the added list is kept as it is, and the default is added to an added list that lost it.
    const migrated = JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8')) as Record<string, unknown>;
    expect(migrated).toMatchObject({ addedProviders: ['codex', 'opencode', 'agy', 'good'] });
    expect(migrated).not.toHaveProperty('disabledProviders');
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ ...migrated, addedProviders: ['claude', 'bogus'], disabledProviders: ['claude'] }));
    service = await ControlService.open({ dataDir }); services.push(service);
    expect(service.snapshot().settings.addedProviders).toEqual(['claude', 'opencode']);
    // A project override of that time lists the providers it disabled.
    const workspace = join(directory, 'workspace'); mkdirSync(workspace);
    const project = service.createProject({ name: 'Old override', repositoryPath: workspace });
    service.store.state.projects.find((item) => item.id === project.id)!.providerSettings = { disabledProviders: ['claude', 'agy'], customProviders: [{ id: 'p-on', name: 'On', executable: 'on', args: [], enabled: true }, { id: 'p-off', name: 'Off', executable: 'off', args: [], enabled: false }] } as never;
    service.store.scheduleSave(); await service.close(); services.splice(services.indexOf(service), 1);
    service = await ControlService.open({ dataDir }); services.push(service);
    expect(service.snapshot().projects.find((item) => item.id === project.id)!.providerSettings).toEqual({ addedProviders: ['codex', 'opencode', 'copilot', 'p-on'], customProviders: [{ id: 'p-on', name: 'On', executable: 'on', args: [] }, { id: 'p-off', name: 'Off', executable: 'off', args: [] }] });
    expect(service.snapshot().resolvedProviderSettings[project.id]).toMatchObject({ addedProviders: ['codex', 'opencode', 'copilot', 'p-on'] });
  });

  it('detects provider CLIs, configuration homes and session counts through a cached endpoint', async () => {
    const directory = root(); const probed: string[] = [];
    mkdirSync(join(directory, '.codex', 'sessions', '2026', '10'), { recursive: true });
    writeFileSync(join(directory, '.codex', 'sessions', '2026', '10', 'a.jsonl'), '{}'); writeFileSync(join(directory, '.codex', 'sessions', '2026', '10', 'b.jsonl'), '{}');
    mkdirSync(join(directory, '.claude', 'projects', 'p'), { recursive: true }); writeFileSync(join(directory, '.claude', 'projects', 'p', 'c.jsonl'), '{}');
    for (const session of ['s1', 's2', 's3']) { mkdirSync(join(directory, '.copilot', 'session-state', session), { recursive: true }); if (session !== 's3') writeFileSync(join(directory, '.copilot', 'session-state', session, 'events.jsonl'), '{}'); }
    const server = await startControlServer({ port: 0, dataDir: join(directory, 'data'), token: 'detect-test', providerDetection: { home: directory, env: {}, probe: async (executable) => { probed.push(executable); return executable === 'claude' ? { path: '/bin/claude', version: '2.0.0 (Claude Code)' } : { path: null, version: null }; } } });
    servers.push(server); server.service.updateSettings({ autoSyncSeconds: 0, customProviders: [{ name: 'Aider', executable: 'aider' }] });
    const get = async (query = '') => { const response = await fetch(`${server.url}/api/providers/detect${query}`, { headers: { Authorization: 'Bearer detect-test' } }); expect(response.status).toBe(200); return response.json() as Promise<{ providers: Array<Record<string, unknown>>; checkedAt: string }>; };
    const result = await get();
    expect(result.providers.map((item) => item.id)).toEqual(['codex', 'claude', 'opencode', 'agy', 'copilot', 'aider']);
    expect(result.providers.find((item) => item.id === 'claude')).toMatchObject({ installed: true, version: '2.0.0 (Claude Code)', homeExists: true, sessions: 1 });
    expect(result.providers.find((item) => item.id === 'codex')).toMatchObject({ installed: false, homeExists: true, sessions: 2 });
    expect(result.providers.find((item) => item.id === 'opencode')).toMatchObject({ installed: false, homeExists: false, sessions: null });
    expect(result.providers.find((item) => item.id === 'copilot')).toMatchObject({ installed: false, homeExists: true, sessions: 2 });
    expect(result.providers.find((item) => item.id === 'aider')).toMatchObject({ kind: 'custom', executable: 'aider', installed: false });
    await get(); expect(probed).toHaveLength(6);
    await get('?refresh=1'); expect(probed).toHaveLength(12);
    expect((await fetch(`${server.url}/api/providers/detect`)).status).toBe(401);
  });

  it('finds executables on PATH without a shell and reads their version asynchronously', async () => {
    const directory = root(); const bin = join(directory, 'bin'); mkdirSync(bin);
    const script = join(bin, 'fake.cjs'); writeFileSync(script, "console.log('fake-cli 1.2.3')");
    const launcher = join(bin, process.platform === 'win32' ? 'fakecli.cmd' : 'fakecli');
    writeFileSync(launcher, process.platform === 'win32' ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o755 });
    const env = { PATH: `${join(directory, 'missing')}${delimiter}${bin}`, PATHEXT: '.EXE;.CMD', ...(process.env.ComSpec ? { ComSpec: process.env.ComSpec } : {}), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) };
    expect((await findExecutable('fakecli', env))?.toLowerCase()).toBe(launcher.toLowerCase());
    expect(await findExecutable('not-installed-cli', env)).toBeNull();
    const detector = new ProviderDetector({ home: directory, env });
    const result = await detector.detect([{ id: 'fake', name: 'Fake', executable: 'fakecli', args: [], enabled: true }]);
    expect(result.providers.find((item) => item.id === 'fake')).toMatchObject({ installed: true, version: 'fake-cli 1.2.3' });
  });
});

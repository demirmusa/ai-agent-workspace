import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { AUTH_FILE } from '../auth/store.js';
import { CREDENTIALS_KEY_ENV, CREDENTIALS_KEY_FILE } from '../auth/provider-credentials.js';
import { executionBackends, type AgentPaths, type ExecutionBackend, type LaunchSpec, type PreparedLaunch, type RuntimeCallbacks, type RuntimeHandle } from '../execution-backends/index.js';
import { prepareRuntime } from '../runner.js';
import { defaultWorker } from '../execution-backends/worker.js';
import { ControlService } from '../service.js';
import type { RunningControlServer } from '../server.js';
import { MASTER, call, ok, oidcOptions, signInTestKit, signedIn } from './helpers/sign-in.js';
import type { Project, Run, Task } from '../types.js';
import { everyProvider } from './helpers/every-provider.js';
import { aiProviders } from '../ai-providers/index.js';
import { storedEvents, storedMessages } from './helpers/journal.js';

const { temporary, provider, boot, start, stop } = signInTestKit();

/** Keys long enough to be redacted and to show a hint; none of them may reach a run of another team. */
const KEYS = {
  installationAnthropic: 'sk-ant-installation-0000000000000001',
  installationOpenai: 'sk-openai-installation-000000000002',
  alpha: 'sk-ant-team-alpha-11111111111111111',
  beta: 'sk-ant-team-beta-222222222222222222',
  betaOpenai: 'sk-openai-team-beta-333333333333333',
};

/** A worker backend that records what each provider turn would get and runs nothing. */
class CapturingBackend implements ExecutionBackend {
  readonly id = 'test-credentials';
  readonly name = 'Credential capture';
  readonly label = 'Credential capture';
  readonly capabilities = { host: false, pause: false, pty: false };
  readonly launches: { spec: LaunchSpec; prepared: PreparedLaunch; callbacks: RuntimeCallbacks }[] = [];
  agentPaths(): AgentPaths { return { workspace: '/w', input: '/i', skills: '/s', join: posix.join }; }
  prepare(spec: LaunchSpec): PreparedLaunch { return { executable: 'capture', args: [], input: spec.invocation.input, env: spec.env }; }
  launch(spec: LaunchSpec, prepared: PreparedLaunch, callbacks: RuntimeCallbacks): RuntimeHandle {
    this.launches.push({ spec, prepared, callbacks });
    return { pid: undefined, pause: async () => 'suspended', resume: async () => {}, stop: async () => { callbacks.close(137); } };
  }
}
let backend: CapturingBackend;
afterEach(() => { executionBackends.unregister('test-credentials'); });

function project(server: RunningControlServer, name: string): string {
  const folder = join(temporary(), name); mkdirSync(folder);
  return server.service.createProject({ name, repositoryPath: folder }).id;
}
/** Starts a task in the project and returns what its provider turn got; the turn ends at once. */
async function launch(server: RunningControlServer, projectId: string, provider = 'claude'): Promise<{ spec: LaunchSpec; run: Run }> {
  const task = server.service.createTask({ projectId, title: `Work in ${projectId}`, provider });
  const run = server.service.startTask(task.id);
  await vi.waitFor(() => expect(backend.launches.some((item) => item.spec.run.id === run.id)).toBe(true));
  const launched = backend.launches.find((item) => item.spec.run.id === run.id)!;
  launched.callbacks.output('stdout', `${JSON.stringify({ type: 'result', usage: { input_tokens: 100, output_tokens: 20 }, total_cost_usd: 0.5 })}\n`);
  launched.callbacks.close(0);
  return { spec: launched.spec, run: server.service.run(run.id) };
}
/** Every credential value the turn could see: its environment, the prepared command and the spec's credentials. */
const visible = (spec: LaunchSpec): string => JSON.stringify({ env: spec.env, credentials: spec.credentials });

/** Two teams with their own Anthropic keys; team Beta also has its own OpenAI key and may not use the installation's. */
async function teams() {
  vi.stubEnv('ANTHROPIC_API_KEY', KEYS.installationAnthropic); vi.stubEnv('OPENAI_API_KEY', KEYS.installationOpenai);
  vi.stubEnv('GEMINI_API_KEY', ''); vi.stubEnv('GOOGLE_API_KEY', ''); vi.stubEnv('COPILOT_GITHUB_TOKEN', ''); vi.stubEnv('OPENCODE_API_KEY', '');
  const idp = await provider(), { server, data } = await boot(oidcOptions(idp), MASTER);
  backend = new CapturingBackend(); executionBackends.register(backend);
  server.service.updateSettings({ executionMode: 'test-credentials', addedProviders: aiProviders.ids() });
  const alpha = await ok(call(server, 'token', '/teams', 'POST', { name: 'Alpha' })), beta = await ok(call(server, 'token', '/teams', 'POST', { name: 'Beta' }));
  const projects = { alpha: project(server, 'alpha'), beta: project(server, 'beta'), shared: project(server, 'shared') };
  await ok(call(server, 'token', `/teams/${alpha.id}/projects/${projects.alpha}`, 'PUT', {}));
  await ok(call(server, 'token', `/teams/${beta.id}/projects/${projects.beta}`, 'PUT', {}));
  await ok(call(server, 'token', `/teams/${alpha.id}/credentials/ANTHROPIC_API_KEY`, 'PUT', { value: KEYS.alpha }));
  await ok(call(server, 'token', `/teams/${beta.id}/credentials/ANTHROPIC_API_KEY`, 'PUT', { value: KEYS.beta }));
  await ok(call(server, 'token', `/teams/${beta.id}/credentials/OPENAI_API_KEY`, 'PUT', { value: ` ${KEYS.betaOpenai}\n` }));
  await ok(call(server, 'token', `/teams/${beta.id}/credentials`, 'PATCH', { installationCredentials: false }));
  return { idp, server, data, alpha, beta, projects };
}

describe('team provider credentials', () => {
  it('gives each run only the credentials of its project\'s team, never another team\'s', async () => {
    const { server, alpha, beta, projects } = await teams();
    const a = await launch(server, projects.alpha), b = await launch(server, projects.beta), shared = await launch(server, projects.shared);
    // Team Alpha: its own Anthropic key; the installation's OpenAI key, since Alpha may use the installation's.
    expect(a.spec.env.ANTHROPIC_API_KEY).toBe(KEYS.alpha);
    expect(a.spec.env.OPENAI_API_KEY).toBe(KEYS.installationOpenai);
    expect(a.spec.credentials).toMatchObject({ teamId: alpha.id, team: { ANTHROPIC_API_KEY: KEYS.alpha }, sources: { claude: 'team', codex: 'installation' } });
    // Team Beta: only its own keys (trimmed); nothing from the installation, not even for providers it has no key for.
    expect(b.spec.env.ANTHROPIC_API_KEY).toBe(KEYS.beta);
    expect(b.spec.env.OPENAI_API_KEY).toBe(KEYS.betaOpenai);
    expect(b.spec.credentials).toMatchObject({ teamId: beta.id, installation: [], sources: { claude: 'team', codex: 'team', agy: 'none', copilot: 'none', opencode: 'none' } });
    // The default team has no keys of its own: the installation's.
    expect(shared.spec.env.ANTHROPIC_API_KEY).toBe(KEYS.installationAnthropic);
    expect(shared.spec.credentials).toMatchObject({ teamId: 'default', team: {}, sources: { claude: 'installation' } });
    for (const [spec, others] of [[a.spec, [KEYS.beta, KEYS.betaOpenai, KEYS.installationAnthropic]], [b.spec, [KEYS.alpha, KEYS.installationAnthropic, KEYS.installationOpenai]], [shared.spec, [KEYS.alpha, KEYS.beta, KEYS.betaOpenai]]] as const)
      for (const other of others) expect(visible(spec)).not.toContain(other);
    // Each run records whose credentials it used, never a value.
    expect(a.run.credentialSource).toEqual({ teamId: alpha.id, source: 'team' });
    expect(shared.run.credentialSource).toEqual({ teamId: 'default', source: 'installation' });
    // Moving a project to another team changes the credentials of its next run at once.
    await ok(call(server, 'token', `/teams/${beta.id}/projects/${projects.alpha}`, 'PUT', {}));
    const moved = await launch(server, projects.alpha);
    expect(moved.spec.env.ANTHROPIC_API_KEY).toBe(KEYS.beta);
    expect(visible(moved.spec)).not.toContain(KEYS.alpha);
    // Removing a key falls back to the installation where the team may use it.
    await ok(call(server, 'token', `/teams/${alpha.id}/credentials/ANTHROPIC_API_KEY`, 'DELETE'));
    expect((await launch(server, projects.shared)).spec.env.ANTHROPIC_API_KEY).toBe(KEYS.installationAnthropic);
    await ok(call(server, 'token', `/teams/${beta.id}/credentials/OPENAI_API_KEY`, 'DELETE'));
    expect((await launch(server, projects.beta)).spec.env.OPENAI_API_KEY).toBeUndefined();
  });

  it('passes a Docker worker only its team\'s credentials, by name, never in the command line', async () => {
    const { server, projects } = await teams();
    const task: Task = server.service.task(server.service.createTask({ projectId: projects.beta, title: 'Docker', provider: 'claude' }).id);
    const project: Project = server.service.project(projects.beta), credentials = server.service.teamCredentials!.forProject(project);
    const run = { id: 'run_docker', taskId: task.id, provider: 'claude', status: 'running', startedAt: new Date().toISOString(), finishedAt: null, exitCode: null, executionMode: 'docker', pendingCommands: [], continuation: 0, terminalMode: 'stream' } as Run;
    const prepared = prepareRuntime(project, task, run, 'Do it', { worker: defaultWorker(), controlUrl: 'http://host.docker.internal:1', token: 'aiws_run_x', credentials });
    const names = prepared.args.flatMap((arg, index) => prepared.args[index - 1] === '--env' && /^[A-Z_]+$/.test(arg) ? [arg] : []);
    expect(names).toEqual(expect.arrayContaining(['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']));
    expect(names).not.toContain('GEMINI_API_KEY');
    expect(prepared.args.join(' ')).not.toMatch(/sk-/);
    // The docker CLI passes the values on from its own environment: the team's.
    expect(prepared.env.ANTHROPIC_API_KEY).toBe(KEYS.beta);
    expect(JSON.stringify(prepared.env)).not.toContain(KEYS.installationAnthropic);
  });

  it('keeps values write-only: lists show a hint, never the value, and the file holds them encrypted', async () => {
    const { server, data, alpha, beta } = await teams();
    const view = await ok(call(server, 'token', `/teams/${beta.id}/credentials`));
    expect(view).toMatchObject({ teamId: beta.id, teamName: 'Beta', installationCredentials: false });
    const claude = view.providers.find((item: { id: string }) => item.id === 'claude');
    expect(claude).toMatchObject({ source: 'team', variables: [{ name: 'ANTHROPIC_API_KEY', set: true, hint: `…${KEYS.beta.slice(-4)}`, updatedBy: null }] });
    expect(view.providers.find((item: { id: string }) => item.id === 'agy')).toMatchObject({ source: 'none', variables: [{ name: 'GEMINI_API_KEY', set: false }, { name: 'GOOGLE_API_KEY', set: false }] });
    // The same view, the team list and the state never hold a value.
    const everything = JSON.stringify([view, await ok(call(server, 'token', '/teams')), await ok(call(server, 'token', `/teams/${alpha.id}`)), await ok(call(server, 'token', '/state'))]);
    for (const key of [KEYS.alpha, KEYS.beta, KEYS.betaOpenai]) expect(everything).not.toContain(key);
    // At rest: auth.json (0600) has only sealed values, the key is in its own file.
    await server.auth.close();
    const file = readFileSync(join(data, AUTH_FILE), 'utf8');
    for (const key of [KEYS.alpha, KEYS.beta, KEYS.betaOpenai]) expect(file).not.toContain(key);
    expect(JSON.parse(file).teams.find((team: { id: string }) => team.id === beta.id).credentials).toEqual([
      expect.objectContaining({ name: 'ANTHROPIC_API_KEY', hint: KEYS.beta.slice(-4), value: expect.stringMatching(/^[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/) }),
      expect.objectContaining({ name: 'OPENAI_API_KEY' })]);
    if (process.platform !== 'win32') expect(statSync(join(data, CREDENTIALS_KEY_FILE)).mode & 0o777).toBe(0o600);
    // No file of the data directory holds a value in the clear.
    const files = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? files(join(folder, entry.name)) : [join(folder, entry.name)]);
    for (const path of files(data)) { const text = readFileSync(path).toString('latin1'); for (const key of [KEYS.alpha, KEYS.beta, KEYS.betaOpenai]) expect(text, path).not.toContain(key); }
  });

  it('lets only the team\'s admins manage its credentials, and system administrators the use of the installation\'s', async () => {
    const { idp, server, alpha, beta } = await teams();
    const ada = await signedIn(server, idp, { sub: 'ada', email: 'ada@example.com', name: 'Ada', groups: [] });
    const bob = await signedIn(server, idp, { sub: 'bob', email: 'bob@example.com', name: 'Bob', groups: [] });
    await ok(call(server, 'token', `/teams/${alpha.id}/members/${ada.session.user.id}`, 'PUT', { role: 'admin' }));
    await ok(call(server, 'token', `/teams/${alpha.id}/members/${bob.session.user.id}`, 'PUT', { role: 'member' }));
    // A team admin manages their own team's keys.
    const set = await ok(call(server, ada, `/teams/${alpha.id}/credentials/OPENAI_API_KEY`, 'PUT', { value: 'sk-openai-alpha-4444444444444444' }));
    expect(set.providers.find((item: { id: string }) => item.id === 'codex').variables[0]).toMatchObject({ set: true, hint: '…4444', updatedBy: ada.session.user.id });
    expect(JSON.stringify(set)).not.toContain('sk-openai-alpha');
    // But not another team's, and members do not see or change keys.
    expect((await call(server, ada, `/teams/${beta.id}/credentials`)).status).toBe(403);
    expect((await call(server, ada, `/teams/${beta.id}/credentials/ANTHROPIC_API_KEY`, 'PUT', { value: 'sk-stolen-0000000000000' })).status).toBe(403);
    expect((await call(server, ada, `/teams/${beta.id}/usage`)).status).toBe(403);
    expect((await call(server, bob, `/teams/${alpha.id}/credentials`)).status).toBe(403);
    expect((await call(server, bob, `/teams/${alpha.id}/credentials/ANTHROPIC_API_KEY`, 'DELETE')).status).toBe(403);
    // Only a system administrator decides whether a team may use the installation's keys.
    expect((await call(server, ada, `/teams/${alpha.id}/credentials`, 'PATCH', { installationCredentials: false })).status).toBe(403);
    // Variables are those the providers declare; values are one line.
    expect((await call(server, ada, `/teams/${alpha.id}/credentials/PATH`, 'PUT', { value: 'x'.repeat(20) })).status).toBe(400);
    expect((await call(server, ada, `/teams/${alpha.id}/credentials/ANTHROPIC_API_KEY`, 'PUT', { value: '' })).status).toBe(400);
    expect((await call(server, ada, `/teams/${alpha.id}/credentials/ANTHROPIC_API_KEY`, 'PUT', { value: 'sk-a\nsk-b-00000000000' })).status).toBe(400);
    expect((await call(server, ada, `/teams/${alpha.id}/credentials/GEMINI_API_KEY`, 'DELETE')).status).toBe(404);
    // Every change is audited with who made it and never the value.
    const audits = server.service.auditLog.query({ categories: ['credential'] }, 500).items.filter((record) => record.type.startsWith('team.credential.')).sort((a, b) => a.seq - b.seq);
    expect(audits.map((event) => event.type)).toEqual(['team.credential.set', 'team.credential.set', 'team.credential.set', 'team.credential.policy', 'team.credential.set']);
    expect(audits.at(-1)).toMatchObject({ message: 'Ada set OPENAI_API_KEY (Codex) of team Alpha.', data: { teamId: alpha.id, name: 'OPENAI_API_KEY', providers: ['codex'], replaced: false, by: ada.session.user.id } });
    expect(audits[3]).toMatchObject({ data: { teamId: beta.id, installationCredentials: false } });
    expect(JSON.stringify(audits)).not.toMatch(/sk-/);
    // Without sign-in there are no teams and no team credentials.
    const single = await boot(null);
    expect((await call(single.server, 'token', '/teams/default/credentials')).status).toBe(404);
  });

  it('redacts every team\'s values from the journal, task messages and run output', async () => {
    const { server, projects } = await teams();
    const task = server.service.createTask({ projectId: projects.alpha, title: 'Leaky', provider: 'claude' });
    const run = server.service.startTask(task.id);
    await vi.waitFor(() => expect(backend.launches.some((item) => item.spec.run.id === run.id)).toBe(true));
    const { callbacks } = backend.launches.find((item) => item.spec.run.id === run.id)!;
    callbacks.output('stderr', `debug: key=${KEYS.alpha} other=${KEYS.beta}\n`);
    callbacks.output('stdout', `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: `I found ${KEYS.betaOpenai}` }] } })}\n`);
    callbacks.close(0);
    server.service.audit('test.leak', `value ${KEYS.beta}`);
    expect(storedMessages(server.service.store).find((message) => message.runId === run.id)?.text).toBe('I found [redacted]');
    const state = JSON.stringify(await ok(call(server, 'token', '/state')));
    for (const key of [KEYS.alpha, KEYS.beta, KEYS.betaOpenai]) expect(state).not.toContain(key);
    expect(storedEvents(server.service.store).some((event) => event.message.includes('debug: key=[redacted] other=[redacted]'))).toBe(true);
  });

  it('reports usage per team by provider and credential source', async () => {
    const { server, alpha, beta, projects } = await teams();
    await launch(server, projects.alpha); await launch(server, projects.alpha, 'codex'); await launch(server, projects.beta); await launch(server, projects.shared);
    const usage = await ok(call(server, 'token', `/teams/${alpha.id}/usage?days=7`));
    expect(usage).toMatchObject({ teamId: alpha.id, teamName: 'Alpha', days: 7, total: { runs: 2 } });
    expect(usage.providers.map((row: { provider: string; source: string; runs: number }) => [row.provider, row.source, row.runs]).sort()).toEqual([['claude', 'team', 1], ['codex', 'installation', 1]]);
    const claude = usage.providers.find((row: { provider: string }) => row.provider === 'claude');
    expect(claude).toMatchObject({ inputTokens: 100, outputTokens: 20, totalTokens: 120, costUsd: 0.5 });
    // A run counts for the team whose credentials it used, also after its project moved.
    await ok(call(server, 'token', `/teams/${beta.id}/projects/${projects.alpha}`, 'PUT', {}));
    expect((await ok(call(server, 'token', `/teams/${alpha.id}/usage`))).total.runs).toBe(2);
    expect((await ok(call(server, 'token', `/teams/${beta.id}/usage`))).total.runs).toBe(1);
    expect((await ok(call(server, 'token', '/teams/default/usage'))).providers).toEqual([expect.objectContaining({ provider: 'claude', source: 'installation', runs: 1 })]);
    expect((await call(server, 'token', `/teams/${alpha.id}/usage?days=0`)).status).toBe(400);
  });

  it('fails a run instead of falling back when a team\'s values cannot be decrypted', async () => {
    const { server, data, projects } = await teams();
    await stop(server); executionBackends.unregister('test-credentials');
    // Another key (here from AIWS_CONTROL_CREDENTIALS_KEY) cannot open what the key file sealed.
    vi.stubEnv(CREDENTIALS_KEY_ENV, 'another-credentials-key-of-32-characters-or-more');
    const restarted = await start(data, oidcOptions(await provider()), MASTER);
    backend = new CapturingBackend(); executionBackends.register(backend);
    const task = restarted.service.createTask({ projectId: projects.beta, title: 'Locked', provider: 'claude' });
    const run = restarted.service.startTask(task.id);
    await vi.waitFor(() => expect(restarted.service.run(run.id).status).toBe('failed'));
    expect(backend.launches).toHaveLength(0);
    expect(storedEvents(restarted.service.store).some((event) => event.runId === run.id && event.message.includes('cannot be decrypted'))).toBe(true);
    // A key shorter than 32 characters is refused at startup.
    await stop(restarted);
    vi.stubEnv(CREDENTIALS_KEY_ENV, 'short');
    await expect(start(data, oidcOptions(await provider()), MASTER)).rejects.toThrow(`${CREDENTIALS_KEY_ENV} must be at least 32 characters long.`);
  });

  it('refuses a provider turn of a service with teams until their credentials are loaded', async () => {
    const root = temporary(), folder = join(root, 'repo'); mkdirSync(folder);
    const service = await ControlService.open({ dataDir: everyProvider(join(root, 'data')), teams: true, history: { codexHome: join(root, 'codex'), claudeHome: join(root, 'claude') }, liveSessions: { evidence: async () => ({ processes: [], owners: {} }) } });
    try {
      backend = new CapturingBackend(); executionBackends.register(backend); service.updateSettings({ executionMode: 'test-credentials' });
      const projectId = service.createProject({ name: 'early', repositoryPath: folder }).id;
      const run = service.startTask(service.createTask({ projectId, title: 'Too early', provider: 'claude' }).id);
      await vi.waitFor(() => expect(service.run(run.id).status).toBe('failed'));
      expect(backend.launches).toHaveLength(0);
      expect(service.snapshot().events.some((event) => event.runId === run.id && event.message.includes('provider credentials are not loaded yet'))).toBe(true);
    } finally { await service.close(); }
  });
});

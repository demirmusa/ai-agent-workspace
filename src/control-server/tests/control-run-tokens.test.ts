import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { inspect } from 'node:util';
import { startControlServer, type RunningControlServer } from '../server.js';
import { RUN_TOKEN_PATTERN, RUN_TOKEN_PREFIX, RUN_TOKEN_ROUTES, RunTokens, tokenAllows, type TokenGrant, type TokenRequest } from '../run-tokens.js';
import type { Question, Run } from '../types.js';

const MASTER = 'master-control-token-for-tests';
const servers: RunningControlServer[] = []; const roots: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close())); vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

const grant = (extra: Partial<TokenGrant> = {}): TokenGrant => ({ subject: 'run_a', runId: 'run_a', taskIds: new Set(['task_a']), routes: RUN_TOKEN_ROUTES, active: () => true, ...extra });
const request = (method: string, path: string, body: unknown = {}, questions: Record<string, string> = {}): TokenRequest =>
  ({ method, parts: path.split('/').filter(Boolean), body: () => Promise.resolve(body), questionRun: (id) => questions[id] });

describe('run tokens', () => {
  it('issues random prefixed tokens and keeps only their digest', () => {
    const tokens = new RunTokens(), first = tokens.issue(grant()), second = tokens.issue(grant({ subject: 'run_b', runId: 'run_b' }));
    expect(first).toMatch(new RegExp(`^${RUN_TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`)); expect(first).not.toBe(second);
    expect(first.match(RUN_TOKEN_PATTERN)).toEqual([first]);
    expect(tokens.verify(first)?.runId).toBe('run_a'); expect(tokens.verify(second)?.runId).toBe('run_b');
    // The registry holds digests, never the tokens themselves.
    const held = inspect(tokens, { depth: 6, maxArrayLength: null, maxStringLength: null });
    expect(held).not.toContain(first); expect(held).not.toContain(first.slice(RUN_TOKEN_PREFIX.length));
  });
  it('refuses unknown, tampered, replaced, revoked, ended and expired tokens', () => {
    let now = 1_000; let active = true;
    const tokens = new RunTokens({ maxAgeMs: 60_000, now: () => now });
    const token = tokens.issue(grant({ active: () => active }));
    expect(tokens.verify(undefined)).toBeUndefined(); expect(tokens.verify(MASTER)).toBeUndefined();
    expect(tokens.verify(`${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`)).toBeUndefined();
    // A new process of the run replaces the token; revoking the old one then leaves the new one alone.
    const next = tokens.issue(grant({ active: () => active }));
    expect(tokens.verify(token)).toBeUndefined(); expect(tokens.verify(next)).toBeDefined();
    tokens.revoke('run_a', token); expect(tokens.verify(next)).toBeDefined();
    tokens.revoke('run_a', next); expect(tokens.verify(next)).toBeUndefined(); expect(tokens.size).toBe(0);
    const ending = tokens.issue(grant({ active: () => active }));
    active = false; expect(tokens.verify(ending)).toBeUndefined(); expect(tokens.size).toBe(0);
    active = true; const expiring = tokens.issue(grant({ active: () => active }));
    now += 59_999; expect(tokens.verify(expiring)).toBeDefined();
    now += 1; expect(tokens.verify(expiring)).toBeUndefined(); expect(tokens.size).toBe(0);
  });
  it('gives native runs the control token and every other backend a token of its own run', () => {
    const tokens = new RunTokens(), run = { id: 'run_a', taskId: 'task_a', executionMode: 'native' } as Run;
    expect(tokens.forRun(run, MASTER, () => true)).toBe(MASTER); expect(tokens.forRun(run, undefined, () => true)).toBeUndefined();
    const token = tokens.forRun({ ...run, executionMode: 'docker' }, MASTER, () => true)!;
    expect(token).toMatch(/^aiws_run_/); expect(tokens.verify(token)).toMatchObject({ subject: 'run_a', runId: 'run_a', taskIds: new Set(['task_a']) });
    expect(tokens.forOrganizer('native', 'organize_1', ['task_a'], MASTER, () => true)).toBe(MASTER);
    const organizer = tokens.verify(tokens.forOrganizer('docker', 'organize_1', ['task_a'], MASTER, () => true));
    expect(organizer?.subject).toBe('organize_1'); expect(organizer?.runId).toBeUndefined();
  });
  it('lets a worker that is still finishing after its run ended upload only its result', async () => {
    let active = true, finishing = true;
    const tokens = new RunTokens(), token = tokens.issue(grant({ active: () => active, finishing: () => finishing })), live = tokens.verify(token)!;
    for (const [method, path] of [['GET', '/api/runs/run_a/workspace/input'], ['GET', '/api/runs/run_a/workspace/source'], ['POST', '/api/runs/run_a/workspace/result']] as const) expect(await tokenAllows(live, request(method, path)), path).toBe(true);
    for (const [method, path] of [['GET', '/api/runs/run_b/workspace/source'], ['POST', '/api/runs/run_b/workspace/result']] as const) expect(await tokenAllows(live, request(method, path)), path).toBe(false);
    active = false;
    expect(tokens.verify(token)).toBe(live); expect(tokens.holds(live)).toBe(true);
    expect(await tokenAllows(live, request('POST', '/api/runs/run_a/workspace/result'))).toBe(true);
    for (const [method, path] of [['GET', '/api/runs/run_a'], ['GET', '/api/runs/run_a/workspace/source'], ['POST', '/api/runs/run_a/complete'], ['POST', '/api/runs/run_a/questions']] as const) expect(await tokenAllows(live, request(method, path)), path).toBe(false);
    // The process exited: nothing is left, and a replaced token no longer holds either.
    finishing = false;
    expect(tokens.holds(live)).toBe(false); expect(tokens.verify(token)).toBeUndefined();
    active = true; const first = tokens.issue(grant({ active: () => active })), firstGrant = tokens.verify(first)!;
    tokens.issue(grant({ active: () => active }));
    expect(tokens.holds(firstGrant)).toBe(false);
  });
  it('allows only the run\'s own endpoints', async () => {
    const own = grant(), questions = { question_own: 'run_a', question_other: 'run_b' };
    for (const [method, path] of [['GET', '/api/runs/run_a'], ['GET', '/api/runs/run_a/prompt'], ['POST', '/api/runs/run_a/questions'], ['POST', '/api/runs/run_a/reply'], ['POST', '/api/runs/run_a/session'], ['POST', '/api/runs/run_a/complete'], ['GET', '/api/questions/question_own'], ['POST', '/api/attachments']] as const) {
      expect(await tokenAllows(own, request(method, path, {}, questions)), `${method} ${path}`).toBe(true);
    }
    for (const [method, path] of [['GET', '/api/state'], ['GET', '/api/settings'], ['PATCH', '/api/settings'], ['GET', '/api/events'], ['GET', '/api/runs'], ['GET', '/api/runs/run_b'], ['POST', '/api/runs/run_b/complete'],
      ['POST', '/api/runs/run_a/stop'], ['POST', '/api/runs/run_a/input'], ['GET', '/api/runs/run_a/terminal'], ['GET', '/api/runs/run_a/events'], ['DELETE', '/api/runs/run_a'], ['GET', '/api/runs/run_a/prompt/extra'],
      ['GET', '/api/questions/question_other'], ['GET', '/api/questions/question_missing'], ['POST', '/api/questions/question_own/answer'], ['GET', '/api/attachments/x.png'], ['GET', '/api/tasks'], ['GET', '/api/tasks/task_a'],
      ['POST', '/api/tasks'], ['GET', '/api/plugins'], ['GET', '/api/projects'], ['GET', '/runs/run_a']] as const) {
      expect(await tokenAllows(own, request(method, path, {}, questions)), `${method} ${path}`).toBe(false);
    }
    expect(await tokenAllows(own, request('PATCH', '/api/tasks/task_a', { requestedActions: ['deploy'] }))).toBe(true);
    expect(await tokenAllows(own, request('PATCH', '/api/tasks/task_a', { requestedActions: ['deploy'], command: { executable: 'x' } }))).toBe(false);
    expect(await tokenAllows(own, request('PATCH', '/api/tasks/task_b', { requestedActions: ['deploy'] }))).toBe(false);
    expect(await tokenAllows(own, request('PATCH', '/api/tasks/task_a', ['requestedActions']))).toBe(false);
    // A grant without a run (the organizer) never matches run or question placeholders.
    const organizer = grant({ runId: undefined, routes: [...RUN_TOKEN_ROUTES] });
    expect(await tokenAllows(organizer, request('GET', '/api/runs/undefined'))).toBe(false);
  });
});

/** A `docker` on PATH that runs the given Node script for `docker run` and succeeds for every other Docker command. */
function fakeDocker(root: string, script: string): void {
  const bin = join(root, 'bin'); mkdirSync(bin, { recursive: true }); const fixture = join(bin, 'docker.cjs');
  writeFileSync(fixture, `if(process.argv[2]!=='run')process.exit(0);let input='';process.stdin.on('data',x=>input+=x);process.stdin.on('end',async()=>{try{${script}}catch(error){console.error(String(error));process.exit(5)}});`);
  const launcher = join(bin, process.platform === 'win32' ? 'docker.ps1' : 'docker');
  writeFileSync(launcher, process.platform === 'win32' ? `& '${process.execPath.replace(/'/g, "''")}' '${fixture.replace(/'/g, "''")}' @args\nexit $LASTEXITCODE\n` : `#!/usr/bin/env node\nprocess.argv.splice(1,1,${JSON.stringify(fixture)});require(${JSON.stringify(fixture)});\n`);
  if (process.platform !== 'win32') chmodSync(launcher, 0o755);
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'; vi.stubEnv(pathKey, `${bin}${delimiter}${process.env[pathKey]}`);
}
/** Worker-side helper: calls the control API with the token the worker received and records only status codes. */
const WORKER_API = `const fs=require('node:fs');const base=process.env.AIWS_CONTROL_URL,token=process.env.AIWS_CONTROL_TOKEN||'';const results={};
const call=async(name,path,method='GET',body,auth='Bearer '+token)=>{const response=await fetch(base+path,{method,headers:{...(auth?{authorization:auth}:{}),...(body===undefined?{}:{'content-type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});results[name]=response.status;const text=await response.text();try{return JSON.parse(text)}catch{return text}};`;
async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'aiws-run-tokens-')); roots.push(root); const workspace = join(root, 'workspace'); mkdirSync(workspace);
  const server = await startControlServer({ port: 0, dataDir: join(root, 'data'), token: MASTER }); servers.push(server);
  server.service.updateSettings({ autoSyncSeconds: 0, executionMode: 'docker' });
  const project = server.service.createProject({ name: 'Tokens', repositoryPath: workspace });
  return { root, server, service: server.service, project, proof: join(root, 'proof.json') };
}
const leaked = (text: string): boolean => new RegExp(RUN_TOKEN_PATTERN.source).test(text) || text.includes(MASTER);

describe('run tokens on the control server', () => {
  it('gives a Docker worker a token that reaches only its own run and stops working when the run ends', async () => {
    const { root, server, service, project, proof } = await setup();
    // Another project's run with a question: the worker must not see either.
    const elsewhere = join(root, 'elsewhere'); mkdirSync(elsewhere);
    const other = service.createTask({ projectId: service.createProject({ name: 'Elsewhere', repositoryPath: elsewhere }).id, title: 'Other work' });
    const otherRun = { id: 'run_other', taskId: other.id, provider: 'command', status: 'waiting', startedAt: new Date().toISOString(), finishedAt: null, exitCode: null, executionMode: 'native', pendingCommands: [], continuation: 0, terminalMode: 'stream' } as Run;
    service.store.state.runs.push(otherRun);
    service.store.state.questions.push({ id: 'question_other', runId: otherRun.id, taskId: other.id, text: 'Secret question', kind: 'question', source: 'agent', answer: null, status: 'pending', createdAt: new Date().toISOString(), answeredAt: null } as Question);
    vi.stubEnv('AIWS_TEST_PROOF', proof);
    fakeDocker(root, `${WORKER_API}
      const run=process.env.AIWS_RUN_ID,task=process.env.AIWS_TASK_ID,png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
      const shape={runToken:/^aiws_run_[A-Za-z0-9_-]{43}$/.test(token),argsHaveToken:process.argv.some(a=>a.includes(token)),envNamesToken:process.argv.includes('AIWS_CONTROL_TOKEN')};
      await call('state','/api/state');await call('settings','/api/settings');await call('settingsPatch','/api/settings','PATCH',{systemEnabled:false});
      await call('events','/api/events');await call('eventsQuery','/api/events?token='+token,'GET',undefined,'');
      await call('tasks','/api/tasks');await call('ownTask','/api/tasks/'+task);await call('projects','/api/projects');await call('plugins','/api/plugins');
      await call('otherRun','/api/runs/run_other');await call('otherComplete','/api/runs/run_other/complete','POST',{});await call('otherQuestion','/api/questions/question_other');
      await call('ownInput','/api/runs/'+run+'/input','POST',{data:'x'});await call('ownStop','/api/runs/'+run+'/stop','POST',{});
      await call('tampered','/api/runs/'+run,'GET',undefined,'Bearer '+token.slice(0,-1)+(token.endsWith('A')?'B':'A'));
      await call('ownRun','/api/runs/'+run);await call('ownPrompt','/api/runs/'+run+'/prompt');
      await call('attachment','/api/attachments','POST',{data:png,name:'shot.png'});
      const question=await call('ask','/api/runs/'+run+'/questions','POST',{text:'Which version?'});
      await call('ownQuestion','/api/questions/'+question.id);await call('answerOwn','/api/questions/'+question.id+'/answer','POST',{answer:'2'});
      await call('session','/api/runs/'+run+'/session','POST',{sessionId:'abc'});await call('reply','/api/runs/'+run+'/reply','POST',{text:'Done.'});
      await call('deploy','/api/tasks/'+task,'PATCH',{requestedActions:['deploy']});await call('rename','/api/tasks/'+task,'PATCH',{title:'Renamed'});
      await call('complete','/api/runs/'+run+'/complete','POST',{summary:'Finished.'});
      await call('afterEnd','/api/runs/'+run);
      fs.writeFileSync(process.env.AIWS_TEST_PROOF,JSON.stringify({shape,results}));`);
    const task = service.createTask({ projectId: project.id, title: 'Docker work', provider: 'command', command: { executable: 'worker', args: [] }, terminalMode: 'stream' });
    const run = service.startTask(task.id);
    expect(run.executionMode).toBe('docker');
    await vi.waitFor(() => expect(existsSync(proof)).toBe(true), { timeout: 20_000, interval: 50 });
    const { shape, results } = JSON.parse(readFileSync(proof, 'utf8')) as { shape: Record<string, boolean>; results: Record<string, number> };
    expect(shape).toEqual({ runToken: true, argsHaveToken: false, envNamesToken: true });
    expect(results).toEqual({
      state: 403, settings: 403, settingsPatch: 403, events: 403, eventsQuery: 401, tasks: 403, ownTask: 403, projects: 403, plugins: 403,
      otherRun: 403, otherComplete: 403, otherQuestion: 403, ownInput: 403, ownStop: 403, tampered: 401,
      ownRun: 200, ownPrompt: 200, attachment: 201, ask: 201, ownQuestion: 200, answerOwn: 403,
      // A command run has no provider session: the request passed the token check and the service refused it.
      session: 409, reply: 200, deploy: 200, rename: 403, complete: 200, afterEnd: 401,
    });
    await vi.waitFor(() => expect(service.run(run.id).status).toBe('completed'), { timeout: 10_000, interval: 50 });
    expect(service.run(otherRun.id).status).toBe('waiting'); expect(service.store.state.settings.systemEnabled).toBe(true);
    expect(service.task(task.id)).toMatchObject({ title: 'Docker work', requestedActions: ['deploy'] });
    // After the completion the token only lets the process upload a result; it goes when the process exits.
    await vi.waitFor(() => expect(service.runTokens.size).toBe(0), { timeout: 10_000, interval: 50 });
    // Neither token reaches the journal, the state or the data directory.
    expect(leaked(JSON.stringify(service.snapshot()))).toBe(false);
    await service.store.flush();
    const files = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? files(join(directory, entry.name)) : [join(directory, entry.name)]);
    for (const file of files(service.store.directory)) expect(leaked(readFileSync(file).toString('latin1')), file).toBe(false);
  }, 40_000);

  it('keeps the control token for native runs', async () => {
    const { root, service, project, proof } = await setup();
    service.updateSettings({ executionMode: 'native' });
    const script = join(root, 'native.cjs');
    writeFileSync(script, `${WORKER_API}(async()=>{await call('state','/api/state');await call('complete','/api/runs/'+process.env.AIWS_RUN_ID+'/complete','POST',{});fs.writeFileSync(${JSON.stringify(proof)},JSON.stringify({master:token===${JSON.stringify(MASTER)},results}))})();`);
    const task = service.createTask({ projectId: project.id, title: 'Native work', provider: 'command', command: { executable: process.execPath, args: [script] }, terminalMode: 'stream' });
    const run = service.startTask(task.id);
    await vi.waitFor(() => expect(existsSync(proof)).toBe(true), { timeout: 20_000, interval: 50 });
    expect(JSON.parse(readFileSync(proof, 'utf8'))).toEqual({ master: true, results: { state: 200, complete: 200 } });
    await vi.waitFor(() => expect(service.run(run.id).status).toBe('completed'), { timeout: 10_000, interval: 50 });
    expect(service.runTokens.size).toBe(0);
  }, 30_000);

  it('revokes the token of a Docker process when it exits without completing the run', async () => {
    const { root, service, project, proof } = await setup();
    vi.stubEnv('AIWS_TEST_PROOF', proof);
    fakeDocker(root, `${WORKER_API}await call('ask','/api/runs/'+process.env.AIWS_RUN_ID+'/questions','POST',{text:'Wait for me'});fs.writeFileSync(process.env.AIWS_TEST_PROOF,JSON.stringify(results));`);
    const task = service.createTask({ projectId: project.id, title: 'Asks and exits', provider: 'command', command: { executable: 'worker', args: [] }, terminalMode: 'stream' });
    const run = service.startTask(task.id);
    await vi.waitFor(() => expect(existsSync(proof)).toBe(true), { timeout: 20_000, interval: 50 });
    expect(JSON.parse(readFileSync(proof, 'utf8'))).toEqual({ ask: 201 });
    // The run waits for the answer with no process, and no token is left behind for it.
    await vi.waitFor(() => expect(service.runTokens.size).toBe(0), { timeout: 10_000, interval: 50 });
    expect(service.run(run.id).status).toBe('waiting');
    await service.stop(run.id);
  }, 30_000);

  it('gives the Docker task organizer a token for its backlog tasks only', async () => {
    const { root, service, project, proof } = await setup();
    service.catalog.createAgent({ name: 'Unavailable worker', provider: 'codex', enabled: false });
    const ready = service.createTask({ projectId: project.id, title: 'Queued API', status: 'ready' });
    const backlog = service.createTask({ projectId: project.id, title: 'UI on top of the API' });
    vi.stubEnv('AIWS_TEST_PROOF', proof);
    fakeDocker(root, `${WORKER_API}
      await call('state','/api/state');await call('readyTask','/api/tasks/${ready.id}','PATCH',{priority:1});
      await call('rename','/api/tasks/${backlog.id}','PATCH',{title:'Renamed'});await call('done','/api/tasks/${backlog.id}','PATCH',{status:'done'});
      await call('organize','/api/tasks/${backlog.id}','PATCH',{dependsOn:['${ready.id}'],priority:3,status:'ready'});
      fs.writeFileSync(process.env.AIWS_TEST_PROOF,JSON.stringify({runToken:/^aiws_run_/.test(token),results}));
      console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'Organized.'}}));`);
    const organization = service.organize(project.id);
    await vi.waitFor(() => expect(service.snapshot().organizations?.[project.id]?.status).toBe('completed'), { timeout: 20_000, interval: 50 });
    expect(JSON.parse(readFileSync(proof, 'utf8'))).toEqual({ runToken: true, results: { state: 403, readyTask: 403, rename: 403, done: 403, organize: 200 } });
    expect(organization.status).toBe('running');
    expect(service.task(backlog.id)).toMatchObject({ title: 'UI on top of the API', status: 'ready', dependsOn: [ready.id], priority: 3 });
    expect(service.task(ready.id).priority).not.toBe(1);
    expect(service.runTokens.size).toBe(0);
  }, 30_000);
});

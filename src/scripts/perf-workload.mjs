/**
 * One synthetic control-service workload, in a new process so the fixture builder does not
 * contribute to RSS. Run from a built src directory. The optional second argument selects a
 * second built src directory for creating identical starting schemas across revisions.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const count = Number(process.argv[2]);
const option = (name, fallback) => Number(process.env['AIWS_PERF_' + name] || fallback);
const workers = option('WORKERS', 0), seconds = option('SECONDS', 0);
if (!Number.isSafeInteger(workers) || workers < 0 || workers > 100 || !Number.isSafeInteger(seconds) || seconds < 0 || seconds > 72 * 3600 || Boolean(seconds) !== Boolean(workers)) {
  throw new Error('Set AIWS_PERF_WORKERS (1..100) with AIWS_PERF_SECONDS (1..259200).');
}
if (!global.gc || !Number.isSafeInteger(count) || count < 1) {
  throw new Error('From src run node --expose-gc scripts/perf-workload.mjs <positive count> [seed src directory]');
}
const load = (root, name) => import(pathToFileURL(resolve(root, 'dist', 'control-server', name + '.js')));

async function seed(root, dataDir, repositoryPath) {
  const { ControlStore } = await load(root, 'store');
  const { openRepositories } = await load(root, 'db/repositories');
  const at = '2025-01-01T00:00:00.000Z', store = new ControlStore(dataDir);
  try {
    store.state.settings.systemEnabled = false;
    store.state.projects.push({ id: 'p', name: 'p', description: '', repositoryPath, connection: null,
      labels: [{ name: 'Label', color: '888888', description: '' }], createdAt: at, updatedAt: at });
    store.save();
  } finally { store.close(); }
  const db = new DatabaseSync(join(dataDir, 'control.db'));
  try {
    const tables = openRepositories(db);
    db.exec('BEGIN');
    for (let position = 0; position < count; position++) {
      const taskId = 't' + position, id = 'r' + position, startedAt = new Date(Date.parse(at) + position * 1000).toISOString();
      tables.tasks.put({ id: taskId, projectId: 'p', title: taskId, description: 'sample '.repeat(50),
        status: position === 0 ? 'review' : position % 2 ? 'done' : 'backlog', priority: 0, provider: 'codex',
        dependsOn: [], tags: ['Label', 'tag' + (position % 7)], autoStart: false, currentRunId: null, createdAt: startedAt, updatedAt: startedAt }, { position });
      tables.runs.put({ id, taskId: 't0', provider: 'codex', status: 'completed', startedAt, finishedAt: startedAt, exitCode: 0,
        executionMode: 'native', pendingCommands: [], continuation: 0, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0,
          cacheWriteTokens: 0, totalTokens: 2, costUsd: 0.01, recordedAt: startedAt } }, { position });
      tables.questions.put({ id: 'q' + position, taskId: 't0', runId: id, text: '?', answer: 'ok', status: 'answered', createdAt: startedAt, answeredAt: startedAt }, { position });
      tables.events.append({ id: 'e' + position, taskId, runId: null, type: 'sample', message: 'record'.repeat(25), createdAt: startedAt });
      tables.messages.append({ id: 'm' + position, taskId, runId: null, agentId: null, authorType: 'user', authorName: 'u', text: 'ok', createdAt: startedAt });
    }
    db.exec('COMMIT');
  } finally { db.close(); }
}

function elapsed(fn) {
  const start = performance.now();
  fn();
  return +(performance.now() - start).toFixed(3);
}
function median(fn, n = 11) {
  return Array.from({ length: n }, () => elapsed(fn)).sort((a, b) => a - b)[Math.floor(n / 2)];
}
function idle(service) {
  service.tick();
  const proto = Object.getPrototypeOf(service.store.db.prepare('SELECT 1'));
  const original = new Map();
  let reads = 0;
  try {
    for (const name of ['get', 'all', 'iterate']) {
      const method = proto[name];
      original.set(name, method);
      proto[name] = function (...args) { reads++; return method.apply(this, args); };
    }
    const samples = 11, tick = median(() => service.tick(), samples);
    return { tick, tickSql: reads / samples };
  } finally {
    for (const [name, method] of original) proto[name] = method;
  }
}
const mib = bytes => +(bytes / 1048576).toFixed(2);

// Simulate concurrent worker callbacks in the controller process. No Git, network, provider or container.
async function soak(service) {
  const { store } = service;
  // Normal retention can remove earlier rounds. Check each committed range while it is current.
  const probe = store.db.prepare("SELECT MAX(seq) AS last, COUNT(*) FILTER (WHERE id GLOB 'sim-*') AS n FROM events WHERE seq > ?");
  let cursor = store.db.prepare('SELECT COALESCE(MAX(seq),0) AS last FROM events').get().last;
  const start = performance.now(), cpu = process.cpuUsage();
  let rounds = 0, peakRss = 0, peakHeap = 0, worstRound = 0;
  do {
    const then = performance.now();
    await Promise.all(Array.from({ length: workers }, async (_, worker) => {
      await delay(worker);
      const taskId = 't' + (worker % count);
      store.journal.appendEvent({ id: `sim-${rounds}-${worker}`, taskId, runId: null,
        type: 'simulation', message: 'worker output', createdAt: new Date().toISOString() });
    }));
    await store.flush();
    const committed = probe.get(cursor);
    if (committed.n !== workers) throw new Error(`Worker output lost at round ${rounds}`);
    cursor = committed.last;
    service.publicState(false);
    rounds++;
    const cost = performance.now() - then;
    worstRound = Math.max(worstRound, cost);
    const { rss, heapUsed } = process.memoryUsage();
    peakRss = Math.max(peakRss, rss);
    peakHeap = Math.max(peakHeap, heapUsed);
    if (rounds % 300 === 0) console.error(JSON.stringify({ rounds, rssMiB: mib(rss), heapMiB: mib(heapUsed) }));
    await delay(Math.max(0, 1000 - cost));
  } while (performance.now() - start < seconds * 1000);
  const used = process.cpuUsage(cpu);
  global.gc();
  return { workers, rounds, events: rounds * workers, elapsedMs: Math.round(performance.now() - start),
    cpuMs: Math.round((used.user + used.system) / 1000), peakRss: mib(peakRss), peakHeap: mib(peakHeap),
    endHeap: mib(process.memoryUsage().heapUsed), worstRoundMs: Math.round(worstRound) };
}

function check(result) {
  // Hard invariants and broad ceilings for the two PR fixtures. Timings remain visible for trend analysis.
  const caps = { tickSql: 0, afterSearch: 1, bytes: 32768, cpuMs: 5000, databaseMiB: 4 + count * 0.0025,
    rss: 256, heap: 64, search: 100, edit: 100 };
  const observed = { ...result, ...result.memory };
  for (const [name, limit] of Object.entries(caps)) {
    if (!Number.isFinite(observed[name]) || observed[name] > limit) throw new Error(`${name} exceeded ${limit}`);
  }
  if (result.loaded.some(n => n !== 1)) throw new Error('History retained at startup');
}

async function measure(dataDir) {
  const { ControlService } = await load('.', 'service');
  const cpu = process.cpuUsage();
  const result = { n: count };
  let service;
  result.start = elapsed(() => { service = new ControlService({ dataDir, controlUrl: 'http://127.0.0.1:0' }); });
  try {
    const store = service.store;
    result.loaded = [store.state.tasks.length, store.state.runs.length];
    const state = () => {
      const view = service.publicState(false);
      if (view.tasks[0]?.runUsage?.runs !== count || view.tasks[0]?.journal?.messages !== 1) throw new Error('Invalid live totals');
      result.bytes = Buffer.byteLength(JSON.stringify(view));
    };
    result.first = elapsed(state);
    result.state = median(state);
    result.page = median(() => service.taskPage({ projectIds: ['p'], statuses: ['done'], order: 'updated', limit: 50 }));
    Object.assign(result, idle(service));
    global.gc();
    global.gc();
    const memory = process.memoryUsage();
    result.memory = { rss: mib(memory.rss), heap: mib(memory.heapUsed) };
    result.databaseMiB = mib(store.db.prepare('SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()').get().bytes);
    result.stats = median(() => store.statsQuery.read(), count > 100000 ? 3 : 5);
    const start = performance.now();
    const found = await service.searchTasks({ projectId: 'p', q: 't1', limit: 10 });
    result.search = +(performance.now() - start).toFixed(3);
    result.items = found.items.length;
    result.afterSearch = store.state.tasks.length;
    let serial = 0;
    result.edit = median(() => {
      const task = store.state.tasks.find(t => t.id === 't0');
      const tag = 'edited' + ++serial;
      task.tags = ['Label', tag];
      store.scheduleSave({ tasks: [task] });
      store.pages();
      if (store.projectStats().p.labels[tag] !== 1) throw new Error('Stale project counters');
    }, count > 100000 ? 3 : 5);
    const used = process.cpuUsage(cpu);
    result.cpuMs = Math.round((used.user + used.system) / 1000);
    if (workers) result.soak = await soak(service);
    console.log(JSON.stringify(result));
    if (process.env.AIWS_PERF_CHECK === '1') check(result);
  } finally { await service.close(); }
}

if (process.argv[3] === '--measure') {
  const home = process.env.HOME, data = process.env.AIWS_CONTROL_DATA_DIR;
  if (!home?.startsWith(join(tmpdir(), 'aiws-workload-')) || data !== join(home, 'data') || home !== process.env.USERPROFILE) {
    throw new Error('Measurement requires a generated fixture.');
  }
  await measure(data);
} else {
  const root = mkdtempSync(join(tmpdir(), 'aiws-workload-'));
  try {
    const data = join(root, 'data'), repo = join(root, 'repo');
    mkdirSync(repo);
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR']) delete process.env[key];
    process.env.GIT_CEILING_DIRECTORIES = root;
    Object.assign(process.env, { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
      AIWS_HOME: join(root, '.aiws'), AIWS_CONTROL_DATA_DIR: data, CODEX_HOME: join(root, '.codex'), CLAUDE_CONFIG_DIR: join(root, '.claude') });
    await seed(process.argv[3] || '.', data, repo);
    const child = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), String(count), '--measure'], { stdio: 'inherit' });
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 10 }); }
}

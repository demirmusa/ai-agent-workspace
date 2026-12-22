// Opt-in read-only planning turn with the configured provider.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startControlServer } from '../../dist/control-server/server.js';
const directory = await mkdtemp(join(tmpdir(), 'aiws-planning-proof-'));
const workspace = join(directory, 'workspace'); await mkdir(workspace);
const provider = process.env.AIWS_SMOKE_PROVIDER ?? 'codex'; const started = Date.now();
let server;
try {
  const token = randomUUID(); server = await startControlServer({ host: '127.0.0.1', port: 0, dataDir: join(directory, 'data'), token });
  const service = server.service; service.updateSettings({ executionMode: 'native', autoSyncSeconds: 0, defaultProvider: provider });
  const project = service.createProject({ name: 'Isolated planning proof', repositoryPath: workspace });
  const response = await fetch(`${server.url}/api/projects/${project.id}/plan`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ message: 'Create one backlog task for improving the accessibility of the search button. Do not start it.' }) });
  const result = await response.json(); assert.equal(response.ok, true, result.error);
  assert.equal(result.tasks.length, 1); const taskId = result.tasks[0].id;
  assert.equal(service.snapshot().plannerMessages.filter((message) => message.projectId === project.id && message.role === 'assistant')[0].taskIds[0], taskId);
  assert.equal(service.task(taskId).status, 'backlog'); assert.equal(service.snapshot().runs.length, 0);
  console.log(JSON.stringify({ provider, genuinePlanningProvider: true, realTaskCreated: true, elapsedSeconds: Math.round((Date.now() - started) / 1000) }, null, 2));
} finally { if (server) await server.close(); await rm(directory, { recursive: true, force: true }); }

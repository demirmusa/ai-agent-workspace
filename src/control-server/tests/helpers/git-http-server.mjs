// A Git smart-HTTP server on 127.0.0.1 (git http-backend behind a CGI bridge) that serves the bare repositories in
// argv[2] only to requests whose Basic authorization names one of the accounts in argv[3] (JSON), like a code host.
// It runs in its own process, so a test may run synchronous Git against it. It prints its port, then one JSON line per
// request: { method, path, user, authorized }. Started by git-http-server.ts.
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { join } from 'node:path';

const root = process.argv[2], accounts = JSON.parse(process.argv[3]);
const backend = join(execFileSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true }).trim(), 'git-http-backend');
const server = createServer((request, response) => {
  const header = request.headers.authorization ?? '';
  const decoded = header.startsWith('Basic ') ? Buffer.from(header.slice(6), 'base64').toString() : null;
  const user = decoded === null ? null : decoded.slice(0, decoded.indexOf(':'));
  const authorized = accounts.some((account) => decoded === `${account.username}:${account.password}`);
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  process.stdout.write(`${JSON.stringify({ method: request.method, path: url.pathname, user, authorized })}\n`);
  if (!authorized) { response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="aiws-test"' }); response.end(); return; }
  const optional = (name, value) => value ? { [name]: String(value) } : {};
  const child = spawn(backend, [], { windowsHide: true, env: {
    ...process.env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1),
    REQUEST_METHOD: request.method ?? 'GET', CONTENT_TYPE: request.headers['content-type'] ?? '', REMOTE_USER: user ?? '', REMOTE_ADDR: '127.0.0.1',
    ...optional('CONTENT_LENGTH', request.headers['content-length']), ...optional('HTTP_CONTENT_ENCODING', request.headers['content-encoding']), ...optional('GIT_PROTOCOL', request.headers['git-protocol']),
  } });
  request.pipe(child.stdin);
  let head = Buffer.alloc(0);
  child.stdout.on('data', (chunk) => {
    if (!head) { response.write(chunk); return; }
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf('\r\n\r\n');
    if (end < 0) return;
    let status = 200; const headers = {};
    for (const line of head.subarray(0, end).toString().split('\r\n')) {
      const colon = line.indexOf(':'), name = line.slice(0, colon).trim(), value = line.slice(colon + 1).trim();
      if (name.toLowerCase() === 'status') status = Number.parseInt(value, 10); else if (name) headers[name] = value;
    }
    response.writeHead(status, headers); response.write(head.subarray(end + 4)); head = null;
  });
  child.stdout.on('end', () => response.end());
  child.on('error', () => { if (!response.headersSent) response.writeHead(500); response.end(); });
});
server.listen(0, '127.0.0.1', () => process.stdout.write(`${server.address().port}\n`));
process.stdin.on('end', () => process.exit(0)).resume();

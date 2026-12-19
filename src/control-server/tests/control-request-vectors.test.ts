import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { requestClient, requestGuard, requestPath, trustedProxies } from '../http/request.js';
import { isServicePath } from '../http/static-assets.js';

// The control service and the separate UI server (rust/crates/aiws-ui, `cargo test`) read requests the same way: the
// shared vectors in shared/contract/vectors hold the cases both run.
const vectors = <T>(name: string): T => JSON.parse(readFileSync(new URL(`../../shared/contract/vectors/${name}`, import.meta.url), 'utf8')) as T;

describe('requests, as the shared vectors say', () => {
  it('reads the request path', () => {
    for (const { target, path } of vectors<{ cases: Array<{ target: string; path: string | null }> }>('request-path.json').cases) {
      let read: string | null;
      try { read = requestPath(new URL(target, 'http://localhost')); } catch { read = null; }
      expect(read, target).toBe(path);
    }
  });

  it('guards the Host on loopback', () => {
    type Case = { listen: string; allowedHosts?: string; host: string | null; authority?: string; allowed: boolean };
    for (const item of vectors<{ cases: Case[] }>('host-guard.json').cases) {
      const url = new URL(item.authority ? `http://${item.authority}/` : '/', `http://${item.host ?? 'localhost'}`);
      const allowed = (() => { try { requestGuard(item.listen, item.allowedHosts ?? '').host({ headers: {} } as IncomingMessage, url); return true; } catch { return false; } })();
      expect(allowed, JSON.stringify(item)).toBe(item.allowed);
    }
  });

  it('names the client behind trusted proxies', () => {
    type Case = { trustedProxies?: string; peer: string; headers: Record<string, string | string[]>; address: string };
    const file = vectors<{ cases: Case[]; invalidTrustedProxies: string[] }>('request-client.json');
    for (const item of file.cases) {
      // Node.js joins repeated X-Forwarded-For headers with commas.
      const headers = Object.fromEntries(Object.entries(item.headers).map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : value]));
      const request = { socket: { remoteAddress: item.peer }, headers } as unknown as IncomingMessage;
      expect(requestClient(request, { addresses: trustedProxies(item.trustedProxies) }).address, JSON.stringify(item)).toBe(item.address);
    }
    for (const entry of file.invalidTrustedProxies) expect(() => trustedProxies(entry), entry).toThrow(`AIWS_CONTROL_TRUSTED_PROXIES has an entry that is not an IP address or a CIDR range: ${entry}`);
  });

  it('forwards exactly the service paths', () => {
    const file = vectors<{ service: string[]; ui: string[] }>('service-paths.json');
    for (const path of file.service) expect(isServicePath(path), path).toBe(true);
    for (const path of file.ui) expect(isServicePath(path), path).toBe(false);
  });
});

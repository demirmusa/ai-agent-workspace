import { session as electronSession, type Certificate, type Session } from 'electron';
import type { ConnectionProbe, ConnectionTarget } from './connections.js';

/**
 * Applies the active connection (connections.ts) to the windows' browser session. A remote service's token goes, as a
 * bearer, only to that service's origin, so the page never holds it. A certificate the user trusted for a connection
 * (its fingerprint) is accepted for that host only (any port, see pinnedCertificate); every other certificate is checked
 * by Chromium as usual.
 */
const authorized = new WeakSet<Session>(), pinned = new WeakSet<Session>();

export function applyConnection(session: Session, target: ConnectionTarget): void {
  if (target.kind === 'remote' && target.token) {
    const origin = target.url.origin, authorization = `Bearer ${target.token}`;
    authorized.add(session);
    session.webRequest.onBeforeSendHeaders({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
      let destination: string | undefined;
      try { destination = new URL(details.url).origin; } catch { destination = undefined; }
      callback({ requestHeaders: destination === origin ? { ...details.requestHeaders, Authorization: authorization } : details.requestHeaders });
    });
  } else if (authorized.delete(session)) session.webRequest.onBeforeSendHeaders(null);
  // Only a session that has a trusted certificate pays for a verify callback.
  if (target.kind === 'remote' && target.certificateFingerprint) {
    pinned.add(session);
    session.setCertificateVerifyProc(pinnedCertificate(target.url.hostname, target.certificateFingerprint));
  } else if (pinned.delete(session)) session.setCertificateVerifyProc(null);
}

type VerifyRequest = { hostname: string; certificate: Certificate; verificationResult: string };
/**
 * Accepts the pinned certificate of `hostname` that Chromium rejected; -3 keeps Chromium's own result. The pin is per
 * host, not per port: Electron's verify callback, the one hook that sees every request of the session, is given no
 * port. Another port of the same host is accepted only if it presents this exact certificate; the bearer still goes to
 * the connection's own origin only.
 */
function pinnedCertificate(hostname: string, fingerprint: string | undefined, rejected?: (certificate: Certificate) => void) {
  return (request: VerifyRequest, callback: (result: number) => void): void => {
    if (request.verificationResult === 'net::OK' || request.hostname !== hostname) { callback(-3); return; }
    if (fingerprint && request.certificate.fingerprint === fingerprint) { callback(0); return; }
    rejected?.(request.certificate);
    callback(-3);
  };
}

export type ConnectionTestFailure = 'unreachable' | 'certificate' | 'not-aiws' | 'no-ui' | 'token-required' | 'sign-in-required' | 'unauthorized' | 'http-error';
export type ConnectionTestResult =
  | { ok: true; mode: string; user?: string }
  | { ok: false; reason: ConnectionTestFailure; status?: number; message?: string; certificate?: { fingerprint: string; subject: string; issuer: string; validUntil: string } };

const TEST_TIMEOUT_MS = 10_000;
let tests = 0;

/**
 * Tests a service before it is saved or used: that it answers, is an AIWS control service, serves the page the windows
 * load (a service without its UI, AIWS_CONTROL_UI=off or the chart's ui.mode=none, answers only its API), and accepts
 * the token. Each test runs in its own in-memory session, so it neither uses nor caches the windows' cookies and
 * certificates. A certificate Chromium rejects is returned with its fingerprint, so the user can choose to trust it.
 */
export async function testConnection(probe: ConnectionProbe, fromPartition: (partition: string, options: { cache: boolean }) => Session = (partition, options) => electronSession.fromPartition(partition, options)): Promise<ConnectionTestResult> {
  const session = fromPartition(`aiws-connection-test-${++tests}`, { cache: false });
  let rejected: Certificate | undefined;
  session.setCertificateVerifyProc(pinnedCertificate(probe.url.hostname, probe.certificateFingerprint, certificate => { rejected = certificate; }));
  const base = probe.url.href.endsWith('/') ? probe.url.href : `${probe.url.href}/`;
  const get = async (path: string): Promise<{ status: number; body: any }> => {
    const response = await session.fetch(new URL(path, base).href, { headers: probe.token ? { Authorization: `Bearer ${probe.token}` } : {}, redirect: 'manual', signal: AbortSignal.timeout(TEST_TIMEOUT_MS) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  try {
    let health;
    try { health = await get('api/health'); } catch (error) {
      if (rejected) return { ok: false, reason: 'certificate', certificate: { fingerprint: rejected.fingerprint, subject: rejected.subjectName, issuer: rejected.issuerName, validUntil: new Date(rejected.validExpiry * 1000).toISOString() } };
      return { ok: false, reason: 'unreachable', message: error instanceof Error ? error.message : String(error) };
    }
    if (health.status !== 200 || health.body?.service !== 'aiws-control') return { ok: false, reason: 'not-aiws', status: health.status };
    // The windows load the service's own page; it is public, so no token is needed to see whether it is there.
    const page = await get('');
    if (page.status === 404) return { ok: false, reason: 'no-ui' };
    if (page.status !== 200) return { ok: false, reason: 'http-error', status: page.status };
    const signIn = await get('api/auth/session');
    if (signIn.status !== 200 || typeof signIn.body?.mode !== 'string') return { ok: false, reason: 'http-error', status: signIn.status };
    const mode: string = signIn.body.mode;
    if (mode === 'sign-in') {
      if (signIn.body.user?.name) return { ok: true, mode, user: String(signIn.body.user.name) };
      return { ok: false, reason: probe.token ? 'unauthorized' : 'sign-in-required' };
    }
    if (mode === 'token') {
      if (!probe.token) return { ok: false, reason: 'token-required' };
      // The session route is public; a route that needs the control token tells whether it is the right one.
      const checked = await get('api/task-draft');
      if (checked.status === 401) return { ok: false, reason: 'unauthorized' };
      if (checked.status !== 200) return { ok: false, reason: 'http-error', status: checked.status };
    }
    return { ok: true, mode };
  } catch (error) {
    return { ok: false, reason: 'unreachable', message: error instanceof Error ? error.message : String(error) };
  } finally { session.setCertificateVerifyProc(null); }
}

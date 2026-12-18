import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A local OpenID Connect provider for tests: discovery, JWKS, and a token endpoint that checks the client secret
 * (client_secret_basic), the redirect address and the PKCE verifier before it issues a signed ID token. Tests read the
 * authorization request from the service's redirect and `approve` it, as a person signing in at the provider would.
 * `tamper` changes the next ID token (claims, header, signing key) to test the service's checks.
 */
export interface MockIdTokenTamper { claims?: Record<string, unknown>; header?: Record<string, unknown>; key?: KeyObject; signature?: 'none' | 'hs256' }
interface Grant { clientId: string; redirectUri: string; challenge: string; nonce: string; claims: Record<string, unknown> }

export class MockOidcProvider {
  readonly clientId = 'aiws-test-client';
  readonly clientSecret = 'mock-client-secret-for-tests';
  issuer = '';
  private server: Server | undefined;
  private readonly key = generateKeyPairSync('rsa', { modulusLength: 2048 });
  private readonly codes = new Map<string, Grant>();
  /** Requests the provider received, for asserting what the service sent. */
  readonly tokenRequests: { authorization: string | undefined; body: URLSearchParams }[] = [];
  tamper: MockIdTokenTamper | undefined;
  jwksReads = 0;

  async start(): Promise<this> {
    this.server = createServer((request, response) => {
      const url = new URL(request.url ?? '/', this.issuer), json = (status: number, value: unknown) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
      if (url.pathname === '/.well-known/openid-configuration') return json(200, { issuer: this.issuer, authorization_endpoint: `${this.issuer}/authorize`, token_endpoint: `${this.issuer}/token`, jwks_uri: `${this.issuer}/jwks`, id_token_signing_alg_values_supported: ['RS256'], token_endpoint_auth_methods_supported: ['client_secret_basic'] });
      if (url.pathname === '/jwks') { this.jwksReads++; return json(200, { keys: [{ ...this.key.publicKey.export({ format: 'jwk' }), kid: 'test-key', use: 'sig', alg: 'RS256' }] }); }
      if (url.pathname === '/token' && request.method === 'POST') {
        let text = ''; request.on('data', (chunk: Buffer) => { text += chunk.toString(); });
        request.on('end', () => {
          const body = new URLSearchParams(text), authorization = request.headers.authorization;
          this.tokenRequests.push({ authorization, body });
          const expected = `Basic ${Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64')}`;
          if (authorization !== expected) return json(401, { error: 'invalid_client' });
          const grant = this.codes.get(body.get('code') ?? ''); this.codes.delete(body.get('code') ?? '');
          if (!grant || body.get('grant_type') !== 'authorization_code' || body.get('redirect_uri') !== grant.redirectUri) return json(400, { error: 'invalid_grant' });
          if (createHash('sha256').update(body.get('code_verifier') ?? '').digest('base64url') !== grant.challenge) return json(400, { error: 'invalid_grant', error_description: 'PKCE' });
          return json(200, { access_token: 'mock-access-token', token_type: 'Bearer', id_token: this.idToken(grant) });
        });
        return undefined;
      }
      return json(404, { error: 'not_found' });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.issuer = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }
  close(): Promise<void> { return new Promise((resolve) => { if (this.server) this.server.close(() => resolve()); else resolve(); }); }

  /** The person signs in at the provider: returns the code the provider would send back for this authorization request. */
  approve(authorization: URL, claims: Record<string, unknown> = {}): string {
    const parameters = authorization.searchParams, code = randomBytes(16).toString('hex');
    if (parameters.get('response_type') !== 'code' || parameters.get('code_challenge_method') !== 'S256') throw new Error('Not an authorization code request with S256 PKCE.');
    this.codes.set(code, { clientId: parameters.get('client_id')!, redirectUri: parameters.get('redirect_uri')!, challenge: parameters.get('code_challenge')!, nonce: parameters.get('nonce')!, claims });
    return code;
  }

  private idToken(grant: Grant): string {
    const now = Math.floor(Date.now() / 1000), tamper = this.tamper; this.tamper = undefined;
    const header = { alg: 'RS256', typ: 'JWT', kid: 'test-key', ...tamper?.header };
    const claims = { iss: this.issuer, sub: 'user-1', aud: grant.clientId, iat: now, exp: now + 300, nonce: grant.nonce, name: 'Ada Lovelace', email: 'ada@example.com', email_verified: true, groups: ['engineering'], ...grant.claims, ...tamper?.claims };
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const data = `${encode(header)}.${encode(claims)}`;
    if (tamper?.signature === 'none') return `${encode({ ...header, alg: 'none' })}.${encode(claims)}.`;
    if (tamper?.signature === 'hs256') return `${encode({ ...header, alg: 'HS256' })}.${encode(claims)}.${createHash('sha256').update(data).digest('base64url')}`;
    return `${data}.${sign('sha256', Buffer.from(data), tamper?.key ?? this.key.privateKey).toString('base64url')}`;
  }
}

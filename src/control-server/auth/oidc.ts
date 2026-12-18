import { constants, createPublicKey, verify, type JsonWebKey, type KeyObject } from 'node:crypto';
import { LOOPBACK_HOSTS } from '../http/request.js';
import { ControlError } from '../types.js';

/**
 * A generic OpenID Connect relying party (authorization code flow with PKCE): Microsoft Entra ID, Google, Okta,
 * Keycloak, Dex and any other provider with a discovery document. It only calls the provider (discovery, JWKS, token
 * endpoint); the ID token's signature is checked against the provider's JWKS and its issuer, audience, expiry and nonce
 * against this sign-in. Owner of sign-in flows: auth/authentication.ts.
 */
export interface OidcSettings { issuer: string; clientId: string; clientSecret?: string; scopes: readonly string[] }
export interface OidcMetadata {
  issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string;
  id_token_signing_alg_values_supported?: string[]; token_endpoint_auth_methods_supported?: string[];
}
export interface IdTokenClaims { iss: string; sub: string; aud: string | string[]; exp: number; iat: number; nonce?: string; azp?: string; [claim: string]: unknown }

/** A sign-in that cannot complete; `reason` is what the browser is told (`/?sign-in-error=<reason>`), the message goes to the journal. */
export class SignInError extends ControlError {
  constructor(readonly reason: 'expired' | 'denied' | 'invalid' | 'not-allowed' | 'unavailable' | 'in-use', message: string, statusCode = 400) { super(message, statusCode); }
}

/** JWS algorithms AIWS verifies; `none` and the HMAC family (whose key would be the client secret) are never accepted. */
const ALGORITHMS: Readonly<Record<string, { hash: string | null; kty: string; crv?: string; pss?: boolean }>> = {
  RS256: { hash: 'sha256', kty: 'RSA' }, RS384: { hash: 'sha384', kty: 'RSA' }, RS512: { hash: 'sha512', kty: 'RSA' },
  PS256: { hash: 'sha256', kty: 'RSA', pss: true }, PS384: { hash: 'sha384', kty: 'RSA', pss: true }, PS512: { hash: 'sha512', kty: 'RSA', pss: true },
  ES256: { hash: 'sha256', kty: 'EC', crv: 'P-256' }, ES384: { hash: 'sha384', kty: 'EC', crv: 'P-384' }, ES512: { hash: 'sha512', kty: 'EC', crv: 'P-521' },
  EdDSA: { hash: null, kty: 'OKP' },
};
const CLOCK_SKEW_SECONDS = 120;
const METADATA_MAX_AGE_MS = 60 * 60 * 1000, KEYS_MAX_AGE_MS = 60 * 60 * 1000, KEYS_REFRESH_MIN_MS = 60 * 1000;
const REQUEST_TIMEOUT_MS = 15_000;

/** An https URL, or http only on loopback (a provider for tests or a local development IdP). */
export function providerUrl(value: unknown, what: string): string {
  let url: URL | undefined;
  try { url = typeof value === 'string' ? new URL(value) : undefined; } catch { url = undefined; }
  if (!url) throw new ControlError(`The identity provider has no valid ${what}.`, 502);
  const loopback = url.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname.replace(/^\[|\]$/g, ''));
  if (url.protocol !== 'https:' && !loopback) throw new ControlError(`The identity provider's ${what} must use https: ${url.origin}`, 502);
  return url.href;
}
const decodeJson = (part: string | undefined): Record<string, unknown> => {
  try { const value = JSON.parse(Buffer.from(part ?? '', 'base64url').toString('utf8')) as unknown; if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>; } catch { /* Below. */ }
  throw new SignInError('invalid', 'The ID token is not a valid JWT.');
};

export class OidcClient {
  private metadata: { value: OidcMetadata; at: number } | undefined;
  private keys: { value: JsonWebKey[]; at: number } | undefined;
  constructor(readonly settings: OidcSettings, private readonly request: typeof fetch = fetch, private readonly now: () => number = Date.now) {
    providerUrl(settings.issuer, 'issuer');
  }

  private async json(url: string, init?: RequestInit): Promise<{ ok: boolean; status: number; value: any }> {
    // A provider never redirects these calls; following one could send the client secret elsewhere.
    const response = await this.request(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), headers: { accept: 'application/json', ...init?.headers } });
    return { ok: response.ok, status: response.status, value: await response.json().catch(() => undefined) };
  }

  /** The provider's discovery document; its `issuer` must be exactly the configured issuer. */
  async discover(): Promise<OidcMetadata> {
    if (this.metadata && this.now() - this.metadata.at < METADATA_MAX_AGE_MS) return this.metadata.value;
    const { ok, status, value } = await this.json(`${this.settings.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`).catch((error: unknown) => { throw new SignInError('unavailable', `The identity provider cannot be reached: ${(error as Error).message}`, 502); });
    if (!ok || !value) throw new SignInError('unavailable', `The identity provider's discovery document is not available (${status}).`, 502);
    if (value.issuer !== this.settings.issuer) throw new SignInError('unavailable', `The identity provider names issuer ${String(value.issuer)}, not ${this.settings.issuer}.`, 502);
    const metadata: OidcMetadata = { ...value, authorization_endpoint: providerUrl(value.authorization_endpoint, 'authorization endpoint'), token_endpoint: providerUrl(value.token_endpoint, 'token endpoint'), jwks_uri: providerUrl(value.jwks_uri, 'JWKS address') };
    this.metadata = { value: metadata, at: this.now() };
    return metadata;
  }

  /** Where the browser signs in: authorization code flow with S256 PKCE, `state` and `nonce`. */
  async authorizationUrl(input: { redirectUri: string; state: string; nonce: string; codeChallenge: string }): Promise<string> {
    const url = new URL((await this.discover()).authorization_endpoint);
    const parameters = { response_type: 'code', client_id: this.settings.clientId, redirect_uri: input.redirectUri, scope: this.settings.scopes.join(' '), state: input.state, nonce: input.nonce, code_challenge: input.codeChallenge, code_challenge_method: 'S256' };
    for (const [name, value] of Object.entries(parameters)) url.searchParams.set(name, value);
    return url.href;
  }

  /** Exchanges the authorization code (with the PKCE verifier) and returns the verified ID token's claims. */
  async complete(input: { code: string; redirectUri: string; codeVerifier: string; nonce: string }): Promise<IdTokenClaims> {
    const metadata = await this.discover(), { clientId, clientSecret } = this.settings;
    const body = new URLSearchParams({ grant_type: 'authorization_code', code: input.code, redirect_uri: input.redirectUri, code_verifier: input.codeVerifier });
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
    const methods = metadata.token_endpoint_auth_methods_supported;
    // client_secret_basic is the default authentication method of a confidential client (OpenID Connect Core 9).
    if (clientSecret && (!methods || methods.includes('client_secret_basic'))) headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64')}`;
    else { body.set('client_id', clientId); if (clientSecret) body.set('client_secret', clientSecret); }
    const { ok, status, value } = await this.json(metadata.token_endpoint, { method: 'POST', headers, body }).catch((error: unknown) => { throw new SignInError('unavailable', `The identity provider's token endpoint cannot be reached: ${(error as Error).message}`, 502); });
    if (!ok || typeof value?.id_token !== 'string') throw new SignInError('invalid', `The identity provider did not accept the sign-in code (${status}${typeof value?.error === 'string' ? ` ${value.error.slice(0, 80)}` : ''}).`);
    return await this.verifyIdToken(value.id_token, input.nonce);
  }

  /** Checks the ID token's signature against the provider's JWKS, then its issuer, audience, authorized party, times and nonce. */
  async verifyIdToken(token: string, nonce: string): Promise<IdTokenClaims> {
    const metadata = await this.discover(), parts = token.split('.');
    if (parts.length !== 3) throw new SignInError('invalid', 'The ID token is not a signed JWT.');
    const header = decodeJson(parts[0]), claims = decodeJson(parts[1]);
    const alg = typeof header.alg === 'string' ? header.alg : '', algorithm = Object.hasOwn(ALGORITHMS, alg) ? ALGORITHMS[alg] : undefined;
    if (!algorithm || header.crit !== undefined) throw new SignInError('invalid', `The ID token's signature algorithm ${alg || 'none'} is not accepted.`);
    if (metadata.id_token_signing_alg_values_supported && !metadata.id_token_signing_alg_values_supported.includes(alg)) throw new SignInError('invalid', `The identity provider does not sign ID tokens with ${alg}.`);
    const data = Buffer.from(`${parts[0]}.${parts[1]}`), signature = Buffer.from(parts[2]!, 'base64url');
    const kid = typeof header.kid === 'string' ? header.kid : undefined;
    const verified = async (refresh: boolean): Promise<boolean> => (await this.signingKeys(refresh)).some((jwk) => {
      if (jwk.kty !== algorithm.kty || (jwk.use !== undefined && jwk.use !== 'sig') || (kid !== undefined && jwk.kid !== kid) || (algorithm.crv && jwk.crv !== algorithm.crv) || (jwk.alg !== undefined && jwk.alg !== alg)) return false;
      let key: KeyObject; try { key = createPublicKey({ key: jwk, format: 'jwk' }); } catch { return false; }
      const options = algorithm.pss ? { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST } : algorithm.kty === 'EC' ? { key, dsaEncoding: 'ieee-p1363' as const } : key;
      try { return verify(algorithm.hash, data, options, signature); } catch { return false; }
    });
    // A key the cached set does not have may be a rotated one: the JWKS is read again, at most once a minute.
    if (!await verified(false) && !await verified(true)) throw new SignInError('invalid', 'The ID token signature does not match a key of the identity provider.');
    const now = Math.floor(this.now() / 1000), clientId = this.settings.clientId;
    if (claims.iss !== this.settings.issuer) throw new SignInError('invalid', `The ID token was issued by ${String(claims.iss)}, not ${this.settings.issuer}.`);
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audience.includes(clientId)) throw new SignInError('invalid', 'The ID token is meant for another client (audience).');
    if ((audience.length > 1 || claims.azp !== undefined) && claims.azp !== clientId) throw new SignInError('invalid', 'The ID token names another authorized party (azp).');
    if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_SECONDS <= now) throw new SignInError('invalid', 'The ID token has expired.');
    if (typeof claims.iat !== 'number' || claims.iat - CLOCK_SKEW_SECONDS > now) throw new SignInError('invalid', 'The ID token was issued in the future.');
    if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf - CLOCK_SKEW_SECONDS > now)) throw new SignInError('invalid', 'The ID token is not valid yet.');
    if (typeof claims.nonce !== 'string' || claims.nonce !== nonce) throw new SignInError('invalid', 'The ID token belongs to another sign-in (nonce).');
    if (typeof claims.sub !== 'string' || !claims.sub) throw new SignInError('invalid', 'The ID token has no subject.');
    return claims as IdTokenClaims;
  }

  private async signingKeys(refresh: boolean): Promise<JsonWebKey[]> {
    const age = this.keys ? this.now() - this.keys.at : Infinity;
    if (this.keys && age < KEYS_MAX_AGE_MS && (!refresh || age < KEYS_REFRESH_MIN_MS)) return refresh ? [] : this.keys.value;
    const { ok, status, value } = await this.json((await this.discover()).jwks_uri).catch((error: unknown) => { throw new SignInError('unavailable', `The identity provider's keys cannot be read: ${(error as Error).message}`, 502); });
    if (!ok || !Array.isArray(value?.keys)) throw new SignInError('unavailable', `The identity provider's keys are not available (${status}).`, 502);
    this.keys = { value: (value.keys as unknown[]).filter((key): key is JsonWebKey => !!key && typeof key === 'object'), at: this.now() };
    return this.keys.value;
  }
}

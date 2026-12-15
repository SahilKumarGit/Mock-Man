// Mock OHIP credentials: OAuth token endpoint, bearer-token and app-key checks.
//
// Tokens are HS256 JWTs signed with a key derived from the client secret, the
// app key and a "generation" counter, so they survive restarts without being
// stored, expire after tokenTtlSeconds, and can all be revoked at once by
// bumping the generation.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { config, appKeyHash } from './config.js';

export const creds = {
  clientId: process.env.OAUTH_CLIENT_ID || 'mock-client-id',
  clientSecret: process.env.OAUTH_CLIENT_SECRET || 'mock-client-secret',
  username: process.env.OAUTH_USERNAME || 'mock-user',
  password: process.env.OAUTH_PASSWORD || 'mock-password',
  enterpriseId: process.env.ENTERPRISE_ID || 'MOCKENT',
  appKey: config.appKey,
};

/** Runtime settings (changeable from the UI, saved in SQLite). */
export const authSettings = {
  required: config.strictAuth,
  tokenTtlSeconds: Number(process.env.TOKEN_TTL_SECONDS || 3600),
  generation: 0,
};

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const signingKey = () => createHash('sha256').update(`${creds.clientSecret}:${creds.appKey}:${authSettings.generation}`).digest();
const sign = (data: string) => createHmac('sha256', signingKey()).update(data).digest('base64url');
const safeEq = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function mintToken(sub: string, grant: string, scope?: string) {
  const iat = Math.floor(Date.now() / 1000);
  const header = b64({ alg: 'HS256', typ: 'JWT', kid: 'OHIP-MOCK' });
  const payload = b64({ sub, client_id: creds.clientId, gtp: grant, scope: scope ?? 'urn:opc:hgbu:ws:__myscopes__', iat, exp: iat + authSettings.tokenTtlSeconds, jti: randomBytes(8).toString('hex'), OC_Enterprise: creds.enterpriseId });
  const token = `${header}.${payload}.${sign(`${header}.${payload}`)}`;
  return { access_token: token, expires_in: authSettings.tokenTtlSeconds, token_type: 'Bearer' };
}

export type TokenCheck = { ok: true; claims: Record<string, unknown> } | { ok: false; reason: string };

export function verifyToken(raw: string | undefined): TokenCheck {
  const token = String(raw ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return { ok: false, reason: 'missing bearer token' };
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed token' };
  if (!safeEq(sign(`${parts[0]}.${parts[1]}`), parts[2])) return { ok: false, reason: 'invalid or revoked token' };
  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed token' };
  }
  if (Number(claims.exp) * 1000 < Date.now()) return { ok: false, reason: 'token expired' };
  return { ok: true, claims };
}

export const appKeyOk = (key: unknown) => typeof key === 'string' && safeEq(key, creds.appKey);
export const appKeyHashOk = (hash: string) => safeEq(hash.toLowerCase(), appKeyHash(creds.appKey));

export interface OAuthResult {
  status: number;
  body: Record<string, unknown>;
}

const oauthError = (status: number, error: string, error_description: string): OAuthResult => ({ status, body: { error, error_description } });

/**
 * POST /oauth/v1/tokens, as called by the collection:
 *  - legacy:  Basic(clientId:clientSecret) + x-app-key, form grant_type=password&username&password
 *  - OCIM:    Basic(clientId:clientSecret) + x-app-key + enterpriseId header, form grant_type=client_credentials&scope
 * When credentials are not required any request gets a (valid) token.
 */
export function issueToken(req: IncomingMessage, body: Record<string, string>): OAuthResult {
  const grant = String(body.grant_type ?? '');
  if (!authSettings.required) return { status: 200, body: mintToken(body.username || creds.clientId, grant || 'client_credentials', body.scope) };

  if (!appKeyOk(req.headers['x-app-key'])) return oauthError(401, 'invalid_client', 'Missing or invalid x-app-key header');
  const basic = String(req.headers.authorization ?? '');
  const m = basic.match(/^Basic\s+(.+)$/i);
  const [id, secret] = m ? Buffer.from(m[1], 'base64').toString('utf8').split(/:(.*)/s) : ['', ''];
  if (!m || !safeEq(id ?? '', creds.clientId) || !safeEq(secret ?? '', creds.clientSecret)) return oauthError(401, 'invalid_client', 'Client authentication failed (Basic clientId:clientSecret)');

  if (grant === 'password') {
    if (!safeEq(String(body.username ?? ''), creds.username) || !safeEq(String(body.password ?? ''), creds.password)) return oauthError(400, 'invalid_grant', 'Invalid username or password');
    return { status: 200, body: mintToken(creds.username, 'password', body.scope) };
  }
  if (grant === 'client_credentials') {
    const ent = req.headers['enterpriseid'];
    if (typeof ent !== 'string' || !safeEq(ent, creds.enterpriseId)) return oauthError(400, 'invalid_request', 'Missing or invalid enterpriseId header');
    return { status: 200, body: mintToken(creds.clientId, 'client_credentials', body.scope) };
  }
  return oauthError(400, 'unsupported_grant_type', `grant_type must be password or client_credentials, got "${grant}"`);
}

/** Reason the REST request is not authorised, or null when it is (or auth is off). */
export function restAuthError(req: IncomingMessage): string | null {
  if (!authSettings.required) return null;
  if (!appKeyOk(req.headers['x-app-key'])) return 'Missing or invalid x-app-key header';
  const t = verifyToken(req.headers.authorization);
  return t.ok ? null : `Unauthorized: ${t.reason}`;
}

export function revokeAll() {
  authSettings.generation++;
}

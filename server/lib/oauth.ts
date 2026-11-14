import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { env } from './env';
import { col } from './mongo';
import { getUser } from './accounts';
import { log } from './log';

/**
 * Dubly as an OAuth 2.1 authorization server for AI assistants (Claude, ChatGPT, Gemini CLI and any other MCP client) that call
 * the MCP endpoint (routes/mcp.ts) on a person's behalf. The person signs in to Dubly as usual and approves the assistant on a
 * consent screen; the assistant gets an access token for the MCP endpoint only, never a Dubly session.
 *
 * - Apps register themselves (Dynamic Client Registration, RFC 7591), as MCP clients expect. A registration is only a name and the
 *   addresses it may be sent back to: it grants nothing until a person approves it, and one never approved lapses after a day.
 * - Every authorization uses PKCE with S256, and a code works once, for five minutes, only for the app and address it was issued to.
 * - Access tokens last an hour. Refresh tokens rotate on every use; a spent one presented again (after a short grace for retries)
 *   ends the whole connection, since only a copied token can do that.
 * - Like sessions, every token and code is stored only as its SHA-256, and each use checks the account still exists, is not disabled
 *   and has not changed its password since the connection was made. "Sign out everywhere" ends every connection too (accounts.ts).
 */
export const MCP_SCOPE = 'dubly';
const SUPPORTED_SCOPES = [MCP_SCOPE, 'offline_access'];

export const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
export const REQUEST_TTL_MS = 15 * 60 * 1000;
const NEW_CLIENT_TTL_MS = 24 * 60 * 60 * 1000;
const CLIENT_TTL_MS = 180 * 24 * 60 * 60 * 1000;
// Two refreshes racing (a client retrying, or refreshing early and on a 401 at once) must not end the connection.
const REFRESH_REUSE_GRACE_MS = 60 * 1000;
// The connection's "last used" is written at most this often, not on every call.
const TOUCH_EVERY_MS = 10 * 60 * 1000;

const ACCESS_PREFIX = 'dubly_at_';
const REFRESH_PREFIX = 'dubly_rt_';

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');

// --- Addresses -----------------------------------------------------------------------------------------------------------------

/** Where Dubly is reached from outside (WEB_ORIGIN); the issuer, the MCP resource and every link an assistant shows are on it. */
export const publicOrigin = () => new URL(env.webOrigin).origin;
export const mcpResourceUrl = () => `${publicOrigin()}/mcp`;
export const protectedResourceMetadataUrl = () => `${publicOrigin()}/.well-known/oauth-protected-resource/mcp`;

// RFC 9728: tells an MCP client which authorization server issues tokens for /mcp.
export function protectedResourceMetadata() {
  return {
    resource: mcpResourceUrl(),
    authorization_servers: [publicOrigin()],
    scopes_supported: [MCP_SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'Dubly',
  };
}

// RFC 8414. The issuer is the bare origin, so this document lives at /.well-known/oauth-authorization-server.
export function authorizationServerMetadata() {
  const issuer = publicOrigin();
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    scopes_supported: SUPPORTED_SCOPES,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
  };
}

// --- Errors ----------------------------------------------------------------------------------------------------------------------

/** An error in the shape RFC 6749 / RFC 7591 prescribe: `{ error, error_description }` with its status. */
export class OAuthError extends Error {
  constructor(
    public status: number,
    public error: string,
    description: string
  ) {
    super(description);
  }
  toJSON() {
    return { error: this.error, error_description: this.message };
  }
}

// --- Redirect addresses ------------------------------------------------------------------------------------------------------------

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
// Schemes a browser would run, read or download rather than hand to an app.
const REFUSED_SCHEMES = new Set(['javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'about:', 'ftp:', 'ws:', 'wss:', 'http:', 'https:']);

/** web: an https site (claude.ai, chatgpt.com); loopback: an app on this computer (Claude Code, Gemini CLI); app: a native app's own scheme. */
export type RedirectKind = 'web' | 'loopback' | 'app';

export function redirectKind(raw: string): RedirectKind | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (raw.includes('#') || url.username || url.password) return null;
  if (url.protocol === 'https:') return url.hostname ? 'web' : null;
  if (url.protocol === 'http:') return LOOPBACK_HOSTS.has(url.hostname) ? 'loopback' : null;
  // A native app's private-use scheme (RFC 8252 §7.1), such as cursor:// or com.example.app:/callback.
  return !REFUSED_SCHEMES.has(url.protocol) && /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) ? 'app' : null;
}

// The same address, except that a loopback one may use any port (RFC 8252 §7.3): command-line clients pick a free port per sign-in.
export function sameRedirect(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  try {
    const a = new URL(registered);
    const b = new URL(requested);
    return (
      a.protocol === 'http:' &&
      b.protocol === 'http:' &&
      LOOPBACK_HOSTS.has(a.hostname) &&
      a.hostname === b.hostname &&
      a.pathname === b.pathname &&
      a.search === b.search
    );
  } catch {
    return false;
  }
}

/** What the consent screen shows as the place the person is sent back to: a site's host, "this computer", or the app's scheme. */
export function redirectLabel(raw: string): string {
  const url = new URL(raw);
  if (url.protocol === 'https:') return url.host;
  if (url.protocol === 'http:') return `${url.hostname} (this computer)`;
  return url.protocol.replace(/:$/, '');
}

// --- Registered apps ---------------------------------------------------------------------------------------------------------------

type AuthMethod = 'none' | 'client_secret_post' | 'client_secret_basic';

interface ClientDoc {
  _id: string;
  clientName: string;
  redirectUris: string[];
  authMethod: AuthMethod;
  secretHash?: string;
  grantTypes: string[];
  createdAt: Date;
  // Pushed forward each time a person approves it, so an app in use is kept and an abandoned registration lapses.
  expireAt: Date;
}

const clients = () => col<ClientDoc>('oauthClients');

const registrationSchema = z.object({
  redirect_uris: z.array(z.string().max(2000)).min(1).max(10),
  client_name: z.string().trim().max(100).optional(),
  token_endpoint_auth_method: z.enum(['none', 'client_secret_post', 'client_secret_basic']).optional(),
  grant_types: z.array(z.string().max(100)).max(10).optional(),
  response_types: z.array(z.string().max(100)).max(10).optional(),
  scope: z.string().max(500).optional(),
});

/** RFC 7591 registration. The name is the app's own claim, so the consent screen says so and shows where the person will be sent. */
export async function registerClient(body: unknown) {
  const parsed = registrationSchema.safeParse(body ?? {});
  if (!parsed.success) {
    const redirectsBad = parsed.error.issues.some((issue) => issue.path[0] === 'redirect_uris');
    throw new OAuthError(400, redirectsBad ? 'invalid_redirect_uri' : 'invalid_client_metadata', 'The registration is missing a field or has one Dubly cannot read.');
  }
  const meta = parsed.data;
  for (const uri of meta.redirect_uris) {
    if (!redirectKind(uri)) {
      throw new OAuthError(400, 'invalid_redirect_uri', 'Redirect addresses must be https, a loopback http address (localhost or 127.0.0.1), or an app scheme.');
    }
  }
  const grantTypes = meta.grant_types?.length ? meta.grant_types : ['authorization_code', 'refresh_token'];
  if (!grantTypes.includes('authorization_code') || grantTypes.some((g) => g !== 'authorization_code' && g !== 'refresh_token')) {
    throw new OAuthError(400, 'invalid_client_metadata', 'Dubly supports only the authorization_code and refresh_token grants.');
  }
  if (meta.response_types && (meta.response_types.length !== 1 || meta.response_types[0] !== 'code')) {
    throw new OAuthError(400, 'invalid_client_metadata', 'Dubly supports only the "code" response type.');
  }
  // RFC 7591's default when an app does not say is client_secret_basic, so such an app gets a secret.
  const authMethod: AuthMethod = meta.token_endpoint_auth_method ?? 'client_secret_basic';
  const secret = authMethod === 'none' ? undefined : randomToken();
  const now = new Date();
  const doc: ClientDoc = {
    _id: `dc_${randomToken(16)}`,
    clientName: meta.client_name || 'An unnamed app',
    redirectUris: meta.redirect_uris,
    authMethod,
    ...(secret ? { secretHash: sha256(secret) } : {}),
    grantTypes,
    createdAt: now,
    expireAt: new Date(now.getTime() + NEW_CLIENT_TTL_MS),
  };
  await clients().insertOne(doc);
  log.info('oauth_client_registered', { clientId: doc._id, authMethod, redirects: doc.redirectUris.map(redirectLabel) });
  return {
    client_id: doc._id,
    client_id_issued_at: Math.floor(now.getTime() / 1000),
    ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    client_name: doc.clientName,
    redirect_uris: doc.redirectUris,
    token_endpoint_auth_method: authMethod,
    grant_types: grantTypes,
    response_types: ['code'],
  };
}

async function findClient(clientId: unknown): Promise<ClientDoc | null> {
  if (typeof clientId !== 'string' || clientId.length > 100) return null;
  const doc = await clients().findOne({ _id: clientId });
  return doc && doc.expireAt.getTime() > Date.now() ? doc : null;
}

function sameSecret(given: string, hash: string): boolean {
  const a = Buffer.from(sha256(given), 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The app making a token or revocation request, authenticated the way it registered (RFC 6749 §2.3); invalid_client otherwise. */
export async function authenticateClient(body: Record<string, unknown>, authorization: string | undefined): Promise<ClientDoc> {
  let clientId = typeof body.client_id === 'string' ? body.client_id : undefined;
  let secret = typeof body.client_secret === 'string' ? body.client_secret : undefined;
  let viaBasic = false;
  if (authorization?.startsWith('Basic ')) {
    const decoded = Buffer.from(authorization.slice(6).trim(), 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    if (colon > 0) {
      try {
        clientId = decodeURIComponent(decoded.slice(0, colon));
        secret = decodeURIComponent(decoded.slice(colon + 1));
        viaBasic = true;
      } catch {
        throw new OAuthError(401, 'invalid_client', 'The client credentials could not be read.');
      }
    }
  }
  const client = await findClient(clientId);
  if (!client) throw new OAuthError(401, 'invalid_client', 'This app is not registered with Dubly, or its registration has lapsed. Connect it again.');
  if (client.authMethod !== 'none') {
    const methodMatches = client.authMethod === 'client_secret_basic' ? viaBasic || Boolean(secret) : Boolean(secret);
    if (!methodMatches || !secret || !client.secretHash || !sameSecret(secret, client.secretHash)) {
      throw new OAuthError(401, 'invalid_client', 'The client credentials are wrong.');
    }
  }
  return client;
}

// --- Authorization requests (the consent screen) -----------------------------------------------------------------------------------

interface RequestDoc {
  _id: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  state?: string;
  codeChallenge: string;
  scopes: string[];
  resource?: string;
  createdAt: Date;
  expireAt: Date;
}

const requests = () => col<RequestDoc>('oauthRequests');

const CODE_CHALLENGE = /^[A-Za-z0-9_-]{43,128}$/;
const CODE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

const one = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** Normalised: a trailing slash or a different case in the host still names the same endpoint. */
function sameResource(given: string): boolean {
  try {
    const url = new URL(given);
    const ours = new URL(mcpResourceUrl());
    return url.origin === ours.origin && url.pathname.replace(/\/+$/, '') === ours.pathname && !url.search;
  } catch {
    return false;
  }
}

function scopesFrom(raw: string | undefined): string[] | null {
  const requested = (raw ?? '').split(/\s+/).filter(Boolean);
  if (requested.some((s) => !SUPPORTED_SCOPES.includes(s))) return null;
  return [...new Set([MCP_SCOPE, ...requested])];
}

function withParams(redirectUri: string, params: Record<string, string | undefined>): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, value);
  return url.toString();
}

export type AuthorizeOutcome =
  // Nothing can be sent back to the app (it or its address is unknown): the person is shown the problem instead.
  | { kind: 'page'; heading: string; text: string }
  // The app asked for something wrong: it is told so at its own address, as RFC 6749 §4.1.2.1 prescribes.
  | { kind: 'redirect'; url: string }
  | { kind: 'consent'; requestId: string };

/** Checks an authorization request and, when it is sound, keeps it for the consent screen. */
export async function startAuthorization(query: Record<string, unknown>): Promise<AuthorizeOutcome> {
  const client = await findClient(query.client_id);
  if (!client) {
    return { kind: 'page', heading: 'This app is not connected', text: 'The app that sent you here is not registered with Dubly, or its registration has lapsed. Start connecting again from the app.' };
  }
  const requestedRedirect = one(query.redirect_uri);
  const redirectUri = requestedRedirect
    ? client.redirectUris.some((r) => sameRedirect(r, requestedRedirect))
      ? requestedRedirect
      : undefined
    : client.redirectUris.length === 1
      ? client.redirectUris[0]
      : undefined;
  if (!redirectUri) {
    return { kind: 'page', heading: 'This link is not valid', text: 'The app asked to send you back to an address it did not register. Start connecting again from the app.' };
  }

  const state = one(query.state);
  const fail = (error: string, description: string): AuthorizeOutcome => ({
    kind: 'redirect',
    url: withParams(redirectUri, { error, error_description: description, state, iss: publicOrigin() }),
  });
  if (state && state.length > 2000) return fail('invalid_request', 'state is too long');
  if (one(query.response_type) !== 'code') return fail('unsupported_response_type', 'Only response_type=code is supported');
  const challenge = one(query.code_challenge);
  if (!challenge || one(query.code_challenge_method) !== 'S256' || !CODE_CHALLENGE.test(challenge)) {
    return fail('invalid_request', 'PKCE with code_challenge_method=S256 is required');
  }
  const scopes = scopesFrom(one(query.scope));
  if (!scopes) return fail('invalid_scope', `Supported scopes: ${SUPPORTED_SCOPES.join(' ')}`);
  const resources = Array.isArray(query.resource) ? query.resource : query.resource === undefined ? [] : [query.resource];
  if (resources.some((r) => typeof r !== 'string' || !sameResource(r))) return fail('invalid_target', `The only resource here is ${mcpResourceUrl()}`);

  const now = new Date();
  const doc: RequestDoc = {
    _id: randomToken(24),
    clientId: client._id,
    clientName: client.clientName,
    redirectUri,
    ...(state !== undefined ? { state } : {}),
    codeChallenge: challenge,
    scopes,
    ...(resources.length ? { resource: mcpResourceUrl() } : {}),
    createdAt: now,
    expireAt: new Date(now.getTime() + REQUEST_TTL_MS),
  };
  await requests().insertOne(doc);
  return { kind: 'consent', requestId: doc._id };
}

export interface ConsentDetails {
  clientName: string;
  redirectTo: string;
  redirectKind: RedirectKind;
  expiresAt: string;
}

/** What the consent screen shows; null when the request is unknown or has lapsed. */
export async function describeAuthorization(requestId: string): Promise<ConsentDetails | null> {
  if (!requestId || requestId.length > 100) return null;
  const doc = await requests().findOne({ _id: requestId });
  if (!doc || doc.expireAt.getTime() <= Date.now()) return null;
  return {
    clientName: doc.clientName,
    redirectTo: redirectLabel(doc.redirectUri),
    redirectKind: redirectKind(doc.redirectUri)!,
    expiresAt: doc.expireAt.toISOString(),
  };
}

interface CodeDoc {
  _id: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  uid: string;
  scopes: string[];
  resource?: string;
  expireAt: Date;
}

const codes = () => col<CodeDoc>('oauthCodes');

/**
 * The person's answer on the consent screen. The request is used up either way (one answer per screen), and the app's address
 * gets a one-time code or `access_denied`. Null when the request had lapsed or was already answered.
 */
export async function decideAuthorization(requestId: string, uid: string, allow: boolean): Promise<string | null> {
  if (!requestId || requestId.length > 100) return null;
  const doc = await requests().findOneAndDelete({ _id: requestId });
  if (!doc || doc.expireAt.getTime() <= Date.now()) return null;
  if (!allow) {
    log.info('oauth_consent_denied', { clientId: doc.clientId });
    return withParams(doc.redirectUri, { error: 'access_denied', error_description: 'The person declined', state: doc.state, iss: publicOrigin() });
  }
  const code = randomToken();
  const now = Date.now();
  await codes().insertOne({
    _id: sha256(code),
    clientId: doc.clientId,
    redirectUri: doc.redirectUri,
    codeChallenge: doc.codeChallenge,
    uid,
    scopes: doc.scopes,
    ...(doc.resource ? { resource: doc.resource } : {}),
    expireAt: new Date(now + CODE_TTL_MS),
  });
  // An app a person approves is kept registered while it stays in use.
  await clients().updateOne({ _id: doc.clientId }, { $max: { expireAt: new Date(now + CLIENT_TTL_MS) } });
  log.info('oauth_consent_granted', { clientId: doc.clientId, userId: uid });
  return withParams(doc.redirectUri, { code, state: doc.state, iss: publicOrigin() });
}

// --- Connections and tokens --------------------------------------------------------------------------------------------------------

interface GrantDoc {
  _id: string;
  uid: string;
  clientId: string;
  clientName: string;
  redirectTo: string;
  scopes: string[];
  createdAt: Date;
  lastUsedAt: Date;
  refreshHash: string;
  refreshExpiresAt: Date;
  previousRefreshHash?: string;
  rotatedAt?: Date;
  revokedAt?: Date;
  // A connection unused for a month lapses with its refresh token.
  expireAt: Date;
}

interface AccessTokenDoc {
  _id: string;
  grantId: string;
  uid: string;
  clientId: string;
  scopes: string[];
  expireAt: Date;
}

const grants = () => col<GrantDoc>('oauthGrants');
const accessTokens = () => col<AccessTokenDoc>('oauthAccessTokens');

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

async function issueAccessToken(grant: Pick<GrantDoc, '_id' | 'uid' | 'clientId' | 'scopes'>, refreshToken: string): Promise<TokenResponse> {
  const token = `${ACCESS_PREFIX}${randomToken()}`;
  await accessTokens().insertOne({
    _id: sha256(token),
    grantId: grant._id,
    uid: grant.uid,
    clientId: grant.clientId,
    scopes: grant.scopes,
    expireAt: new Date(Date.now() + ACCESS_TOKEN_TTL_MS),
  });
  return { access_token: token, token_type: 'Bearer', expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000), refresh_token: refreshToken, scope: grant.scopes.join(' ') };
}

// The account behind a connection must still be one that could sign in now: there, enabled, and unchanged in password since.
async function accountStillValid(uid: string, connectedAt: Date): Promise<Awaited<ReturnType<typeof getUser>>> {
  const user = await getUser(uid);
  if (!user || user.disabled) return null;
  if (connectedAt.getTime() < user.passwordChangedAt.getTime() - 1000) return null;
  return user;
}

async function revokeGrantById(grantId: string): Promise<void> {
  await grants().updateOne({ _id: grantId, revokedAt: { $exists: false } }, { $set: { revokedAt: new Date() } });
  await accessTokens().deleteMany({ grantId });
}

/** The token endpoint (RFC 6749 §3.2) for both grants Dubly supports. */
export async function exchangeToken(body: Record<string, unknown>, authorization: string | undefined): Promise<TokenResponse> {
  const grantType = one(body.grant_type);
  if (grantType !== 'authorization_code' && grantType !== 'refresh_token') {
    throw new OAuthError(400, 'unsupported_grant_type', 'Use authorization_code or refresh_token.');
  }
  const client = await authenticateClient(body, authorization);
  if (!client.grantTypes.includes(grantType)) throw new OAuthError(400, 'unauthorized_client', 'This app did not register for that grant.');
  const resource = one(body.resource);
  if (resource !== undefined && !sameResource(resource)) throw new OAuthError(400, 'invalid_target', `The only resource here is ${mcpResourceUrl()}`);
  return grantType === 'authorization_code' ? exchangeCode(client, body) : exchangeRefresh(client, body);
}

async function exchangeCode(client: ClientDoc, body: Record<string, unknown>): Promise<TokenResponse> {
  const code = one(body.code);
  const verifier = one(body.code_verifier);
  const redirectUri = one(body.redirect_uri);
  if (!code || !verifier || !redirectUri) throw new OAuthError(400, 'invalid_request', 'code, code_verifier and redirect_uri are required.');
  // Used up on first sight, whatever the outcome: a code is never good twice.
  const doc = await codes().findOneAndDelete({ _id: sha256(code) });
  if (!doc || doc.expireAt.getTime() <= Date.now() || doc.clientId !== client._id || doc.redirectUri !== redirectUri) {
    throw new OAuthError(400, 'invalid_grant', 'The code is invalid, expired or was issued to another app.');
  }
  const proof = createHash('sha256').update(verifier).digest('base64url');
  if (!CODE_VERIFIER.test(verifier) || proof !== doc.codeChallenge) throw new OAuthError(400, 'invalid_grant', 'The code_verifier does not match.');
  const now = new Date();
  if (!(await accountStillValid(doc.uid, now))) throw new OAuthError(400, 'invalid_grant', 'This Dubly account can no longer sign in.');

  const refreshToken = `${REFRESH_PREFIX}${randomToken()}`;
  const refreshExpiresAt = new Date(now.getTime() + REFRESH_TOKEN_TTL_MS);
  const grant: GrantDoc = {
    _id: `grant_${randomToken(16)}`,
    uid: doc.uid,
    clientId: client._id,
    clientName: client.clientName,
    redirectTo: redirectLabel(doc.redirectUri),
    scopes: doc.scopes,
    createdAt: now,
    lastUsedAt: now,
    refreshHash: sha256(refreshToken),
    refreshExpiresAt,
    expireAt: refreshExpiresAt,
  };
  await grants().insertOne(grant);
  log.info('oauth_connected', { clientId: client._id, userId: doc.uid, grantId: grant._id });
  return issueAccessToken(grant, refreshToken);
}

async function exchangeRefresh(client: ClientDoc, body: Record<string, unknown>): Promise<TokenResponse> {
  const presented = one(body.refresh_token);
  if (!presented || !presented.startsWith(REFRESH_PREFIX) || presented.length > 200) throw new OAuthError(400, 'invalid_grant', 'The refresh token is invalid.');
  const hash = sha256(presented);
  const now = new Date();
  const next = `${REFRESH_PREFIX}${randomToken()}`;
  const refreshExpiresAt = new Date(now.getTime() + REFRESH_TOKEN_TTL_MS);
  // Rotation is one atomic write, so two refreshes with the same token cannot both succeed.
  const grant = await grants().findOneAndUpdate(
    { refreshHash: hash, clientId: client._id, revokedAt: { $exists: false }, refreshExpiresAt: { $gt: now } },
    { $set: { refreshHash: sha256(next), previousRefreshHash: hash, rotatedAt: now, lastUsedAt: now, refreshExpiresAt, expireAt: refreshExpiresAt } },
    { returnDocument: 'after' }
  );
  if (!grant) {
    const spent = await grants().findOne({ previousRefreshHash: hash, clientId: client._id, revokedAt: { $exists: false } });
    if (spent && spent.rotatedAt && now.getTime() - spent.rotatedAt.getTime() > REFRESH_REUSE_GRACE_MS) {
      // Only a copy of the token could still be presenting it: end the connection so neither copy works.
      await revokeGrantById(spent._id);
      log.warn('oauth_refresh_reused', { grantId: spent._id, clientId: client._id, userId: spent.uid });
    }
    throw new OAuthError(400, 'invalid_grant', 'The refresh token is invalid or has expired. Connect the app to Dubly again.');
  }
  const requested = one(body.scope);
  if (requested && !requested.split(/\s+/).filter(Boolean).every((s) => grant.scopes.includes(s))) {
    throw new OAuthError(400, 'invalid_scope', 'A refresh cannot add scopes.');
  }
  if (!(await accountStillValid(grant.uid, grant.createdAt))) {
    await revokeGrantById(grant._id);
    throw new OAuthError(400, 'invalid_grant', 'This Dubly account can no longer sign in.');
  }
  return issueAccessToken(grant, next);
}

/** RFC 7009: ends the connection a refresh token belongs to, or just an access token. Unknown tokens are not an error. */
export async function revokeToken(body: Record<string, unknown>, authorization: string | undefined): Promise<void> {
  const client = await authenticateClient(body, authorization);
  const token = one(body.token);
  if (!token || token.length > 200) return;
  const hash = sha256(token);
  if (token.startsWith(REFRESH_PREFIX)) {
    const grant = await grants().findOne({ $or: [{ refreshHash: hash }, { previousRefreshHash: hash }], clientId: client._id }, { projection: { _id: 1 } });
    if (grant) await revokeGrantById(grant._id);
    return;
  }
  await accessTokens().deleteOne({ _id: hash, clientId: client._id });
}

export interface McpPrincipal {
  uid: string;
  email: string;
  emailVerified: boolean;
  clientId: string;
  clientName: string;
  grantId: string;
  scopes: string[];
  expiresAt: Date;
}

/** The person and app behind an access token, or null for anything unknown, expired, revoked or no longer allowed to sign in. */
export async function verifyAccessToken(token: string): Promise<McpPrincipal | null> {
  if (!token.startsWith(ACCESS_PREFIX) || token.length > 200) return null;
  const doc = await accessTokens().findOne({ _id: sha256(token) });
  if (!doc || doc.expireAt.getTime() <= Date.now()) return null;
  const grant = await grants().findOne({ _id: doc.grantId }, { projection: { revokedAt: 1, createdAt: 1, clientName: 1, lastUsedAt: 1 } });
  if (!grant || grant.revokedAt) return null;
  const user = await accountStillValid(doc.uid, grant.createdAt);
  if (!user) return null;
  if (Date.now() - grant.lastUsedAt.getTime() > TOUCH_EVERY_MS) {
    void grants()
      .updateOne({ _id: grant._id }, { $set: { lastUsedAt: new Date() } })
      .catch(() => undefined);
  }
  return {
    uid: doc.uid,
    email: user.email,
    emailVerified: user.emailVerified,
    clientId: doc.clientId,
    clientName: grant.clientName,
    grantId: doc.grantId,
    scopes: doc.scopes,
    expiresAt: doc.expireAt,
  };
}

export interface ConnectionView {
  id: string;
  clientName: string;
  redirectTo: string;
  connectedAt: string;
  lastUsedAt: string;
}

/** The person's live connections, for Settings. */
export async function listConnections(uid: string): Promise<ConnectionView[]> {
  const docs = await grants()
    .find({ uid, revokedAt: { $exists: false }, refreshExpiresAt: { $gt: new Date() } })
    .sort({ lastUsedAt: -1 })
    .limit(50)
    .toArray();
  return docs.map((g) => ({ id: g._id, clientName: g.clientName, redirectTo: g.redirectTo, connectedAt: g.createdAt.toISOString(), lastUsedAt: g.lastUsedAt.toISOString() }));
}

/** Ends one of the person's own connections at once (its access tokens stop working on the next call). False if it was not theirs. */
export async function revokeConnection(uid: string, grantId: string): Promise<boolean> {
  const grant = await grants().findOne({ _id: grantId, uid }, { projection: { _id: 1 } });
  if (!grant) return false;
  await revokeGrantById(grant._id);
  log.info('oauth_disconnected', { grantId, userId: uid });
  return true;
}

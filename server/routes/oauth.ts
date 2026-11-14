import express, { type Response } from 'express';
import { z } from 'zod';
import { Router } from '../lib/router';
import { rateLimit } from '../lib/rateLimit';
import { rateRules } from '../lib/limits';
import { log } from '../lib/log';
import { renderMessagePage, shareCsp } from '../lib/sharePage';
import { getWorkspaceName } from '../lib/workspaces';
import { validateBody } from '../lib/validation';
import {
  authorizationServerMetadata,
  decideAuthorization,
  describeAuthorization,
  exchangeToken,
  listConnections,
  OAuthError,
  protectedResourceMetadata,
  publicOrigin,
  registerClient,
  revokeConnection,
  revokeToken,
  startAuthorization,
} from '../lib/oauth';

/**
 * The OAuth endpoints AI assistants use to connect to Dubly's MCP endpoint (docs/MCP.md), at the addresses the MCP authorization
 * spec has clients look for. They answer in the shapes RFC 6749 / 7591 / 8414 / 9728 prescribe, not Dubly's own error shape, so
 * JSON goes out with res.send rather than res.json (which normalizeErrorResponses rewrites).
 */
export const oauthPublicRouter = Router();

function sendJson(res: Response, status: number, body: unknown, cache = 'no-store'): void {
  res.status(status).setHeader('Cache-Control', cache);
  if (cache === 'no-store') res.setHeader('Pragma', 'no-cache');
  res.type('application/json').send(JSON.stringify(body));
}

function sendOAuthError(res: Response, err: unknown, basicAuthUsed = false): void {
  if (err instanceof OAuthError) {
    if (err.status === 401 && basicAuthUsed) res.setHeader('WWW-Authenticate', 'Basic realm="dubly"');
    sendJson(res, err.status, err.toJSON());
    return;
  }
  log.error('oauth_endpoint_failed', err);
  sendJson(res, 500, { error: 'server_error', error_description: 'Something went wrong on our side. Please try again.' });
}

// Discovery: what /mcp is and who issues its tokens (RFC 9728), and how to get one (RFC 8414). Public, so caches may keep them briefly.
oauthPublicRouter.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], (_req, res) => {
  sendJson(res, 200, protectedResourceMetadata(), 'public, max-age=300');
});
oauthPublicRouter.get('/.well-known/oauth-authorization-server', (_req, res) => {
  sendJson(res, 200, authorizationServerMetadata(), 'public, max-age=300');
});
// Any other well-known document is not here; without this the app's page would answer it with HTML and a 200.
oauthPublicRouter.all(/^\/\.well-known\//, (_req, res) => sendJson(res, 404, { error: 'not_found' }));

oauthPublicRouter.post('/oauth/register', rateLimit('oauth-register', [['ip', rateRules.oauthRegisterPerIp]]), async (req, res) => {
  try {
    sendJson(res, 201, await registerClient(req.body));
  } catch (err) {
    sendOAuthError(res, err);
  }
});

// The browser arrives here from the assistant. A sound request goes on to the consent screen in the app, which signs the person in first.
oauthPublicRouter.get('/oauth/authorize', rateLimit('oauth-authorize', [['ip', rateRules.oauthAuthorizePerIp]]), async (req, res) => {
  const outcome = await startAuthorization(req.query as Record<string, unknown>);
  if (outcome.kind === 'consent') {
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(302, `${publicOrigin()}/connect/${outcome.requestId}`);
    return;
  }
  if (outcome.kind === 'redirect') {
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(302, outcome.url);
    return;
  }
  res.status(400).setHeader('Content-Security-Policy', shareCsp());
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(renderMessagePage(outcome.heading, outcome.text));
});

// Form-encoded, as RFC 6749 requires; JSON too, for clients that send it.
const formBody = express.urlencoded({ extended: false, limit: '16kb' });

oauthPublicRouter.post('/oauth/token', rateLimit('oauth-token', [['ip', rateRules.oauthTokenPerIp]]), formBody, async (req, res) => {
  const authorization = req.get('authorization');
  try {
    sendJson(res, 200, await exchangeToken((req.body ?? {}) as Record<string, unknown>, authorization));
  } catch (err) {
    sendOAuthError(res, err, Boolean(authorization?.startsWith('Basic ')));
  }
});

oauthPublicRouter.post('/oauth/revoke', rateLimit('oauth-token', [['ip', rateRules.oauthTokenPerIp]]), formBody, async (req, res) => {
  const authorization = req.get('authorization');
  try {
    await revokeToken((req.body ?? {}) as Record<string, unknown>, authorization);
    res.status(200).setHeader('Cache-Control', 'no-store');
    res.end();
  } catch (err) {
    sendOAuthError(res, err, Boolean(authorization?.startsWith('Basic ')));
  }
});

/**
 * The consent screen's data and answer, and the person's list of connected assistants. Mounted behind requireAuth + requireWorkspace:
 * only a signed-in member with a workspace can approve an assistant, from Dubly's own page (same-origin, like every cookie request).
 */
export const oauthApiRouter = Router();

oauthApiRouter.get('/requests/:id', async (req, res) => {
  const details = await describeAuthorization(req.params.id);
  if (!details) return res.status(404).json({ error: 'This sign-in request has expired or was already answered. Start connecting again from your AI app.', code: 'REQUEST_EXPIRED' });
  res.json({ ...details, account: { email: req.email }, workspace: { name: await getWorkspaceName(req.workspaceId!) } });
});

oauthApiRouter.post('/requests/:id/decision', validateBody(z.object({ allow: z.boolean() })), async (req, res) => {
  const redirectTo = await decideAuthorization(req.params.id, req.uid!, req.body.allow === true);
  if (!redirectTo) return res.status(410).json({ error: 'This sign-in request has expired or was already answered. Start connecting again from your AI app.', code: 'REQUEST_EXPIRED' });
  res.json({ redirectTo });
});

oauthApiRouter.get('/connections', async (req, res) => {
  res.json({ connections: await listConnections(req.uid!) });
});

oauthApiRouter.delete('/connections/:id', async (req, res) => {
  if (!(await revokeConnection(req.uid!, req.params.id))) return res.status(404).json({ error: 'Connection not found' });
  res.status(204).send();
});

import type { Request, Response } from 'express';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { Router } from '../lib/router';
import { MCP_SCOPE, mcpResourceUrl, protectedResourceMetadataUrl, publicOrigin, verifyAccessToken } from '../lib/oauth';
import { resolveMembership, WorkspaceAccessError } from '../lib/workspaces';
import { hit } from '../lib/rateLimit';
import { rateRules } from '../lib/limits';
import { addLogContext, log } from '../lib/log';
import { createDublyMcpServer, type McpCaller } from '../mcp/tools';

/**
 * Dubly's MCP endpoint (Streamable HTTP, stateless): what Claude, ChatGPT, Gemini CLI and other MCP clients call to dub videos
 * for a person (docs/MCP.md). Every request carries an OAuth access token (routes/oauth.ts); without a valid one the answer is a
 * 401 whose WWW-Authenticate header points the client at the discovery document, which is how clients start the sign-in.
 *
 * Each request gets its own MCP server instance acting as the token's member in their workspace, so nothing is kept between
 * requests and any process can answer any request. Both the 2026-07-28 protocol and the 2025 ones current clients speak are served.
 */
export const mcpRouter = Router();

const handler = createMcpHandler((ctx) => createDublyMcpServer(ctx.authInfo?.extra?.caller as McpCaller), {
  onerror: (err) => log.warn('mcp_request_rejected', { error: err.message }),
});

function challenge(res: Response, invalidToken: boolean): void {
  const params = [
    ...(invalidToken ? ['error="invalid_token"', 'error_description="The access token is invalid or has expired"'] : []),
    `resource_metadata="${protectedResourceMetadataUrl()}"`,
    `scope="${MCP_SCOPE}"`,
  ];
  res.setHeader('WWW-Authenticate', `Bearer ${params.join(', ')}`);
  res.setHeader('Cache-Control', 'no-store');
  res.status(401).json({
    error: invalidToken ? 'The access token is invalid or has expired. Connect the app to Dubly again.' : 'Connect this app to your Dubly account first.',
    code: 'UNAUTHENTICATED',
  });
}

// Set by Node or by the connection itself, not by the client's request.
const NOT_FORWARDED = new Set(['host', 'connection', 'keep-alive', 'transfer-encoding', 'content-length', 'upgrade', 'expect']);

// The request as the SDK's web-standard handler takes it. express.json has already read the body; it goes along as parsedBody.
function toWebRequest(req: Request, signal: AbortSignal): globalThis.Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || NOT_FORWARDED.has(name)) continue;
    for (const one of Array.isArray(value) ? value : [value]) headers.append(name, one);
  }
  const hasBody = req.method === 'POST';
  return new globalThis.Request(new URL(req.originalUrl, publicOrigin()), {
    method: req.method,
    headers,
    body: hasBody ? JSON.stringify(req.body ?? null) : undefined,
    signal,
  });
}

async function sendWebResponse(res: Response, response: globalThis.Response): Promise<void> {
  res.status(response.status);
  response.headers.forEach((value, name) => {
    if (name !== 'content-length' && name !== 'content-encoding') res.setHeader(name, value);
  });
  // An answer streamed as server-sent events must not wait in the compression buffer.
  res.setHeader('Cache-Control', 'no-store, no-transform');
  if (!response.body) {
    res.end();
    return;
  }
  const body = Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>);
  res.on('close', () => body.destroy());
  await new Promise<void>((resolve) => {
    body.on('end', resolve).on('error', () => resolve());
    body.pipe(res);
  });
}

async function serve(req: Request, res: Response): Promise<void> {
  const header = req.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
  if (!token) return challenge(res, false);
  const principal = await verifyAccessToken(token);
  if (!principal) return challenge(res, true);
  req.uid = principal.uid;
  addLogContext({ userId: principal.uid });

  // The same per-account ceiling as the app's own API, counted separately.
  const retryAfter = hit(`mcp:user:${principal.uid}`, rateRules.apiPerUser);
  if (retryAfter) {
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429).json({ error: 'Too many requests. Please slow down.', code: 'RATE_LIMITED', retryAfterSeconds: retryAfter });
    return;
  }

  let workspaceId: string;
  try {
    ({ workspaceId } = await resolveMembership(principal.uid, { emailVerified: principal.emailVerified }));
  } catch (err) {
    if (err instanceof WorkspaceAccessError) {
      res.status(403).json({ error: err.message, code: err.code });
      return;
    }
    throw err;
  }
  req.workspaceId = workspaceId;
  addLogContext({ workspaceId });

  const caller: McpCaller = { uid: principal.uid, workspaceId, clientName: principal.clientName };
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const response = await handler.fetch(toWebRequest(req, abort.signal), {
    authInfo: {
      token,
      clientId: principal.clientId,
      scopes: principal.scopes,
      expiresAt: Math.floor(principal.expiresAt.getTime() / 1000),
      resource: new URL(mcpResourceUrl()),
      extra: { caller },
    },
    parsedBody: req.method === 'POST' ? req.body : undefined,
  });
  await sendWebResponse(res, response);
}

mcpRouter.post('/', serve);
mcpRouter.get('/', serve);
mcpRouter.delete('/', serve);

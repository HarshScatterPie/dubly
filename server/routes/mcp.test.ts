import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';

// Translation is the one model call the autopilot makes outside a job; here it returns the line with the language appended.
vi.mock('../lib/modelRouter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/modelRouter')>();
  return {
    ...actual,
    routeTranslateSegments: vi.fn(async (lines: { id: string; text: string }[], code: string) => ({
      translations: Object.fromEntries(lines.map((l) => [l.id, `${l.text} [${code}]`])),
    })),
  };
});

import { createUser, mergeUsage, readProject, resetDatabase, startApi, writeProject, type TestApi, type TestUser } from '../test/helpers';
import { setTranscriptionPipelineForTests } from './projects';
import { setDubPipelineForTests, type PipelineResult } from './dub';
import { advanceAutopilot } from '../lib/autopilot';
import { currentUsagePeriod } from '../lib/projectRepo';

let api: TestApi;
beforeAll(async () => {
  api = await startApi();
});
afterAll(async () => {
  await api.close();
});
beforeEach(async () => {
  await resetDatabase();
});
afterEach(() => {
  setTranscriptionPipelineForTests(null);
  setDubPipelineForTests(null);
});

const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out; last value: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const raw = (path: string, init: RequestInit = {}) => fetch(`${api.baseUrl}${path}`, { redirect: 'manual', ...init });
const form = (fields: Record<string, string>) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields).toString(),
});

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

async function register(redirectUris = [CLAUDE_CALLBACK], extra: Record<string, unknown> = {}) {
  const res = await raw('/oauth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: redirectUris, token_endpoint_auth_method: 'none', ...extra }),
  });
  return { status: res.status, body: await res.json() };
}

async function resource(): Promise<string> {
  return (await (await raw('/.well-known/oauth-protected-resource/mcp')).json()).resource;
}

async function authorize(clientId: string, challenge: string, params: Record<string, string> = {}) {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: CLAUDE_CALLBACK,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'xyz',
    scope: 'dubly',
    resource: await resource(),
    ...params,
  });
  return raw(`/oauth/authorize?${query}`);
}

/** The whole sign-in an assistant goes through: register, authorize, consent as `user`, code for tokens. */
async function connect(user: TestUser) {
  const client = (await register()).body;
  const { verifier, challenge } = pkce();
  const location = (await authorize(client.client_id, challenge)).headers.get('location')!;
  const requestId = location.split('/connect/')[1];
  const decision = await api.call('POST', `/api/oauth/requests/${requestId}/decision`, { token: user.token, body: { allow: true } });
  const code = new URL(decision.body.redirectTo).searchParams.get('code')!;
  const tokens = await (await raw('/oauth/token', form({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK, client_id: client.client_id, resource: await resource() }))).json();
  return { client, tokens };
}

let rpcId = 1;
async function rpc(token: string, method: string, params: Record<string, unknown> = {}) {
  const res = await fetch(`${api.baseUrl}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18' },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }),
  });
  const text = await res.text();
  let message: any;
  if ((res.headers.get('content-type') || '').includes('text/event-stream')) {
    message = text
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => JSON.parse(l.slice(5)))
      .find((m) => 'result' in m || 'error' in m);
  } else {
    message = text ? JSON.parse(text) : undefined;
  }
  return { status: res.status, message, headers: res.headers };
}

async function tool(token: string, name: string, args: Record<string, unknown> = {}) {
  const { message } = await rpc(token, 'tools/call', { name, arguments: args });
  if (message.error) throw new Error(`${name}: ${JSON.stringify(message.error)}`);
  return message.result as { isError?: boolean; structuredContent: any; content: { text: string }[] };
}

const workspaceOf = async (user: TestUser) => (await api.call('GET', '/api/workspace', { token: user.token })).body.id as string;

describe('MCP discovery', () => {
  it('answers an unauthenticated call with a 401 that points to the metadata', async () => {
    const res = await raw('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(401);
    const header = res.headers.get('www-authenticate')!;
    expect(header).toMatch(/^Bearer /);
    expect(header).toContain('resource_metadata="');
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(header)![1];
    expect(metadataUrl.endsWith('/.well-known/oauth-protected-resource/mcp')).toBe(true);
    expect(res.headers.get('access-control-expose-headers')).toContain('WWW-Authenticate');
  });

  it('publishes protected-resource and authorization-server metadata', async () => {
    const prm = await (await raw('/.well-known/oauth-protected-resource')).json();
    expect(prm.resource.endsWith('/mcp')).toBe(true);
    const issuer = prm.authorization_servers[0];
    const as = await (await raw('/.well-known/oauth-authorization-server')).json();
    expect(as.issuer).toBe(issuer);
    expect(as.code_challenge_methods_supported).toEqual(['S256']);
    expect(as.token_endpoint_auth_methods_supported).toContain('none');
    expect(as.registration_endpoint).toBe(`${issuer}/oauth/register`);
    // Any other well-known path is a JSON 404, never the app's HTML page.
    const other = await raw('/.well-known/openid-configuration');
    expect(other.status).toBe(404);
    expect(other.headers.get('content-type')).toContain('application/json');
  });
});

describe('OAuth for AI assistants', () => {
  it('connects an assistant end to end, rotates refresh tokens and lists the connection', async () => {
    const user = await createUser('teacher@school.test');
    const { client, tokens } = await connect(user);
    expect(tokens.token_type).toBe('Bearer');
    expect(tokens.access_token).toMatch(/^dubly_at_/);
    expect(tokens.refresh_token).toMatch(/^dubly_rt_/);
    expect(tokens.scope).toContain('dubly');

    const init = await rpc(tokens.access_token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    expect(init.status).toBe(200);
    expect(init.message.result.serverInfo.name).toBe('dubly');

    const refreshed = await (await raw('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id }))).json();
    expect(refreshed.access_token).toMatch(/^dubly_at_/);
    expect(refreshed.refresh_token).not.toBe(tokens.refresh_token);
    // The spent refresh token no longer works (inside the retry grace it is refused without ending the connection).
    const again = await raw('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id }));
    expect(again.status).toBe(400);
    expect((await again.json()).error).toBe('invalid_grant');
    expect((await rpc(refreshed.access_token, 'tools/list')).status).toBe(200);

    const list = await api.call('GET', '/api/oauth/connections', { token: user.token });
    expect(list.body.connections).toHaveLength(1);
    expect(list.body.connections[0]).toMatchObject({ clientName: 'Claude', redirectTo: 'claude.ai' });

    // Disconnecting from Settings ends it at once.
    expect((await api.call('DELETE', `/api/oauth/connections/${list.body.connections[0].id}`, { token: user.token })).status).toBe(204);
    expect((await rpc(refreshed.access_token, 'tools/list')).status).toBe(401);
    const dead = await raw('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: refreshed.refresh_token, client_id: client.client_id }));
    expect((await dead.json()).error).toBe('invalid_grant');
  });

  it('refuses a wrong PKCE verifier, a reused code, and a code from another app', async () => {
    const user = await createUser('teacher@school.test');
    const client = (await register()).body;
    const other = (await register()).body;
    const { verifier, challenge } = pkce();
    const requestId = (await authorize(client.client_id, challenge)).headers.get('location')!.split('/connect/')[1];
    const decision = await api.call('POST', `/api/oauth/requests/${requestId}/decision`, { token: user.token, body: { allow: true } });
    const code = new URL(decision.body.redirectTo).searchParams.get('code')!;
    expect(new URL(decision.body.redirectTo).searchParams.get('state')).toBe('xyz');

    const exchange = (fields: Record<string, string>) => raw('/oauth/token', form({ grant_type: 'authorization_code', code, redirect_uri: CLAUDE_CALLBACK, ...fields }));
    expect((await (await exchange({ client_id: other.client_id, code_verifier: verifier })).json()).error).toBe('invalid_grant');
    // The failed attempt used the code up: a code is good once, whatever happens.
    expect((await (await exchange({ client_id: client.client_id, code_verifier: verifier })).json()).error).toBe('invalid_grant');

    const second = pkce();
    const requestId2 = (await authorize(client.client_id, second.challenge)).headers.get('location')!.split('/connect/')[1];
    const code2 = new URL((await api.call('POST', `/api/oauth/requests/${requestId2}/decision`, { token: user.token, body: { allow: true } })).body.redirectTo).searchParams.get('code')!;
    const wrongVerifier = await raw('/oauth/token', form({ grant_type: 'authorization_code', code: code2, redirect_uri: CLAUDE_CALLBACK, client_id: client.client_id, code_verifier: pkce().verifier }));
    expect((await wrongVerifier.json()).error).toBe('invalid_grant');
  });

  it('checks the request before showing consent', async () => {
    const client = (await register()).body;
    const { challenge } = pkce();
    // An address the app never registered: nothing is sent there; the person sees a page.
    const strange = await authorize(client.client_id, challenge, { redirect_uri: 'https://evil.example/cb' });
    expect(strange.status).toBe(400);
    expect(strange.headers.get('content-type')).toContain('text/html');
    // PKCE is required, and only S256.
    const plain = await authorize(client.client_id, challenge, { code_challenge_method: 'plain' });
    expect(plain.status).toBe(302);
    const sent = new URL(plain.headers.get('location')!);
    expect(sent.origin + sent.pathname).toBe(CLAUDE_CALLBACK);
    expect(sent.searchParams.get('error')).toBe('invalid_request');
    expect(sent.searchParams.get('state')).toBe('xyz');
    // A token for some other resource is not handed out.
    const elsewhere = await authorize(client.client_id, challenge, { resource: 'https://other.example/mcp' });
    expect(new URL(elsewhere.headers.get('location')!).searchParams.get('error')).toBe('invalid_target');
    expect((await authorize('dc_unknown', challenge)).status).toBe(400);
  });

  it('sends access_denied when the person declines, and each consent screen answers once', async () => {
    const user = await createUser('teacher@school.test');
    const client = (await register()).body;
    const requestId = (await authorize(client.client_id, pkce().challenge)).headers.get('location')!.split('/connect/')[1];
    const details = await api.call('GET', `/api/oauth/requests/${requestId}`, { token: user.token });
    expect(details.body).toMatchObject({ clientName: 'Claude', redirectTo: 'claude.ai', redirectKind: 'web', account: { email: 'teacher@school.test' } });
    const denied = await api.call('POST', `/api/oauth/requests/${requestId}/decision`, { token: user.token, body: { allow: false } });
    expect(new URL(denied.body.redirectTo).searchParams.get('error')).toBe('access_denied');
    expect((await api.call('POST', `/api/oauth/requests/${requestId}/decision`, { token: user.token, body: { allow: true } })).status).toBe(410);
  });

  it('accepts a loopback redirect on any port and refuses plain http elsewhere', async () => {
    expect((await register(['http://example.com/cb'])).body.error).toBe('invalid_redirect_uri');
    const cli = (await register(['http://127.0.0.1/callback'])).body;
    const res = await authorize(cli.client_id, pkce().challenge, { redirect_uri: 'http://127.0.0.1:54321/callback' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('/connect/');
    const wrongHost = await authorize(cli.client_id, pkce().challenge, { redirect_uri: 'http://localhost:54321/callback' });
    expect(wrongHost.status).toBe(400);
  });

  it('requires the secret of an app that registered as confidential', async () => {
    const reg = await register([CLAUDE_CALLBACK], { token_endpoint_auth_method: 'client_secret_post' });
    expect(reg.body.client_secret).toBeTruthy();
    const res = await raw('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: 'dubly_rt_x', client_id: reg.body.client_id, client_secret: 'wrong' }));
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe('invalid_client');
  });

  it('ends every connection when the account signs out everywhere', async () => {
    const user = await createUser('teacher@school.test');
    const { client, tokens } = await connect(user);
    expect((await api.call('POST', '/api/profile/sign-out-everywhere', { token: user.token })).status).toBe(204);
    const after = await rpc(tokens.access_token, 'tools/list');
    expect(after.status).toBe(401);
    expect(after.headers.get('www-authenticate')).toContain('invalid_token');
    const refresh = await raw('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id }));
    expect((await refresh.json()).error).toBe('invalid_grant');
  });
});

describe('MCP tools', () => {
  it('lists the tools with their hints', async () => {
    const user = await createUser('teacher@school.test');
    const { tokens } = await connect(user);
    const { message } = await rpc(tokens.access_token, 'tools/list');
    const names = message.result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual(['cancel_dub', 'dub_video', 'edit_lines', 'get_dub_status', 'get_lines', 'get_usage', 'list_dubs', 'list_languages', 'list_voices', 'share_dub']);
    const status = message.result.tools.find((t: { name: string }) => t.name === 'get_dub_status');
    expect(status.annotations.readOnlyHint).toBe(true);
    expect(status.inputSchema.properties.project_id).toBeTruthy();
  });

  it('answers languages, voices and minutes for the workspace plan', async () => {
    const user = await createUser('teacher@school.test');
    const { tokens } = await connect(user);
    const languages = await tool(tokens.access_token, 'list_languages');
    expect(languages.structuredContent.languages.some((l: { code: string }) => l.code === 'hi')).toBe(true);
    const voices = await tool(tokens.access_token, 'list_voices', { gender: 'female' });
    expect(voices.structuredContent.voices.every((v: { gender: string }) => v.gender === 'female')).toBe(true);
    const usage = await tool(tokens.access_token, 'get_usage');
    expect(usage.structuredContent).toMatchObject({ minutes_used: 0, minutes_left: usage.structuredContent.minutes_limit });
  });

  it('refuses unknown languages and an empty allowance before creating anything', async () => {
    const user = await createUser('teacher@school.test');
    const { tokens } = await connect(user);
    const unknown = await tool(tokens.access_token, 'dub_video', { target_languages: ['Klingon'] });
    expect(unknown.isError).toBe(true);
    expect(unknown.structuredContent.error.code).toBe('UNKNOWN_LANGUAGE');
    const workspaceId = await workspaceOf(user);
    await mergeUsage(workspaceId, { minutesDubbed: 50, usagePeriod: currentUsagePeriod() });
    const broke = await tool(tokens.access_token, 'dub_video', { target_languages: ['hi'] });
    expect(broke.structuredContent.error.code).toBe('QUOTA_EXCEEDED');
    expect((await tool(tokens.access_token, 'list_dubs')).structuredContent.projects).toHaveLength(0);
  });

  it('carries a dub from upload to finished video on its own', async () => {
    const user = await createUser('teacher@school.test');
    const { tokens } = await connect(user);
    const workspaceId = await workspaceOf(user);

    const started = await tool(tokens.access_token, 'dub_video', { target_languages: ['Hindi', 'ta'], title: 'Lesson 1' });
    const projectId = started.structuredContent.project_id as string;
    expect(started.structuredContent.stage).toBe('awaiting_upload');
    expect(started.structuredContent.upload_url.endsWith(`/upload/${projectId}`)).toBe(true);
    expect(started.structuredContent.languages.map((l: { code: string }) => l.code)).toEqual(['hi', 'ta']);

    const waiting = await tool(tokens.access_token, 'get_dub_status', { project_id: projectId, wait_seconds: 0 });
    expect(waiting.structuredContent.stage).toBe('awaiting_upload');

    setTranscriptionPipelineForTests(async () => ({
      projectPatch: {
        transcriptSegments: [{ id: 'seg-1', startTime: 0, endTime: 3, text: 'Welcome to the lesson', speaker: 'Speaker 1', wordsCount: 4, confidence: 0.98 }],
        sourceLanguage: 'en',
        wordsCount: 4,
        speakersCount: 1,
        speakerProfiles: { 'Speaker 1': { gender: 'female' } },
        currentStep: 'understand',
        progressPercent: 0,
        currentProcessingMessage: '',
      },
      result: { detectedLanguage: 'English', removedSegments: 0, sanitizeNote: '' },
    }));
    const rendered: string[][] = [];
    setDubPipelineForTests(async (job): Promise<PipelineResult> => {
      rendered.push(job.languages);
      return {
        completed: job.languages,
        wordsCount: 4,
        fileSizeMb: 1,
        projectPatch: {
          status: 'completed',
          progressPercent: 100,
          currentStep: 'export',
          languageOutputs: Object.fromEntries(
            job.languages.map((code) => [code, { languageCode: code, status: 'completed', progressPercent: 100, finalDubbedVideoStoragePath: `workspaces/${workspaceId}/projects/${projectId}/dubbed_${code}.mp4` }])
          ) as PipelineResult['projectPatch']['languageOutputs'],
        },
      };
    });

    // The upload itself is covered elsewhere; here the video simply arrives, and the upload hook's call is made by hand.
    await writeProject(workspaceId, projectId, { videoStoragePath: `workspaces/${workspaceId}/projects/${projectId}/source.mp4`, videoDuration: 60 });
    await advanceAutopilot(workspaceId, projectId);

    const done = await waitFor(
      async () => (await tool(tokens.access_token, 'get_dub_status', { project_id: projectId, wait_seconds: 0 })).structuredContent,
      (s) => s.stage === 'done' || s.stage === 'failed'
    );
    expect(done.stage).toBe('done');
    expect(done.minutes_charged).toBe(2);
    expect(done.languages.map((l: { status: string }) => l.status)).toEqual(['completed', 'completed']);
    expect(done.languages[0].video_url).toMatch(/\/api\/media\//);
    expect(rendered).toEqual([['hi', 'ta']]);

    const stored = (await readProject(workspaceId, projectId))!;
    // A voice of the speaker's gender for each language, as the studio would pick.
    expect(Object.keys(stored.languageVoiceMap ?? {}).sort()).toEqual(['hi', 'ta']);
    expect(stored.autopilot).toMatchObject({ open: false, stage: 'done' });

    const lines = await tool(tokens.access_token, 'get_lines', { project_id: projectId, language: 'hi' });
    expect(lines.structuredContent.lines[0]).toMatchObject({ line_id: 'seg-1', original: 'Welcome to the lesson', translation: 'Welcome to the lesson [hi]' });
    const edited = await tool(tokens.access_token, 'edit_lines', { project_id: projectId, language: 'hi', edits: [{ line_id: 'seg-1', text: 'पाठ में आपका स्वागत है' }], rerender: false });
    expect(edited.structuredContent.saved).toBe(1);
    const after = await tool(tokens.access_token, 'get_lines', { project_id: projectId, language: 'hi' });
    expect(after.structuredContent.lines[0]).toMatchObject({ translation: 'पाठ में आपका स्वागत है', edited: true });

    // Another workspace's assistant cannot see it.
    const stranger = await createUser('other@school.test');
    const theirs = await connect(stranger);
    const peek = await tool(theirs.tokens.access_token, 'get_dub_status', { project_id: projectId, wait_seconds: 0 });
    expect(peek.isError).toBe(true);
  });

  it('stops before analysis when the minutes cannot cover every language', async () => {
    const user = await createUser('teacher@school.test');
    const { tokens } = await connect(user);
    const workspaceId = await workspaceOf(user);
    const started = await tool(tokens.access_token, 'dub_video', { target_languages: ['hi', 'ta', 'te'] });
    const projectId = started.structuredContent.project_id;
    let analyzed = false;
    setTranscriptionPipelineForTests(async () => {
      analyzed = true;
      throw new Error('should not run');
    });
    // 20 minutes in three languages is 60 minutes; Starter has 50.
    await writeProject(workspaceId, projectId, { videoStoragePath: `workspaces/${workspaceId}/projects/${projectId}/source.mp4`, videoDuration: 20 * 60 });
    await advanceAutopilot(workspaceId, projectId);
    const status = (await tool(tokens.access_token, 'get_dub_status', { project_id: projectId, wait_seconds: 0 })).structuredContent;
    expect(status.stage).toBe('failed');
    expect(status.error.code).toBe('QUOTA_EXCEEDED');
    expect(status.error.message).toContain('60 min');
    expect(analyzed).toBe(false);
  });

  it('cancels a dub that is waiting for its video', async () => {
    const user = await createUser('teacher@school.test');
    const { tokens } = await connect(user);
    const projectId = (await tool(tokens.access_token, 'dub_video', { target_languages: ['hi'] })).structuredContent.project_id;
    const cancelled = await tool(tokens.access_token, 'cancel_dub', { project_id: projectId });
    expect(cancelled.structuredContent.cancelled).toBe(true);
    expect((await tool(tokens.access_token, 'get_dub_status', { project_id: projectId, wait_seconds: 0 })).structuredContent.stage).toBe('cancelled');
  });

  it('refuses a link to a private address', async () => {
    const user = await createUser('teacher@school.test');
    const { tokens } = await connect(user);
    const res = await tool(tokens.access_token, 'dub_video', { target_languages: ['hi'], video_url: 'https://127.0.0.1/video.mp4' });
    expect(res.isError).toBe(true);
    expect(res.structuredContent.error.code).toBe('URL_NOT_ALLOWED');
  });
});

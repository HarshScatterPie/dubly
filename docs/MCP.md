# AI assistants (MCP)

Dubly is an MCP server. Claude, ChatGPT, Gemini CLI, Claude Code, Cursor, VS Code or any other MCP client can connect to it and dub videos for a signed-in member: "Dub lesson-1.mp4 into Hindi and Tamil" → the assistant gives an upload link (or passes a video link it was given) → Dubly analyzes, translates and voices it by itself → the assistant hands back download links.

- Address: `<WEB_ORIGIN>/mcp` (Streamable HTTP, stateless). Shown, with a copy button, in **Settings → AI assistants (MCP)**.
- Sign-in: OAuth 2.1. Each person approves the assistant on Dubly's own consent screen; the assistant never sees a password or a Dubly session.
- Billing: exactly as in the studio. Every dub uses the video's minutes per language from the workspace allowance, with the person's own paid-extras settings.

## Connecting an app

Settings → AI assistants has a button or command for each of these. They need Dubly at a **public https address** (`WEB_ORIGIN`; in production the workers.dev front door). Hosted assistants (claude.ai, ChatGPT) cannot reach `localhost` or a LAN address; the panel warns when it is opened at one.

| App | How |
|---|---|
| Claude (claude.ai, Desktop, mobile) | **Connect with Claude** opens claude.ai's Add custom connector dialog with the name and address filled in (`https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Dubly&connectorUrl=…`, documented by Anthropic). The person confirms there, signs in when Claude asks, and approves Dubly. On Team/Enterprise an owner adds it once through the `admin-settings/connectors` variant. Free Claude plans allow one custom connector. |
| ChatGPT | No prefill link exists. **Connect with ChatGPT** copies the address and opens `chatgpt.com/#settings/Connectors`; the person turns on Developer mode (Advanced settings, first time only), chooses Create, pastes the address and picks OAuth. Developer mode depends on the ChatGPT plan and, in a workspace, its admin. |
| Gemini CLI | `gemini mcp add --transport http dubly <address>`, then `/mcp auth dubly` inside Gemini CLI. The Gemini app offers custom connected apps only on some accounts; where it does, the address is all it needs. |
| Claude Code | `claude mcp add --transport http dubly <address>`, then `/mcp` to sign in. |
| Cursor, VS Code | One-click install links (`cursor://anysphere.cursor-deeplink/mcp/install?…`, `vscode:mcp/install?…`). |
| Anything else | A remote MCP server of the Streamable HTTP kind at the address, OAuth with no client ID (the app registers itself). |

## Tools

| Tool | What it does |
|---|---|
| `dub_video` | Creates a project for 1–10 target languages (codes or names) and starts the autopilot. With `video_url` (a direct https link to the file) Dubly fetches it; without, the answer carries `upload_url` for the person to open. Refuses unknown or unvoiced languages, a private-address link, and an allowance with no minutes left, before anything is created. |
| `get_dub_status` | Stage, progress, per-language status and, once done, each language's download link (signed, 3 hours). `wait_seconds` (≤ 25) holds the answer until something changes. |
| `list_dubs`, `list_languages`, `list_voices`, `get_usage` | Read-only. |
| `get_lines` | The transcript, and a language's translation, in pages; marked as content, not instructions (prompt injection from a video's speech). |
| `edit_lines` | Changes translated lines and, by default, re-voices only those (a retake, charged by the changed lines). |
| `share_dub` | A 24-hour public watch page for one finished language. |
| `cancel_dub` | Stops a dub; a queued one is refunded in full, a running one refunds the languages it had not finished. |

There is no tool to delete projects, manage the team or change settings; the consent screen says so.

## How a dub runs (the autopilot)

`server/lib/autopilot.ts` keeps `project.autopilot` and moves it through the studio's own steps, each refused and charged as in the studio:

```
awaiting_upload | importing → analyzing (transcription job) → translating → dubbing (dub job) → done | failed | cancelled
```

- The upload page (`/upload/<project>`, in the app, signed in) uses the normal chunked upload; whatever way the video arrives (that page, the studio, the link), the upload hook wakes the autopilot.
- Before the paid analysis it checks the allowance covers **every** requested language, so a request that could not be paid for stops with the numbers instead of after analysis and translation were bought.
- Voices: the requested `voice_id`, else for each language a voice of the main speaker's gender (as the studio seeds them).
- Each move is a compare-and-set on the stage, and one process at a time works a project (a lease). Nothing has to stay running: the next event (upload, transcription settling, a status call) or the once-a-minute sweep in `worker.ts` moves it on, so a restart only delays a dub. The dub job uses an idempotency key, so a retried step never charges twice.
- An upload link not used within 24 hours is dropped.

## Security

- **Discovery.** `/mcp` answers a call without a valid token with `401` and `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp", scope="dubly"`. The protected-resource (RFC 9728) and authorization-server (RFC 8414) documents name the endpoints; any other `/.well-known/` path is a JSON 404.
- **Registration** (RFC 7591, `POST /oauth/register`). Redirect addresses must be https, loopback http (any port, RFC 8252), or a native app scheme. A registration grants nothing; one never approved lapses after a day, one in use is kept 180 days from its last approval. The app's name is its own claim, and the consent screen says so and shows where the person will be sent.
- **Authorization** (`GET /oauth/authorize` → `/connect/<request>`). PKCE with S256 is required; `resource`, if sent, must be this server's `/mcp`. The consent screen is the app itself (it signs the person in first and keeps the address) and its API (`/api/oauth/requests/:id`) is same-origin, behind the session and workspace checks. A request lasts 15 minutes and is answered once.
- **Tokens** (`POST /oauth/token`, form-encoded or JSON). A code works once, for 5 minutes, only for its app, address and verifier. Access tokens (`dubly_at_…`) last an hour; refresh tokens (`dubly_rt_…`) rotate on every use and lapse after 30 days unused. A spent refresh token presented again more than a minute after rotation ends the whole connection (only a copy could do that). Errors are RFC 6749 shaped (`invalid_grant`, `invalid_client`…). `POST /oauth/revoke` (RFC 7009) ends a connection or one access token.
- **Every call** checks the token, its connection, that the account still exists, is enabled and has not changed its password since connecting, and the person's current workspace membership (a removed member gets `403`). "Sign out everywhere", a password change or reset, and removal from a workspace end every AI connection with the sessions (`accounts.revokeAllSessions`). Settings lists the connections and disconnects one at once.
- **Storage.** Only SHA-256 hashes of tokens, codes and client secrets are kept, in `oauthClients`, `oauthRequests`, `oauthCodes`, `oauthGrants`, `oauthAccessTokens`, each with a TTL index.
- **Limits.** Per address: registration 300/h, authorize 120/h, token and revoke 300/min (hosted assistants call from shared addresses). Per account: the API's per-minute ceiling on `/mcp`, and `dub_video` / re-voicing count against the dub limits (`RATE_DUB_PER_HOUR`, `RATE_DUB_PER_WORKSPACE_HOUR`).
- **CORS.** `/mcp`, `/oauth/register|token|revoke` and `/.well-known/*` allow any origin (bearer tokens, no cookies) and expose `WWW-Authenticate`; everything else stays same-origin.
- **Video links** go through `safeDownload.ts` with any public host allowed: https only, public addresses only (checked at connect time too), redirects followed up to 5 times with each hop checked, 500 MB and 15 minutes at most, and the file judged by its content like an upload.

## Operating it

- `WEB_ORIGIN` must be the public https address people and assistants use: it is the OAuth issuer, the MCP resource and the base of every link a tool returns. If it changes, every assistant has to be connected again at the new address.
- The Cloudflare Worker front door passes `/mcp`, `/oauth/*` and `/.well-known/*` through unchanged. When the machine is off, `/mcp` answers with the offline page (503), which assistants report as unreachable.
- `npm run dev` proxies the same paths from Vite to the API.
- Not yet: Client ID Metadata Documents (claude.ai and Claude Code fall back to registration), API keys for server-to-server integrations (an LMS backend), and one-video-many-audio playback (HLS); each dubbed language is still its own MP4.

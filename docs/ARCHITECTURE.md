# Architecture

## Overview

```
Browser (React SPA)
  │  session cookie (httpOnly) on every /api call; long-polls project/job state during long work
  ▼
Dubly server: N Node processes on each machine (server/index.ts → primary.ts → worker.ts → app.ts)
  ├─ Request pipeline: request id + access log → security headers → CORS → JSON (2 MB)
  │                    → requireAuth (token, revocation, per-user rate) → requireWorkspace (tenant)
  │                    → route (rate limits, zod validation) → error normalizer
  ├─ Jobs: dubs and transcriptions run in-process as persisted jobs (server/lib/jobs.ts)
  │     admission: dubs wait in MongoDB, any process with room takes the oldest (2 per workspace across all processes);
  │     heavy-work slots per process for transcription/captions; budgets follow the machine's cores
  ├─ MongoDB (replica set)  users, sessions, workspaces, projects (+ projectSegments), jobs, invites, shares …
  ├─ GridFS (same database) workspaces/{ws}/projects/{id}/…  (media, served by /api/media from short-lived signed URLs, with Range)
  ├─ Vertex AI Gemini        speech-to-text, translation, line condensing
  ├─ Google Cloud TTS        synthesis (TTS cache on local disk)
  ├─ ffmpeg / ffprobe        probing, audio extraction, stitching, muxing, captions
  └─ Optional Python helpers (server/lipsync venv): CTC alignment, lip-sync, separation, local cloning
```

Any process can take any request. What must hold across all of them lives in MongoDB, and what stays in memory is either a cache that is cleared everywhere when its record changes, or a limit on this machine's own CPU (see "Scaling" below).

## Tenancy

A **workspace** owns projects and the monthly minute allowance. Its **plan** (`workspaces.plan`, defined in the `plans` collection) sets the allowance and what the workspace may use. **Free**, where every new workspace starts (`NEW_WORKSPACE_PLAN`), gives 5 min in total that never refresh (its usage period is `lifetime`), no paid extras and no teammates; more comes through a quota request from the Usage page (`POST /api/usage/quota-request`, stored in `quotaRequests` and emailed to the team), after which an operator moves the workspace with `server/scripts/set_plan.ts`. **Starter** (also any workspace with no plan recorded, i.e. every one made before Free) gives 50 min a month, no paid extras and no teammates. **Enterprise** gives 120 min, paid extras and invitations. Each paid extra a user switches on makes every dubbed minute use more of the allowance (Enterprise: AI review +0.25, premium voices +0.5, pace re-takes +0.25). The rate is fixed when the dub is charged and stored on the job; refunds use the same rate (`server/lib/plans.ts`, `src/lib/planMath.ts`). Each user belongs to exactly one workspace at a time, as `admin` or `editor`, recorded in `memberships` (by uid).
- On a user's first request after confirming their email, they get a personal workspace.
- Teams form by **invitation**: an admin creates a link, and the invitee accepts it while signed in with the invited email (`server/lib/workspaces.ts`).
- Every project read and write filters on the project id **and** `workspaceId`. The workspace ID always comes from the server-side membership lookup, never from the client.

## Long-running work: jobs

`server/lib/jobs.ts` models every dub and transcription as a **job** document (`jobs`, by job id):

| Concern | How |
|---|---|
| One operation per project | `project.activeJobId`. Starting a job checks it in the same transaction that creates the job, so a double click or a second teammate gets `409` |
| Double charging | A dub's minutes are reserved in that same transaction. `Idempotency-Key` replays return the original job |
| Only the owner writes | Every progress or result write goes through `writeProjectForJob`, which checks `activeJobId` in the same transaction |
| Crash / restart | The runner updates a heartbeat every 15 s. `reconcileStaleJobs` (at startup and every 60 s) fails jobs whose heartbeat is 90 s stale and refunds their minutes, but **re-queues** dubs that hadn't started yet |
| Exactly-once refunds | `settleJob` records the outcome, refunds and releases the project in one transaction, and only once (`settled`) |
| Cancellation / timeout | `cancelRequested` is checked inside every progress write. Transcriptions also arm a timeout (45 min) |
| Graceful shutdown | SIGTERM: stop accepting work, release queued dubs, wait 25 s for running ones, then settle the rest as interrupted |

Job lifecycle: `queued → running → completed | partially_completed | failed | cancelled`. Transcriptions skip `queued`.

Dub runs go through an in-process admission queue (`server/lib/dubQueue.ts`): at most 2 per workspace and 4 per server, first come first served. Transcriptions and caption renders share 3 "heavy work" slots (`server/lib/heavyWork.ts`). A request waits up to 10 minutes for a slot, then gets `503 SERVER_BUSY`.

### Dub pipeline (per job)
Download the source → optional background separation (Demucs stems cached in the project's storage, so retakes and added languages reuse them) → measure where each original line's speech really starts and stops (on the vocals stem when there is one) → for each language: TTS every line (condensing lines that don't fit their slot) → place each take on the speaker's measured onset (`dubMix.planPlacements`; fitted to the mouth when a face is on screen or lip-sync is on) → render the voice-only track, sample-accurate with click-free fades → mix it in stereo over the background bed, ducked by smooth gain ramps, at the original speaker's level → loudness-match → mux (web-ready MP4, source audio/picture offset corrected, non-H.264 re-encoded) → optional lip-sync driven by the voice-only track → add a switchable captions track → check ownership → upload the outputs → progress written after each language → settle: bill the languages that rendered and refund the rest.

Each rendered line records where the dub actually speaks it (`dubStartTime`/`dubEndTime`); the live player, SRT/VTT, the share page and burned-in captions all time captions from these through one shared module (`src/lib/captionCues.ts`). Each language records a `renderReport` (timing match, lip-sync outcome, background mode) for the export screen.

**Faces and lip-sync.** On upload, `faceScan.ts` samples a dozen frames with the same SCRFD detector lip-sync uses and stores `project.faceScan`; the studio offers lip-sync when a speaker is on screen. `lipsync/dubly_lipsync.py` streams frames through ffmpeg at a constant frame rate (variable-rate phone video used to drift), tracks one face, re-animates only the mouth through a feathered mask, and passes frames without speech or without a face through untouched. Both scripts need only numpy, OpenCV and onnxruntime.

**Captions.** Burned-in captions render through libass, which finds fonts only via fontconfig; `fonts.ts` writes a config pointing at the host's fonts, because the static ffmpeg builds ship without one. Hosts need fonts for every script dubbed into (the Docker image and VM installer add Noto). Captioned exports render in the background and the client polls, so long videos never hit a proxy timeout.

Every built-in voice is one of 30 personas on one of three **voice engines** (`src/lib/voiceEngines.ts`), 90 voices in all: **Gemini 3.8 Flash-Lite** (`GEMINI_TTS_LITE_MODEL`), **Gemini 3.8 Flash** (`GEMINI_TTS_FLASH_MODEL`) and **Chirp 3 HD**. Gemini-TTS and Chirp3-HD share the voice names, so a persona sounds the same on each. A plan lists its engines (`Plan.voiceEngines`): Starter has Flash-Lite only, Enterprise all three. Voices on other engines are shown locked, and the server voices any request for one as the same persona on an allowed engine (`voiceForPlan`, applied in `modelRouter.routeSynthesizeSpeech`), so the plan holds for dubs, previews and text-to-voice alike.

**What the server offers (`TTS_ENGINE`).** The plans list Gemini 3.8 engines, and `plans.withOfferedEngines` turns each one into the closest engine this server offers:

- `cloud`, the default for now, offers only Google Cloud TTS voices and needs no Gemini API key. Each Gemini 3.8 engine becomes **Gemini 2.5 Flash** (`GEMINI_TTS_CLOUD_MODEL`, a fourth engine with its own 30 voices), and Chirp 3 HD stays an Enterprise voice. A saved Gemini 3.8 voice is voiced as the same persona on Gemini 2.5 Flash (`voiceForPlan` keeps a Gemini voice on a Gemini engine). Cloud TTS refuses most dialects' locales for Gemini voices, so those lines are read under the related language's locale, such as Bhojpuri under Hindi (`cloudGeminiLocale`). The default Vertex AI quota for `gemini-2.5-flash-tts` is about 10 requests a minute, and past it lines fall back to Chirp 3 HD, so production needs a raised quota.
- `chirp` offers only Chirp 3 HD, so every plan's engines become `['chirp']`.
- `gemini` offers the Gemini 3.8 engines as the plans list them. It needs a paid `GEMINI_API_KEY`.

Pickers list only the offered engines, and lock the ones outside the plan (`listedEngines`). Premium voices are tried only ahead of a Gemini 3.8 voice, and natural-timing re-takes change only Gemini voices, so neither is offered nor charged where it would do nothing. Odia has no Chirp 3 HD voice at all. Its lines are voiced only by Gemini, and when Gemini is out of quota the line goes back to the router's retry instead of failing on Chirp. Santali has no Cloud TTS voice of either kind. A language no offered voice speaks is not offered as a target, and a dub, retake or text-to-voice request for it is refused with `LANGUAGE_NOT_VOICED` (`languageVoiced`).

Gemini voices get a style prompt: the project's emotion plus the line's `delivery`, which transcription hears in the original. Gemini 3.8 is not on Cloud TTS yet, so it is called through the Gemini API (`geminiSpeech.ts`): with `GEMINI_API_KEY`, the Developer API's Interactions endpoint, the direction as a `speech_metadata` annotation; otherwise Vertex AI's `generateContent`, the direction as notes above the transcript. Vertex lists the 3.8 TTS models but did not serve them on 2026-09-29, so production sets `GEMINI_API_KEY`. The model detects the language from the text, which is how every Indian language and dialect is spoken. The route for a line (`googleTtsClient.ttsRouteFor`) only ever uses engines the plan has: a Flash voice falls back to Flash-Lite, then Chirp3-HD; a Flash-Lite voice to Chirp3-HD; a Chirp 3 HD voice is voiced by Gemini 3.8 Flash where Chirp3-HD has no voice for the language (most dialects). Chirp3-HD is **every plan's safety net**: a line Gemini cannot voice (out of quota, unreachable, refused) is voiced by the same persona on Chirp3-HD rather than failing the dub; the plan only decides which voices can be picked. For a language Chirp3-HD does not speak, the fallback reads it with its related language's voice (`baseCode`: Hindi for Bhojpuri, Bengali for Assamese, Urdu for Sindhi); Odia and Santali have none, so they rely on Gemini. Users who turn on **premium voices** get `GEMINI_TTS_PREMIUM_MODEL` (`gemini-3.1-flash-tts-preview`, on Cloud TTS) first on Gemini voices. A model that is out of quota, refuses a language or has been withdrawn is skipped for a while. A take made with the premium model is never served from cache to a user without it. Bengali is sent to the Cloud TTS Gemini model as `bn-BD`, because it refuses `bn-IN`. The workspace glossary swaps in pronunciations for the spoken text only.

**Languages.** 45 languages, 35 of them Indian: all 22 scheduled languages, the Hindi-belt and regional languages (Bhojpuri, Haryanvi, Rajasthani, Awadhi, Magahi, Chhattisgarhi, Bundeli, Garhwali, Kumaoni, Tulu, Mizo), Hinglish and Indian English. Each has a script rule for translation (`languageMeta.ts`); a dialect's `baseCode` names the related language whose word-timing model it borrows.

What makes a line sound performed rather than read:
- **Performance tags.** Transcription marks laughs and sighs it hears (`TranscriptSegment.performance`), and translation keeps them in place and may not invent any (`src/lib/performanceTags.ts`). Gemini-TTS performs `[laughing]`, `[sigh]`, `[whispering]`, `[short pause]` and the other allowed tags; editors can insert them too. For Gemini 3.8, sighs and pauses become its inline `<sigh>`/`<pause>` tags and the rest become delivery direction, so no tag is read aloud. Chirp3-HD, captions and SRT/VTT get the plain words.
- **Speakers.** Transcription also hears each speaker's gender and age (`project.speakerProfiles`). Translation uses them for gendered grammar and a consistent formal or informal "you". Casting gives each speaker a distinct voice of their own gender (`speakerProfiles.ts`), and the studio seeds each language's voice from the main speaker's gender.
- **Paid extras** are Settings toggles, **off by default**, because each adds to the provider bill: `aiReview`, `premiumVoices` and `paceRetakes`. The user who starts a dub decides for that dub.
- **Pace first** (preference `paceRetakes`). A take that overruns its room, or is far shorter than the original line, is re-voiced once with a pace direction (`speechStyle.paceRequest`), before condensing the text or time-stretching the audio.
- **AI review** (preference `aiReview`). `dubDirector.ts` sends each take with its original line to `GEMINI_REVIEW_MODEL` in batches of 8. The reviewer flags garbled speech, missing words, mispronunciation, the wrong language or the wrong emotion. A rejected Gemini take is re-recorded once with the reviewer's direction and kept only if the reviewer accepts it. Otherwise the line gets the `director` review flag and `directorNote`. A failed review batch never fails the dub.
- **Levels.** Each line is set relative to the others as the original speaker spoke it: whispers stay low and shouts stay loud (`levelMatch.ts`, ±4 dB). The finished track is then levelled to the original's EBU R128 loudness, with two-pass `loudnorm` bounded to −24…−12 LUFS.

After rendering, every line records a `renderKey` (a fingerprint of its text, delivery, voice and voice settings) and its review flags. A **retake** is an ordinary dub job for one language whose reserved minutes cover only the lines whose fingerprint no longer matches; the TTS cache makes the unchanged lines free to re-voice.

### Dubs asked for by AI assistants (MCP)
`/mcp` (`routes/mcp.ts`, tools in `server/mcp/tools.ts`) lets Claude, ChatGPT, Gemini CLI and other MCP clients dub for a member who approved them through Dubly's own OAuth server (`lib/oauth.ts`, `routes/oauth.ts`). The tools call the same services the studio's routes do (`startTranscription`, `translateProject`, `startDub`, `startRetake`, `createShareLink`), so every check and charge is the studio's. `dub_video` starts the **autopilot** (`lib/autopilot.ts`): the project's `autopilot` state moves through upload → analysis job → translation → dub job by compare-and-set, under a lease, resumed by the next event or the once-a-minute sweep. See [MCP.md](MCP.md).

### Transcription pipeline (per job)
Wait for a heavy slot → download → extract 16 kHz audio → Gemini STT in chunks → remove hallucinated filler → VAD alignment → optional CTC word timing (time-boxed) → speakers → settle, with the transcript applied atomically.

## Project storage layout
A project is one metadata document in `projects` plus a transcript document and one document per language in `projectSegments`, so progress polls and lists read only the small metadata. `server/lib/projectStorage.ts` reassembles and splits them transparently. Details are in [DATABASE.md](DATABASE.md) and [MONGODB.md](MONGODB.md).

## Module map

| Path | Responsibility |
|---|---|
| `server/index.ts`, `primary.ts`, `worker.ts` | Entry point; the supervisor of a machine's processes; each process's lifecycle: listen, reconciliation, sweepers, shutdown, crash handlers |
| `server/app.ts` | Express app: middleware order, error format, security headers, route mounting |
| `server/routes/*.ts` | HTTP routes (projects, dub, jobs, share, workspace, tts, usage, settings, profile, health) |
| `server/lib/jobs.ts`, `dubQueue.ts`, `heavyWork.ts`, `semaphore.ts`, `lifecycle.ts` | Jobs, admission, shutdown |
| `server/lib/leases.ts`, `cacheBus.ts`, `rateLimit.ts`, `changeWait.ts`, `uploadSessions.ts` | What processes share: capped claims, cache clearing, limits, long polling, chunked uploads |
| `server/lib/mongo.ts`, `mediaStore.ts`, `routes/media.ts` | The MongoDB connection, transactions, indexes; GridFS files and signed, range-served media URLs |
| `server/lib/projectRepo.ts`, `projectStorage.ts` | Project persistence and usage/quota |
| `server/lib/accounts.ts`, `auth.ts`, `authEmail.ts`, `routes/auth.ts` | Accounts, passwords, sessions, email links, sign-in routes |
| `server/lib/workspaces.ts` | Tenancy, invitations |
| `server/lib/validation.ts`, `rateLimit.ts`, `limits.ts`, `httpError.ts` | Input validation, limits, errors |
| `server/lib/ffmpeg.ts`, `mediaTools.ts`, `mediaValidation.ts`, `safeDownload.ts` | Media handling and safety |
| `server/lib/onnxPool.ts`, `onnxWorker.mjs`, `onnxWorker.ts`, `onnxSession.ts`, `faceScan.ts`, `vad.ts` | ONNX inference (face scan, voice-activity detection) in worker threads |
| `server/lib/log.ts`, `costMeter.ts` | Structured logging, provider cost estimates |
| `server/lib/vertexClient.ts`, `googleTtsClient.ts`, `geminiSpeech.ts`, `modelRouter.ts`, `src/lib/voiceEngines.ts` | AI providers; voice engines and plan gating |
| `server/lib/speechStyle.ts`, `glossary.ts`, `glossaryStore.ts`, `lineReview.ts`, `retake.ts` | Voice direction and pace, workspace glossary, line review flags, line fingerprints and retake pricing |
| `server/lib/dubDirector.ts`, `levelMatch.ts`, `speakerProfiles.ts`, `src/lib/performanceTags.ts` | AI review and retakes, per-line levels, speaker profiles and casting, performance tags |
| `server/lib/storageUsage.ts`, `recordSweeper.ts`, `tmpSweeper.ts` | Usage measurement and data retention |
| `src/services/*`, `src/lib/apiClient.ts` | Frontend API layer |

## Keeping one machine fast (no extra infrastructure)
The deployment is a single small VM, so capacity is bought back in code rather than with more servers. The load test (`deploy/loadtest/`) found the Node main thread, not the machine, was the limit: with 30 or more users, health and progress calls took 12 to 23 s. Its profile put 47% of the main thread's busy time in ONNX Runtime, whose Node backend runs every inference synchronously on the calling thread.
- **Inference runs in worker threads** (`onnxPool.ts`): the face scan and the voice-activity pass. At most `ONNX_WORKERS` (default 2) start on demand and exit after five idle minutes. If a worker cannot start or dies, the task runs in-process as before and the reason is logged (`onnx_worker_crashed`); after three failures in a row workers are switched off. `onnxWorker.mjs` exists because a worker does not inherit the server's `--import tsx` loader.
- **One inference thread per session** (`onnxSession.ts`): ONNX Runtime's default of a spinning thread per core competes with ffmpeg on 2 vCPUs.
- **Progress polls read one document** (`GET /api/projects/:id/progress`) instead of reassembling the whole project (a read per language plus the transcript, signed URLs, a large JSON body) every second.
- **Progress writes are throttled**: the voice loop reports every 2.5 s, not after each line, so it no longer waits on a database transaction per line.
- **Checksums**: uploads and downloads use MD5 (native) instead of the storage client's JavaScript CRC32C, and files under 32 MB upload in one request.
- **HTTP**: responses are gzip-compressed, and the hashed files under `/assets` are cached for a year (`index.html` is always revalidated).

## Scaling

More cores or more machines need no code change: a bigger machine raises its own budgets, and more machines or containers only need the same `MONGODB_URI` and a load balancer. No sticky sessions are needed, and nothing has to be told how many there are: each process heartbeats in `instances`. The shared state is all in MongoDB, so nothing new has to be run.

**On one machine** the supervisor (`primary.ts`) scales the server processes itself (`WEB_CONCURRENCY=auto`): it starts `MIN_PROCESSES`, adds one at a time up to `MAX_PROCESSES` while their event loops are busy and memory allows, and retires an idle one after three quiet minutes or when memory runs short (`autoscale.ts`, a pure function of the processes' 5-second load reports). A retiring process stops taking connections and dubs and finishes its work first, so nothing is cut short. The supervisor also hands out the machine's dub and heavy-work slots over IPC (`machineSlots.ts`), so `MAX_ACTIVE_DUBS` and `MAX_HEAVY_REQUESTS` hold exactly however many processes there are, and a slot is only given while `MIN_FREE_MEMORY_MB` is free.

**Across machines or containers**, a platform's autoscaler (Kubernetes, Cloud Run, a managed instance group) adds and removes them; each one counts the live processes from the heartbeats, takes queued dubs from the shared queue, and paces AI calls through the shared queue below.

**AI quotas** (`aiPacing.ts`): every model call takes the next turn for its model, one atomic write in `aiPace`. A model with a known quota (`AI_MODEL_RPM`) gets one call per interval, so calls past it wait in order rather than fail, from every process and machine together. A quota answer from the provider pauses the model for everyone (`AI_QUOTA_PAUSE_SECONDS`). A job waits up to `AI_QUEUE_MAX_WAIT_MINUTES`, a preview `AI_INTERACTIVE_WAIT_SECONDS`, then gets `AiBusyError` (a Gemini voice line then goes to Chirp 3 HD, so a dub does not fail for quota).

| State | Where it lives | How it holds across processes |
|---|---|---|
| Waiting dubs | `jobs` | Any process with a free machine slot claims the oldest in a transaction; the per-workspace cap is safe because two claims collide on `dubAdmission` |
| Dub and heavy-work slots, memory headroom | Supervisor memory | Handed out over IPC by the machine's supervisor; a process that stops gives its slots back |
| AI model turns and quota pauses | `aiPace` | One atomic write per call; the pause is a `$max` on one field |
| Live processes | `instances` | Heartbeat every 15 s, counted if under 45 s old; a stopped process expires by TTL |
| Running jobs | `jobs` | Heartbeat every 15 s; any process settles a job whose heartbeat stopped, exactly once. Cancel requests are read at the next progress write |
| Limits on money, accounts and email | `rateLimits` | Counted atomically, exactly |
| Flood ceilings (`RateRule.hot`) | Memory | They run on every request, so each process counts twice its even share. Traffic is spread by connection, not request |
| Caption renders, voice clips in flight | `leases` | Capped claims that lapse by themselves if a process dies |
| Session, account, membership, plan, settings, profile and media caches | Memory | Cleared at once where the change happens and, through a change stream on `cacheEvents`, in the other processes |
| Large uploads | GridFS (`uploads/…`) | Each chunk may land on a different process |
| Scratch files, voice cache | Local disk | Per machine. A voice cached on one machine is bought again on another; a sweep keeps every folder of an unsettled job, wherever it runs |

A Gemini voice model that is withdrawn or not permitted (`geminiPausedUntil`) is still learnt per process, at the cost of one failed call; quota is shared, as above.

A direct-to-storage upload was considered and left out: `ffprobe` and `ffmpeg` may only read local files.

import type { NextFunction, Request, Response } from 'express';
import { Router } from '../lib/router';
import multer from 'multer';
import path from 'node:path';
import { mkdir, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { DELETE_FIELD } from '../lib/mongo';
import { deleteStoredPrefix, downloadFileFromStorage, invalidateSignedUrlCache, uploadFileToStorage } from '../lib/mediaStore';
import { isFaceScanAvailable, scanFaces } from '../lib/faceScan';
import {
  createProject,
  deleteStoredProject,
  getProjectProgress,
  type ProjectProgress,
  getStoredProject,
  listProjectSummaries,
  toClientSummary,
  projectLanguages,
  segmentsForLanguage,
  toClientProject,
  updateStoredProject,
  getSettings,
  assertMinutesToDub,
  QuotaExceededError,
  type StoredLanguageOutput,
  type StoredProject,
} from '../lib/projectRepo';
import { extractAudioForStt, extractThumbnail, probeMedia } from '../lib/ffmpeg';
import { validateMedia } from '../lib/mediaValidation';
import { ANY_PUBLIC_HOST, assertSafeDownloadUrl, streamToFile } from '../lib/safeDownload';
import { refuseWhenDraining } from '../lib/lifecycle';
import { rateLimit } from '../lib/rateLimit';
import { limits, maxTextCharsFor, rateRules } from '../lib/limits';
import { acquireHeavySlot } from '../lib/heavyWork';
import { revisionOf, waitForChange } from '../lib/changeWait';
import { acquireLease, keepLeaseAlive, releaseLease } from '../lib/leases';
import { assembleUpload, chunkCount, discardUpload, expectedChunkBytes, findUpload, startUpload, storeChunk } from '../lib/uploadSessions';
import { routeTranscribe, routeTranslateSegments } from '../lib/modelRouter';
import { alignSegmentsWithinWindows, detectSpeechRegions, retimeWords } from '../lib/forcedAlign';
import { describeTranscriptHealth, sanitizeTranscript } from '../lib/transcriptSanitizer';
import { costEstimate, createCostMeter, recordStt, summarizeCost } from '../lib/costMeter';
import { getLanguageName, mapDetectedLanguageToAppCode, resolveTargetLanguages } from '../lib/languageMeta';
import { mapWithConcurrency } from '../lib/concurrency';
import { tmpDir } from '../lib/paths';
import { HttpError } from '../lib/httpError';
import { requireAdmin } from '../lib/auth';
import { SAMPLE_VIDEOS, VOICES } from '../../src/data/mockData';
import type { LocalizedSegment, SpeakerProfile, TranscriptSegment, Voice } from '../../src/types';
import { voiceAllowed } from '../../src/lib/voiceEngines';
import { planForWorkspace } from '../lib/plans';
import { castVoices, profilesForSpeakers } from '../lib/speakerProfiles';
import { acceptHeardPerformance } from '../lib/performance';
import { log } from '../lib/log';
import {
  JobCancelledError,
  JobConflictError,
  JobSupersededError,
  jobDirFor,
  markRunningHere,
  recordJobUsage,
  requestCancel,
  settleJob,
  startHeartbeat,
  startTranscribeJob,
  writeProjectForJob,
  type DubJob,
} from '../lib/jobs';
import { trackBackgroundWork } from '../lib/lifecycle';
import { withLogContext } from '../lib/log';
import { deleteSharesForProject } from './share';
import { assertStorageAvailable, invalidateStorageUsage } from '../lib/storageUsage';
import { schemas, validateBody } from '../lib/validation';
import { getGlossary } from '../lib/glossaryStore';
import { reconcileSavedSegments, textQaFlags, withFlags } from '../lib/lineReview';
import { withRetakeInfo } from '../lib/retake';

/**
 * Derives speaker count and per-speaker voice assignments from labels the transcription
 * step already returned.
 *
 * This deliberately does no extra model call. Speaker labels used to come from a separate
 * diarization pass that re-uploaded the whole audio to Gemini, which roughly doubled the
 * (audio-token priced) cost of analyzing a video. The transcription prompt now returns
 * the labels itself, so multi-speaker detection is effectively free.
 */
function resolveSpeakers(
  segments: TranscriptSegment[],
  heard: Record<string, SpeakerProfile>,
  preferredVoiceId: string,
  // The voices the workspace's plan can use.
  voices: Voice[]
): {
  segments: TranscriptSegment[];
  speakersCount: number;
  speakerVoiceMap: Record<string, string>;
  speakerProfiles: Record<string, SpeakerProfile>;
} {
  if (segments.length === 0) {
    return { segments, speakersCount: 1, speakerVoiceMap: {}, speakerProfiles: {} };
  }
  const distinct = Array.from(new Set(segments.map((s) => s.speaker || 'Speaker 1'))).sort();
  const speakerProfiles = profilesForSpeakers(heard, distinct);
  return {
    segments,
    speakersCount: distinct.length,
    // Cast by who is actually talking: a voice of the speaker's own gender, distinct per speaker.
    speakerVoiceMap: distinct.length > 1 ? castVoices(distinct, speakerProfiles, voices, preferredVoiceId) : {},
    speakerProfiles,
  };
}

export const projectsRouter = Router();

const uploadDir = path.join(tmpDir, 'uploads');
export const MAX_SOURCE_VIDEO_BYTES = limits.maxSourceVideoBytes;
const SAMPLE_DOWNLOAD_TIMEOUT_MS = 2 * 60 * 1000;
// Hosts the built-in samples are served from; the server fetches nothing else.
const SAMPLE_HOSTS = Array.from(new Set(SAMPLE_VIDEOS.map((s) => new URL(s.videoUrl).hostname.toLowerCase())));

const upload = multer({
  storage: multer.diskStorage({
    destination: async (_req, _file, cb) => {
      try {
        await mkdir(uploadDir, { recursive: true });
        cb(null, uploadDir);
      } catch (err) {
        cb(err as Error, uploadDir);
      }
    },
    // A fresh id names the file; of the client's name only a known video extension is kept, so nothing it sends shapes the path.
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, `${randomUUID()}${/^\.(mp4|mov|webm|m4v|mkv)$/.test(ext) ? ext : ''}`);
    },
  }),
  limits: { fileSize: MAX_SOURCE_VIDEO_BYTES },
  fileFilter: (_req, file, cb) => {
    if (!/^video\//.test(file.mimetype) && !/\.(mp4|mov|webm)$/i.test(file.originalname)) {
      cb(new HttpError(400, 'UNSUPPORTED_FILE', 'Only video files (mp4/mov/webm) are accepted'));
      return;
    }
    cb(null, true);
  },
});

// Scoped by workspace: any member can open any of the workspace's projects.
async function requireProject(workspaceId: string, id: string) {
  return getStoredProject(workspaceId, id);
}

// Analysis and translation are paid model calls, so they need minutes enough to dub the video once (see assertMinutesToDub).
async function assertMinutesToAnalyze(workspaceId: string, stored: StoredProject): Promise<void> {
  try {
    await assertMinutesToDub(workspaceId, stored.videoDuration);
  } catch (err) {
    if (err instanceof QuotaExceededError) throw new HttpError(403, 'QUOTA_EXCEEDED', err.message);
    throw err;
  }
}

projectsRouter.post('/', validateBody(schemas.createProject), async (req, res) => {
  const { title, sourceLanguage, targetLanguage } = req.body || {};
  const project = await createProject(req.workspaceId!, req.uid!, {
    title: title || 'Untitled Dub',
    sourceLanguage,
    targetLanguage,
  });
  res.status(201).json(await toClientProject(project));
});

// The list without the projects' lines (see listProjectSummaries); GET /:id returns one whole project.
projectsRouter.get('/', async (req, res) => {
  const projects = await listProjectSummaries(req.workspaceId!);
  res.json(await Promise.all(projects.map(toClientSummary)));
});

projectsRouter.get('/:id', async (req, res) => {
  const stored = await requireProject(req.workspaceId!, req.params.id);
  if (!stored) return res.status(404).json({ error: 'Project not found' });
  res.json(withRetakeInfo(await toClientProject(stored), stored));
});

// For progress bars: status, percentage and message from one document read, where GET /:id reassembles the whole project.
// With ?since=<revision> the answer waits until there is something new (see changeWait.ts); the first request, without it, answers at once.
const progressRevision = (progress: ProjectProgress) => revisionOf(progress.status, progress.progressPercent, progress.currentProcessingMessage);

projectsRouter.get('/:id/progress', async (req, res) => {
  const progress = await waitForChange<ProjectProgress>(
    {
      read: () => getProjectProgress(req.workspaceId!, req.params.id),
      revision: progressRevision,
      isFinal: (p) => p.status === 'completed' || p.status === 'failed',
      since: typeof req.query.since === 'string' ? req.query.since : '',
    },
    (stop) => res.once('close', stop)
  );
  if (!progress) return res.status(404).json({ error: 'Project not found' });
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ...progress, revision: progressRevision(progress) });
});

const PATCHABLE_FIELDS = [
  'title',
  'targetLanguage',
  'selectedVoiceId',
  'speakerVoiceMap',
  'languageVoiceMap',
  'languageSpeakerVoiceMap',
  'translationStyle',
  'adaptExpressions',
  'voiceSpeed',
  'voicePitch',
  'voiceEmotion',
  'transcriptSegments',
  'localizedSegments',
  'currentStep',
] as const;

projectsRouter.patch('/:id', validateBody(schemas.patchProject), async (req, res) => {
  const stored = await requireProject(req.workspaceId!, req.params.id);
  if (!stored) return res.status(404).json({ error: 'Project not found' });

  const patch: Record<string, unknown> = {};
  for (const field of PATCHABLE_FIELDS) {
    if (field in (req.body || {})) patch[field] = req.body[field];
  }
  // The top-level lines are the primary language's; they get the same server-side review as a per-language save.
  if (Array.isArray(patch.localizedSegments)) {
    patch.localizedSegments = reconcileSavedSegments(patch.localizedSegments as LocalizedSegment[], segmentsForLanguage(stored, stored.targetLanguage), {
      languageCode: stored.targetLanguage,
      sourceLanguageCode: stored.sourceLanguage,
      glossary: await getGlossary(req.workspaceId!),
    });
  }
  const updated = await updateStoredProject(req.workspaceId!, req.params.id, patch);
  res.json(withRetakeInfo(await toClientProject(updated), updated));
});

// Deleting is the one project action editors cannot take.
projectsRouter.delete('/:id', requireAdmin, async (req, res) => {
  const stored = await requireProject(req.workspaceId!, req.params.id);
  if (!stored) return res.status(404).json({ error: 'Project not found' });

  // Deletes the project's whole storage folder, but only logs referenced paths outside it (they may belong to another workspace's copy).
  const ownPrefix = `workspaces/${req.workspaceId}/projects/${req.params.id}/`;
  const referenced = [
    stored.videoStoragePath,
    stored.dubbedAudioStoragePath,
    stored.finalDubbedVideoStoragePath,
    stored.videoThumbnailStoragePath,
    ...Object.values(stored.languageOutputs || {}).flatMap((out) => [out.dubbedAudioStoragePath, out.finalDubbedVideoStoragePath]),
  ].filter((p): p is string => Boolean(p));
  const foreign = referenced.filter((p) => !p.startsWith(ownPrefix));
  if (foreign.length) log.warn('retained_shared_objects', { projectId: req.params.id, paths: foreign });

  await deleteStoredPrefix(ownPrefix);
  referenced.forEach(invalidateSignedUrlCache);
  await deleteSharesForProject(req.params.id);
  await deleteStoredProject(req.workspaceId!, req.params.id);
  invalidateStorageUsage(req.workspaceId!);
  res.status(204).send();
});

async function ingestSourceVideo(workspaceId: string, projectId: string, localVideoPath: string, fileName: string, fileSizeBytes: number) {
  // Judged by content, not by the uploaded name or MIME type; see server/lib/mediaValidation.ts.
  const probe = await validateMedia(localVideoPath, 'video');
  if (probe.durationSeconds > limits.maxVideoSeconds) {
    throw new HttpError(
      400,
      'VIDEO_TOO_LONG',
      `Videos can be up to ${Math.round(limits.maxVideoSeconds / 60)} minutes long; this one is ${Math.ceil(probe.durationSeconds / 60)} minutes.`
    );
  }
  // Looks for faces while the file uploads, so fitting lines to the speaker's mouth costs the user no extra wait.
  const faceScanning = scanFaces(localVideoPath, probe.durationSeconds).catch(() => null);
  const storagePath = `workspaces/${workspaceId}/projects/${projectId}/source${probe.ext}`;

  const resolution = probe.width && probe.height ? `${probe.width} × ${probe.height} (${probe.height >= 1080 ? 'Full HD' : probe.height >= 720 ? 'HD' : 'SD'})` : 'Unknown';
  const sizeMb = fileSizeBytes / (1024 * 1024);

  const makeThumbnail = async (): Promise<string | undefined> => {
    if (!(probe.width && probe.height)) return undefined;
    const thumbLocalPath = path.join(path.dirname(localVideoPath), `${randomUUID()}.jpg`);
    try {
      await extractThumbnail(localVideoPath, thumbLocalPath, probe.durationSeconds * 0.1, probe.durationSeconds);
      const thumbStoragePath = `workspaces/${workspaceId}/projects/${projectId}/thumbnail.jpg`;
      await uploadFileToStorage(thumbStoragePath, thumbLocalPath, 'image/jpeg');
      return thumbStoragePath;
    } catch {
      // Thumbnail is cosmetic — fall back to the placeholder icon rather than failing the upload.
      return undefined;
    } finally {
      await rm(thumbLocalPath, { force: true });
    }
  };
  // The thumbnail is cut from the same local file, so it no longer waits for the (large) source upload to finish.
  const [, videoThumbnailStoragePath] = await Promise.all([uploadFileToStorage(storagePath, localVideoPath, probe.contentType), makeThumbnail()]);

  // A scan still running after the upload is given a short grace period, then left out rather than holding the response.
  const faceScan = await Promise.race([faceScanning, new Promise<null>((resolve) => setTimeout(() => resolve(null), FACE_SCAN_GRACE_MS).unref())]);

  invalidateStorageUsage(workspaceId);
  const updated = await updateStoredProject(workspaceId, projectId, {
    videoStoragePath: storagePath,
    videoThumbnailStoragePath,
    videoFileName: fileName,
    videoDuration: probe.durationSeconds,
    videoResolution: resolution,
    videoFileSize: `${sizeMb.toFixed(1)} MB`,
    status: 'draft',
    // A new video's faces replace the old one's; an unscanned one clears them so the studio asks again.
    faceScan: faceScan ?? (DELETE_FIELD as unknown as undefined),
  });
  // A dub an AI assistant asked for was waiting for this video, however it arrived (upload page, studio, link): it carries on now.
  // Loaded on use: the autopilot calls back into this module.
  if (updated.autopilot?.open) {
    void import('../lib/autopilot')
      .then((m) => m.advanceAutopilot(workspaceId, projectId))
      .catch((err) => log.error('autopilot_wake_failed', err, { projectId }));
  }
  return updated;
}

const FACE_SCAN_GRACE_MS = 20_000;
// A video named by a link is fetched by the server; a slow host gets this long for up to MAX_SOURCE_VIDEO_BYTES.
const URL_DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;

function fileNameFromUrl(url: URL): string {
  let last = '';
  try {
    last = decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() || '');
  } catch {
    // A malformed escape: the generic name below.
  }
  const clean = last.replace(/[^\p{L}\p{N} ._()-]/gu, '_').slice(0, 200);
  return clean && /\.[A-Za-z0-9]{2,5}$/.test(clean) ? clean : `${clean || 'video'}.mp4`;
}

/**
 * Fetches a video from a link a person gave (through an AI assistant) and makes it the project's source. Any public https host,
 * redirects followed and each one checked; the file is judged by its content, like an upload. Refusals are HttpErrors.
 */
export async function importVideoFromUrl(workspaceId: string, projectId: string, rawUrl: string): Promise<StoredProject> {
  if (!(await requireProject(workspaceId, projectId))) throw new HttpError(404, 'NOT_FOUND', 'Project not found');
  const url = await assertSafeDownloadUrl(rawUrl, ANY_PUBLIC_HOST);
  await mkdir(uploadDir, { recursive: true });
  const localPath = path.join(uploadDir, `${randomUUID()}.mp4`);
  try {
    const { bytes } = await streamToFile(url, localPath, {
      maxBytes: MAX_SOURCE_VIDEO_BYTES,
      timeoutMs: URL_DOWNLOAD_TIMEOUT_MS,
      followRedirects: { max: 5, allowedHosts: ANY_PUBLIC_HOST },
    });
    if (bytes === 0) throw new HttpError(400, 'EMPTY_FILE', 'That file is empty.');
    await assertStorageAvailable(workspaceId, bytes);
    return await ingestSourceVideo(workspaceId, projectId, localPath, fileNameFromUrl(url), bytes);
  } finally {
    await rm(localPath, { force: true });
  }
}

// Scans a project's video for faces (projects uploaded before scanning existed, or whose scan timed out); cached on the project.
projectsRouter.post('/:id/face-scan', rateLimit('face-scan', [['user', rateRules.uploadPerUser]]), async (req, res) => {
  const stored = await requireProject(req.workspaceId!, req.params.id);
  if (!stored) return res.status(404).json({ error: 'Project not found' });
  if (!stored.videoStoragePath) return res.status(400).json({ error: 'Upload a video first' });
  if (stored.faceScan && !req.body?.force) return res.json({ faceScan: stored.faceScan, available: true });
  if (!isFaceScanAvailable()) return res.json({ faceScan: null, available: false });
  // ffmpeg only ever reads local files, so the video is copied out of the database for the scan and removed after it.
  const scanDir = path.join(tmpDir, 'jobs', `face-scan-${randomUUID()}`);
  let faceScan: Awaited<ReturnType<typeof scanFaces>> = null;
  try {
    await mkdir(scanDir, { recursive: true });
    const localVideo = path.join(scanDir, `source${path.extname(stored.videoStoragePath) || '.mp4'}`);
    await downloadFileFromStorage(stored.videoStoragePath, localVideo);
    faceScan = await scanFaces(localVideo, stored.videoDuration);
  } finally {
    await rm(scanDir, { recursive: true, force: true });
  }
  if (faceScan) await updateStoredProject(req.workspaceId!, req.params.id, { faceScan });
  res.json({ faceScan, available: true });
});

// Room for the multipart wrapping around the file itself.
const MULTIPART_OVERHEAD_BYTES = 1024 * 1024;

// Answered from the headers, before a byte is written to disk: a body that says it is over the limit, or a project this caller cannot reach.
async function checkUploadRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (Number(req.headers['content-length']) > MAX_SOURCE_VIDEO_BYTES + MULTIPART_OVERHEAD_BYTES) {
    res.setHeader('Connection', 'close');
    res.status(413).json({ error: 'That file is too large.', code: 'FILE_TOO_LARGE' });
    return;
  }
  if (!(await requireProject(req.workspaceId!, req.params.id))) {
    res.setHeader('Connection', 'close');
    res.status(404).json({ error: 'Project not found' });
    return;
  }
  next();
}

projectsRouter.post('/:id/upload', refuseWhenDraining, rateLimit('upload', [['user', rateRules.uploadPerUser]]), checkUploadRequest, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No video file uploaded' });
  // Always true (multer wrote it there under a name of our own); checked so no later change can let a request steer a path.
  const localPath = path.resolve(req.file.path);
  if (!localPath.startsWith(path.resolve(uploadDir) + path.sep)) return res.status(400).json({ error: 'The upload could not be read' });

  try {
    if (req.file.size === 0) return res.status(400).json({ error: 'That file is empty.', code: 'EMPTY_FILE' });
    await assertStorageAvailable(req.workspaceId!, req.file.size);
    const updated = await ingestSourceVideo(req.workspaceId!, req.params.id, localPath, req.file.originalname, req.file.size);
    res.json(await toClientProject(updated));
  } finally {
    await rm(localPath, { force: true });
  }
});

// A large file arrives in chunks (see uploadSessions.ts): one request opens the upload, one per chunk, one to finish it.
projectsRouter.post('/:id/uploads', refuseWhenDraining, rateLimit('upload', [['user', rateRules.uploadPerUser]]), validateBody(schemas.uploadStart), async (req, res) => {
  const { fileName, size, contentType } = req.body as { fileName: string; size: number; contentType?: string };
  if (!(await requireProject(req.workspaceId!, req.params.id))) return res.status(404).json({ error: 'Project not found' });
  if (size > MAX_SOURCE_VIDEO_BYTES) return res.status(413).json({ error: 'That file is too large.', code: 'FILE_TOO_LARGE' });
  // The same first look as a single upload; the content itself is judged once it is whole.
  if (!/^video\//.test(contentType ?? '') && !/\.(mp4|mov|webm)$/i.test(fileName)) {
    return res.status(400).json({ error: 'Only video files (mp4/mov/webm) are accepted', code: 'UNSUPPORTED_FILE' });
  }
  await assertStorageAvailable(req.workspaceId!, size);
  const session = await startUpload({ workspaceId: req.workspaceId!, projectId: req.params.id, fileName, size });
  res.status(201).json({ uploadId: session._id, chunkBytes: session.chunkBytes });
});

projectsRouter.put('/:id/uploads/:uploadId/chunks/:index', refuseWhenDraining, async (req, res) => {
  const session = await findUpload(req.workspaceId!, req.params.id, req.params.uploadId);
  if (!session) return res.status(404).json({ error: 'Upload not found', code: 'UPLOAD_NOT_FOUND' });
  const index = Number(req.params.index);
  const badChunk = () => {
    res.setHeader('Connection', 'close');
    return res.status(400).json({ error: 'That part of the upload is not the right size.', code: 'BAD_CHUNK' });
  };
  if (!Number.isInteger(index) || index < 0 || index >= chunkCount(session)) return badChunk();
  // Not every proxy passes the length on, so it is only a first check; storeChunk counts what actually arrives.
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared !== expectedChunkBytes(session, index)) return badChunk();
  try {
    await storeChunk(session, index, req);
  } catch {
    return badChunk();
  }
  res.status(204).end();
});

// Longer than any join and check takes; kept alive while it runs, and it frees itself if the process dies.
const UPLOAD_FINISH_LEASE_MS = 60_000;

projectsRouter.post('/:id/uploads/:uploadId/complete', refuseWhenDraining, async (req, res) => {
  const session = await findUpload(req.workspaceId!, req.params.id, req.params.uploadId);
  if (!session) return res.status(404).json({ error: 'Upload not found', code: 'UPLOAD_NOT_FOUND' });
  const lease = `upload-finish:${session._id}`;
  const token = await acquireLease(lease, UPLOAD_FINISH_LEASE_MS);
  if (!token) return res.status(409).json({ error: 'This upload is already being finished.', code: 'UPLOAD_FINISHING' });
  const stopRenewing = keepLeaseAlive(lease, token, UPLOAD_FINISH_LEASE_MS);

  await mkdir(uploadDir, { recursive: true });
  const ext = path.extname(session.fileName).toLowerCase();
  const localPath = path.join(uploadDir, `${randomUUID()}${/^\.(mp4|mov|webm|m4v|mkv)$/.test(ext) ? ext : ''}`);
  try {
    await assembleUpload(session, localPath);
    await assertStorageAvailable(req.workspaceId!, session.size);
    const updated = await ingestSourceVideo(req.workspaceId!, req.params.id, localPath, session.fileName, session.size);
    await discardUpload(session);
    res.json(await toClientProject(updated));
  } catch (err) {
    // A file refused for what it is will be refused again; a missing chunk can still be sent, and anything else can be retried.
    if (err instanceof HttpError && err.status < 500 && err.code !== 'UPLOAD_INCOMPLETE') await discardUpload(session);
    throw err;
  } finally {
    stopRenewing();
    await releaseLease(lease, token).catch(() => undefined);
    await rm(localPath, { force: true });
  }
});

// Loads a built-in sample by id (the URL comes from the server list); an old client may send the exact sample URL instead.
projectsRouter.post('/:id/import-sample', refuseWhenDraining, rateLimit('import-sample', [['user', rateRules.importSamplePerUser]]), validateBody(schemas.importSample), async (req, res) => {
  const stored = await requireProject(req.workspaceId!, req.params.id);
  if (!stored) return res.status(404).json({ error: 'Project not found' });

  const { sampleId, sourceUrl } = req.body || {};
  const sample = SAMPLE_VIDEOS.find((s) => (typeof sampleId === 'string' && s.id === sampleId) || (typeof sourceUrl === 'string' && s.videoUrl === sourceUrl));
  if (!sample) return res.status(400).json({ error: 'Unknown sample video', code: 'UNKNOWN_SAMPLE' });

  const localPath = path.join(uploadDir, `${randomUUID()}.mp4`);
  try {
    const url = await assertSafeDownloadUrl(sample.videoUrl, SAMPLE_HOSTS);
    const { bytes } = await streamToFile(url, localPath, { maxBytes: MAX_SOURCE_VIDEO_BYTES, timeoutMs: SAMPLE_DOWNLOAD_TIMEOUT_MS });
    await assertStorageAvailable(req.workspaceId!, bytes);
    const updated = await ingestSourceVideo(req.workspaceId!, req.params.id, localPath, `${sample.title}.mp4`, bytes);
    res.json(await toClientProject(updated));
  } finally {
    await rm(localPath, { force: true });
  }
});

const transcribeLimit = rateLimit('transcribe', [
  ['user', rateRules.transcribePerUser],
  ['workspace', rateRules.transcribePerWorkspace],
]);

// A transcription may run this long before it is stopped (TRANSCRIBE_TIMEOUT_MINUTES); a 60-minute video normally needs far less.
const TRANSCRIBE_TIMEOUT_MS = (Number(process.env.TRANSCRIBE_TIMEOUT_MINUTES) || 45) * 60 * 1000;
export const ANALYSIS_FAILED_MESSAGE = 'Analysis failed. Please try again.';

export interface TranscriptionOutcome {
  projectPatch: Partial<StoredProject>;
  result: { detectedLanguage: string; removedSegments: number; sanitizeNote: string; missingParts?: { start: number; end: number }[] };
}

export type TranscriptionRun = Awaited<ReturnType<typeof runTranscribeJob>>;

/**
 * Starts analyzing a project's video as a job and returns it with the run, which resolves (never rejects) once the job settles.
 * Refusals are HttpErrors; a project already busy throws JobConflictError. Shared by the route and the AI assistants' autopilot.
 */
export async function startTranscription(workspaceId: string, uid: string, projectId: string): Promise<{ job: DubJob; run: Promise<TranscriptionRun> }> {
  const stored = await requireProject(workspaceId, projectId);
  if (!stored) throw new HttpError(404, 'NOT_FOUND', 'Project not found');
  if (!stored.videoStoragePath) throw new HttpError(400, 'INVALID_REQUEST', 'Upload a video before analyzing');
  await assertMinutesToAnalyze(workspaceId, stored);
  const job = await startTranscribeJob({ workspaceId, projectId, userId: uid });
  return { job, run: trackBackgroundWork(runTranscribeJob(job, stored)) };
}

// Analyzes the video as a job: `Prefer: respond-async` gets 202 and a job id to poll, otherwise the request waits and answers as before.
projectsRouter.post('/:id/transcribe', refuseWhenDraining, transcribeLimit, async (req, res) => {
  let job: DubJob;
  let run: Promise<TranscriptionRun>;
  try {
    ({ job, run } = await startTranscription(req.workspaceId!, req.uid!, req.params.id));
  } catch (err) {
    if (err instanceof JobConflictError) return res.status(409).json({ error: err.message, code: 'JOB_ALREADY_RUNNING', jobId: err.jobId });
    throw err;
  }

  if (/respond-async/i.test(req.get('Prefer') || '')) {
    res.setHeader('Preference-Applied', 'respond-async');
    return res.status(202).json({ jobId: job.id, status: 'running' });
  }

  const finished = await run;
  if (finished.status !== 'completed') {
    const status = finished.errorCode === 'CANCELLED' || finished.errorCode === 'TIMEOUT' ? 409 : finished.httpStatus;
    return res.status(status).json({ error: finished.userMessage || ANALYSIS_FAILED_MESSAGE, code: finished.errorCode || 'ANALYSIS_FAILED' });
  }
  const updated = (await getStoredProject(req.workspaceId!, req.params.id))!;
  res.json({ ...(await toClientProject(updated)), ...finished.result });
});

// Runs a transcription job to settlement and resolves (never rejects) with the outcome the synchronous endpoint returns.
function runTranscribeJob(
  job: DubJob,
  stored: StoredProject
): Promise<{ status: string; errorCode?: string; userMessage?: string; httpStatus: number; result?: TranscriptionOutcome['result'] }> {
  return withLogContext({ jobId: job.id, projectId: job.projectId, workspaceId: job.workspaceId, userId: job.userId }, async () => {
    const stopHeartbeat = startHeartbeat(job.id);
    const unmark = markRunningHere(job.id);
    const timeout = setTimeout(() => void requestCancel(job.id, 'timeout'), TRANSCRIBE_TIMEOUT_MS);
    timeout.unref();
    const started = Date.now();
    log.info('job_started', { type: 'transcribe' });
    try {
      const outcome = await transcriptionImpl(job, stored);
      await settleJob(job.id, { status: 'completed', refundMinutes: 0, projectPatch: outcome.projectPatch, result: outcome.result });
      log.info('job_finished', { type: 'transcribe', status: 'completed', durationMs: Date.now() - started });
      return { status: 'completed', httpStatus: 200, result: outcome.result };
    } catch (err) {
      if (err instanceof JobSupersededError) {
        log.warn('job_superseded', { type: 'transcribe', durationMs: Date.now() - started });
        return { status: 'failed', errorCode: 'SUPERSEDED', userMessage: ANALYSIS_FAILED_MESSAGE, httpStatus: 409 };
      }
      const cancelled = err instanceof JobCancelledError;
      const errorCode = cancelled ? (err.reason === 'timeout' ? 'TIMEOUT' : 'CANCELLED') : err instanceof HttpError ? err.code : 'ANALYSIS_FAILED';
      const userMessage = cancelled
        ? err.reason === 'timeout'
          ? 'Analysis took too long and was stopped. Please try again.'
          : 'Analysis was cancelled.'
        : err instanceof HttpError
          ? err.message
          : ANALYSIS_FAILED_MESSAGE;
      if (cancelled) log.warn('job_cancelled', { type: 'transcribe', errorCode, durationMs: Date.now() - started });
      else log.error('job_failed', err, { type: 'transcribe', errorCode, durationMs: Date.now() - started });
      await settleJob(job.id, {
        status: cancelled ? 'cancelled' : 'failed',
        refundMinutes: 0,
        errorCode,
        errorMessage: (err as Error).message,
        userMessage,
        projectPatch: { progressPercent: 0, currentProcessingMessage: '' },
      }).catch((settleErr) => log.error('job_settle_failed', settleErr));
      return { status: cancelled ? 'cancelled' : 'failed', errorCode, userMessage, httpStatus: err instanceof HttpError ? err.status : 500 };
    } finally {
      clearTimeout(timeout);
      stopHeartbeat();
      unmark();
    }
  });
}

// Test seam: lets job tests run, fail or hold a transcription open without media or Vertex.
let transcriptionImpl: (job: DubJob, stored: StoredProject) => Promise<TranscriptionOutcome> = (job, stored) => runTranscriptionPipeline(job, stored);
export function setTranscriptionPipelineForTests(fn: ((job: DubJob, stored: StoredProject) => Promise<TranscriptionOutcome>) | null): void {
  transcriptionImpl = fn ?? ((job, stored) => runTranscriptionPipeline(job, stored));
}

// The analysis itself: download, extract audio, speech-to-text, clean-up, timing alignment, speakers.
async function runTranscriptionPipeline(job: DubJob, stored: StoredProject): Promise<TranscriptionOutcome> {
  const jobDir = jobDirFor(job.id);
  await mkdir(jobDir, { recursive: true });
  const videoLocalPath = path.join(jobDir, 'source.mp4');
  const audioLocalPath = path.join(jobDir, 'audio.wav');
  // Progress reports; a failed write is ignored, but losing the project or a cancel request stops the run here.
  const report = async (progressPercent: number, currentProcessingMessage: string) => {
    try {
      await writeProjectForJob(job, { progressPercent, currentProcessingMessage }, { stage: currentProcessingMessage, progress: progressPercent });
    } catch (err) {
      if (err instanceof JobCancelledError || err instanceof JobSupersededError) throw err;
    }
  };

  let releaseSlot: (() => void) | undefined;
  try {
    releaseSlot = await acquireHeavySlot(() => report(2, 'Waiting for a free processing slot'));
    await report(3, 'Fetching your video');
    // Checked by the route before the job was created.
    await downloadFileFromStorage(stored.videoStoragePath!, videoLocalPath);
    await report(8, 'Extracting the audio track');
    await extractAudioForStt(videoLocalPath, audioLocalPath);

    const settings = await getSettings(job.userId);
    await report(12, 'Listening to the speech');
    const { language, segments: rawSegments, provider: sttProviderUsed, speakers: heardSpeakers, windows } = await routeTranscribe(
      audioLocalPath,
      stored.targetLanguage,
      settings.sttProvider,
      (done, total) => {
        return report(12 + Math.round((done / total) * 63), total > 1 ? `Listening to the speech — part ${done} of ${total} done` : 'Speech transcribed');
      }
    );
    await report(78, 'Cleaning up the transcript');
    const detectedSourceLanguage = mapDetectedLanguageToAppCode(language);

    // Every STT model loops on non-speech audio, emitting one filler word over and over
    // (measured: 204 of 223 segments were "Okay." on a real interview). Those are stripped
    // before anything downstream sees them — each one would otherwise become a synthesized
    // line in the dub, and would drag the alignment of every real line out of place.
    const { segments: cleanSegments, removed: hallucinated, note: sanitizeNote } =
      sanitizeTranscript(rawSegments);
    console.log(`[transcribe] ${job.projectId}: ${describeTranscriptHealth(rawSegments, cleanSegments)}`);

    const audioSeconds = (await probeMedia(audioLocalPath)).durationSeconds;
    const costMeter = createCostMeter();
    recordStt(costMeter, sttProviderUsed, audioSeconds);
    log.info('job_cost', { type: 'transcribe', ...costEstimate(costMeter) }, `[cost] transcribe ${job.projectId}: ${summarizeCost(costMeter)}`);
    await recordJobUsage(job.id, { ...costEstimate(costMeter) });

    // Gemini gives accurate text but unreliable timing (it estimates and drifts
    // progressively across a long clip). Timing is therefore rebuilt from the audio:
    // voice-activity detection finds where speech physically is, and the transcript is
    // partitioned onto those regions. This decides *which* stretch of audio each line
    // belongs to, and never places a line in silence.
    let timedSegments = cleanSegments;
    await report(84, 'Syncing every line to the exact moment it is spoken');
    try {
      const regions = await detectSpeechRegions(audioLocalPath, audioSeconds);
      if (regions.length > 0) {
        // Aligns the sanitized lines; aligning rawSegments put the removed filler loops back and dragged every real line off its speech.
        // Chunk by chunk, so a chunk that came back short cannot drag the lines of every other chunk across its gap.
        timedSegments = alignSegmentsWithinWindows(cleanSegments, regions, windows).map(retimeWords);
      }
    } catch (err) {
      console.error('[projects] speech alignment failed, keeping provider timings', err);
    }

    await report(97, 'Identifying speakers');
    const { voiceEngines } = await planForWorkspace(job.workspaceId);
    const { segments, speakersCount, speakerVoiceMap, speakerProfiles } = resolveSpeakers(
      timedSegments,
      heardSpeakers,
      stored.selectedVoiceId,
      VOICES.filter((v) => voiceAllowed(v, voiceEngines))
    );

    const wordsCount = segments.reduce((sum, s) => sum + s.wordsCount, 0);
    return {
      projectPatch: {
        transcriptSegments: segments,
        sourceLanguage: detectedSourceLanguage,
        wordsCount,
        speakersCount,
        speakerVoiceMap,
        speakerProfiles,
        currentStep: 'understand',
        progressPercent: 0,
        currentProcessingMessage: '',
      },
      // Surfaced so the UI can say what happened rather than silently showing fewer lines than the model returned.
      result: {
        detectedLanguage: getLanguageName(detectedSourceLanguage),
        removedSegments: hallucinated,
        sanitizeNote,
        // Stretches of audio that could not be transcribed even after a retry; the user is told rather than left with a gap.
        missingParts: (windows || []).filter((w) => !w.transcribed).map((w) => ({ start: Math.round(w.start), end: Math.round(w.end) })),
      },
    };
  } finally {
    releaseSlot?.();
    await rm(jobDir, { recursive: true, force: true });
  }
}

/**
 * Languages translated at once. The calls are independent, so running them together keeps
 * a five-language project roughly as fast as a one-language one — but not *all* at once,
 * because the providers rate-limit per project and a burst of ten just trips that.
 */
const TRANSLATE_CONCURRENCY = 3;

const translateLimit = rateLimit('translate', [
  ['user', rateRules.translatePerUser],
  ['workspace', rateRules.translatePerWorkspace],
]);

projectsRouter.post('/:id/translate', translateLimit, validateBody(schemas.translate), async (req, res) => {
  try {
    const updated = await translateProject(req.workspaceId!, req.uid!, req.params.id, req.body || {});
    res.json(withRetakeInfo(await toClientProject(updated), updated));
  } catch (err) {
    if (err instanceof HttpError) throw err;
    log.error('translate_failed', err, { projectId: req.params.id });
    res.status(500).json({ error: (err as Error).message });
  }
});

export interface TranslateRequest {
  style?: StoredProject['translationStyle'];
  adaptExpressions?: boolean;
  targetLanguageCode?: string;
  targetLanguageCodes?: string[];
  regenerate?: boolean;
}

/** Translates a project's transcript into its target languages (reusing translations it already has). Refusals are HttpErrors. */
export async function translateProject(workspaceId: string, uid: string, projectId: string, body: TranslateRequest): Promise<StoredProject> {
  const stored = await requireProject(workspaceId, projectId);
  if (!stored) throw new HttpError(404, 'NOT_FOUND', 'Project not found');

  const { style, adaptExpressions } = body;
  const finalStyle = style || stored.translationStyle;
  const finalAdapt = adaptExpressions ?? stored.adaptExpressions;

  const resolved = resolveTargetLanguages(body as Record<string, unknown>, stored.targetLanguage);
  if ('error' in resolved) throw new HttpError(400, 'INVALID_REQUEST', resolved.error);
  const targets = resolved.languages;

  if (!stored.transcriptSegments?.length) {
    throw new HttpError(400, 'INVALID_REQUEST', 'Analyze the video before translating');
  }

  {
    const [settings, glossary] = await Promise.all([getSettings(uid), getGlossary(workspaceId)]);
    // Some STT chunks (e.g. a silent lead-in) come back with empty text — sending those
    // to translation is meaningless. Skip them; they map to an empty translation.
    const translatable = stored.transcriptSegments.filter((s) => s.text.trim().length > 0);
    const sourceLines = translatable.map((s) => ({
      id: s.id,
      // The tagged version carries the laughs and sighs through translation; it only counts while it still matches the (editable) text.
      text: acceptHeardPerformance(s.text, s.performance) ?? s.text,
      speaker: s.speaker,
      // The slot this line has to fit into, so the translation is written to be
      // speakable in that time instead of needing to be sped up afterwards.
      durationSeconds: Math.max(0.5, s.endTime - s.startTime),
    }));

    // Adding a sixth language to a project shouldn't re-buy the five translations that
    // already exist — so a language that is already translated is reused unless the user
    // explicitly asked to regenerate, or the style/adaptation settings changed under it.
    const settingsChanged = finalStyle !== stored.translationStyle || finalAdapt !== stored.adaptExpressions;
    const regenerate = Boolean(body.regenerate) || settingsChanged;

    // Only a request that asks the model for something is checked; reusing translations that already exist costs nothing.
    if (sourceLines.length > 0 && targets.some((code) => regenerate || segmentsForLanguage(stored, code).length === 0)) {
      // The transcript can be edited, and translation is billed by its text, so it may hold no more than its video could voice.
      const sourceChars = translatable.reduce((sum, s) => sum + s.text.trim().length, 0);
      if (sourceChars > maxTextCharsFor(stored.videoDuration)) {
        throw new HttpError(400, 'TEXT_TOO_LONG', 'The transcript is far longer than this video can hold. Shorten it before translating.');
      }
      await assertMinutesToAnalyze(workspaceId, stored);
    }

    const perLanguage = await mapWithConcurrency(targets, TRANSLATE_CONCURRENCY, async (languageCode) => {
      const existing = segmentsForLanguage(stored, languageCode);
      if (!regenerate && existing.length > 0) return { languageCode, segments: existing };

      const { translations } =
        sourceLines.length > 0
          ? await routeTranslateSegments(sourceLines, languageCode, finalStyle, finalAdapt, settings.translateProvider, glossary, {
              speakers: stored.speakerProfiles,
            })
          : { translations: {} as Record<string, string> };

      const review = { languageCode, sourceLanguageCode: stored.sourceLanguage, glossary };
      const segments: LocalizedSegment[] = stored.transcriptSegments.map((seg) => {
        const line: LocalizedSegment = {
          id: `loc-${languageCode}-${seg.id}`,
          segmentId: seg.id,
          startTime: seg.startTime,
          endTime: seg.endTime,
          speaker: seg.speaker,
          sourceText: seg.text,
          translatedText: translations[seg.id] || seg.text,
          isEdited: false,
          // The original's delivery carries over, so the dubbed voice performs the line the same way.
          ...(seg.delivery ? { delivery: seg.delivery } : {}),
        };
        return withFlags(line, textQaFlags(line, review));
      });
      return { languageCode, segments };
    });

    // The first requested language is the primary one: it keeps the top-level fields, so
    // the workspace, the caption burner and any older client keep reading a project the
    // same way they always have.
    const primary = perLanguage[0];
    const languageOutputs: Record<string, StoredLanguageOutput> = {};
    for (const { languageCode, segments } of perLanguage) {
      languageOutputs[languageCode] = {
        // Carry over any render this language already has, so re-translating one language
        // doesn't drop the finished videos of the others.
        ...stored.languageOutputs?.[languageCode],
        languageCode,
        localizedSegments: segments,
        status: 'draft',
        progressPercent: 0,
      };
    }

    // Adding languages to a finished project must never forget the ones already dubbed, or their renders drop out of the project.
    const finishedLanguages = projectLanguages(stored).filter(
      (code) =>
        !targets.includes(code) &&
        (stored.languageOutputs?.[code]?.status === 'completed' ||
          // Projects from before multi-language dubbing only record the primary render at the top level.
          (code === stored.targetLanguage && Boolean(stored.finalDubbedVideoStoragePath)))
    );
    // A primary language that already has a finished dub stays primary, so the project's headline video doesn't change under the user.
    const keepPrimary = finishedLanguages.includes(stored.targetLanguage);
    const primaryCode = keepPrimary ? stored.targetLanguage : primary.languageCode;

    return updateStoredProject(workspaceId, projectId, {
      targetLanguage: primaryCode,
      targetLanguages: keepPrimary
        ? [stored.targetLanguage, ...finishedLanguages.filter((c) => c !== stored.targetLanguage), ...targets]
        : [...targets, ...finishedLanguages],
      languageOutputs,
      translationStyle: finalStyle,
      adaptExpressions: finalAdapt,
      localizedSegments: keepPrimary ? segmentsForLanguage(stored, primaryCode) : primary.segments,
      currentStep: 'localize',
    });
  }
}

/**
 * Saves a hand-edited translation for one language.
 *
 * Separate from the generic PATCH because the primary language's segments live at the top
 * level while the rest live inside `languageOutputs` — and `languageOutputs` also holds
 * storage paths, which a client must not be able to overwrite by patching the whole map.
 */
projectsRouter.patch('/:id/languages/:code/segments', validateBody(schemas.patchLanguageSegments), async (req, res) => {
  if (!Array.isArray(req.body?.localizedSegments)) return res.status(400).json({ error: 'localizedSegments must be an array' });
  const updated = await saveLanguageLines(req.workspaceId!, req.params.id, req.params.code, req.body.localizedSegments as LocalizedSegment[]);
  res.json(withRetakeInfo(await toClientProject(updated), updated));
});

/** Saves one language's edited lines, as the studio and the AI assistants' edit tool both do. Refusals are HttpErrors. */
export async function saveLanguageLines(workspaceId: string, projectId: string, languageCode: string, lines: LocalizedSegment[]): Promise<StoredProject> {
  const stored = await requireProject(workspaceId, projectId);
  if (!stored) throw new HttpError(404, 'NOT_FOUND', 'Project not found');
  if (!projectLanguages(stored).includes(languageCode)) {
    throw new HttpError(404, 'NOT_FOUND', `Project is not being dubbed into ${languageCode}`);
  }
  // Fingerprints and render flags stay the server's; text flags are recomputed for what was saved.
  const segments = reconcileSavedSegments(lines, segmentsForLanguage(stored, languageCode), {
    languageCode,
    sourceLanguageCode: stored.sourceLanguage,
    glossary: await getGlossary(workspaceId),
  });

  const patch: Partial<StoredProject> = {
    languageOutputs: {
      ...stored.languageOutputs,
      [languageCode]: {
        ...stored.languageOutputs?.[languageCode],
        languageCode,
        localizedSegments: segments,
        status: stored.languageOutputs?.[languageCode]?.status || 'draft',
        progressPercent: stored.languageOutputs?.[languageCode]?.progressPercent || 0,
      },
    },
  };
  if (languageCode === stored.targetLanguage) patch.localizedSegments = segments;

  return updateStoredProject(workspaceId, projectId, patch);
}

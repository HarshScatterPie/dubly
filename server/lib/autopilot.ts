import { acquireLease, isLeaseHeld, keepLeaseAlive, releaseLease } from './leases';
import { getJob, JobConflictError, requestCancel } from './jobs';
import { getMinuteStatus, getSettings, getStoredProject, type AutopilotStage, type AutopilotState, type StoredProject } from './projectRepo';
import { projectsCol } from './projectStorage';
import { trackBackgroundWork } from './lifecycle';
import { HttpError } from './httpError';
import { planForWorkspace } from './plans';
import { log, withLogContext } from './log';
import { VOICES } from '../../src/data/mockData';
import { voiceAllowed } from '../../src/lib/voiceEngines';
import { defaultVoiceFor, mainSpeakerGender } from '../../src/lib/voiceCasting';
import { importVideoFromUrl, startTranscription, translateProject } from '../routes/projects';
import { chargedExtras, startDub } from '../routes/dub';
import { cancelJob } from '../routes/jobs';

/**
 * The autopilot: a dub an AI assistant asked for (tools in mcp/tools.ts) is carried from video to finished dub by the server itself,
 * through the same steps a person takes in the studio, each charged and refused exactly as there:
 *
 *   awaiting_upload | importing  →  analyzing (transcription job)  →  translating  →  dubbing (dub job)  →  done | failed | cancelled
 *
 * The state lives on the project (`project.autopilot`), each step moves it on with a compare-and-set, and one process at a time
 * works a project (a lease). Nothing has to stay running: a step is resumed by whatever comes next (the upload arriving, the
 * transcription settling, the assistant asking for status) and by a sweep every minute, so a restart only delays a dub.
 */

const LEASE_MS = 2 * 60 * 1000;
// A link's download has its own lease, so the upload that lands at its end can wake the autopilot while it is held.
const importLease = (projectId: string) => `autopilot-import:${projectId}`;
const stepLease = (projectId: string) => `autopilot:${projectId}`;
// How long an upload link waits for a video before the request is dropped.
export const UPLOAD_WAIT_MS = 24 * 60 * 60 * 1000;
// A download whose lease lapsed this long ago was cut short by a restart.
const STALE_IMPORT_MS = 3 * 60 * 1000;
// The sweep looks at autopilots that have not moved for this long; an active one is moved along by its own events.
const SWEEP_IDLE_MS = 60 * 1000;

const OPEN_STAGES: AutopilotStage[] = ['awaiting_upload', 'importing', 'analyzing', 'translating', 'dubbing'];
const now = () => new Date().toISOString();

/** A move from one of `from` to the fields in `patch`; false when the autopilot was elsewhere by then (cancelled, or moved on). */
async function transition(workspaceId: string, projectId: string, from: AutopilotStage[], patch: Partial<AutopilotState>): Promise<boolean> {
  const set: Record<string, unknown> = { 'autopilot.updatedAt': now() };
  const unset: Record<string, ''> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) unset[`autopilot.${key}`] = '';
    else set[`autopilot.${key}`] = value;
  }
  if (patch.stage && !OPEN_STAGES.includes(patch.stage)) set['autopilot.open'] = false;
  const result = await projectsCol().updateOne(
    { _id: projectId, workspaceId, 'autopilot.open': true, 'autopilot.stage': { $in: from } },
    { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) }
  );
  return result.modifiedCount === 1;
}

async function fail(workspaceId: string, projectId: string, from: AutopilotStage[], error: { code: string; message: string }): Promise<void> {
  if (await transition(workspaceId, projectId, from, { stage: 'failed', error })) log.warn('autopilot_failed', { projectId, code: error.code });
}

function describeError(err: unknown, fallback: { code: string; message: string }): { code: string; message: string } {
  if (err instanceof HttpError) return { code: err.code, message: err.message };
  if (err instanceof JobConflictError) return { code: 'JOB_ALREADY_RUNNING', message: 'Someone started work on this project in the studio, so the automatic dub stopped. Finish it there.' };
  return fallback;
}

// The common ways a link fails, said so the person knows what to send instead.
function describeImportError(err: unknown): { code: string; message: string } {
  const plain = describeError(err, { code: 'IMPORT_FAILED', message: 'The video could not be fetched from that link.' });
  if (plain.code === 'UNSUPPORTED_MEDIA' || plain.code === 'MEDIA_UNREADABLE') {
    return { code: plain.code, message: 'That link does not lead straight to a video file (a viewer page such as Google Drive or YouTube does not work). Use a direct download link, or upload the file with the upload link instead.' };
  }
  return plain;
}

export interface AutopilotRequest {
  languages: string[];
  voiceId?: string;
  translationStyle?: AutopilotState['translationStyle'];
  requestedBy: string;
  via: string;
  videoUrl?: string;
}

/** Starts the autopilot on a new project: it waits for an upload, or fetches the link straight away. */
export async function beginAutopilot(workspaceId: string, projectId: string, request: AutopilotRequest): Promise<AutopilotState> {
  const at = now();
  let sourceHost: string | undefined;
  try {
    sourceHost = request.videoUrl ? new URL(request.videoUrl).host : undefined;
  } catch {
    sourceHost = undefined;
  }
  const state: AutopilotState = {
    open: true,
    stage: request.videoUrl ? 'importing' : 'awaiting_upload',
    languages: request.languages,
    ...(request.voiceId ? { voiceId: request.voiceId } : {}),
    ...(request.translationStyle ? { translationStyle: request.translationStyle } : {}),
    requestedBy: request.requestedBy,
    via: request.via,
    ...(sourceHost ? { sourceHost } : {}),
    createdAt: at,
    updatedAt: at,
  };
  await projectsCol().updateOne({ _id: projectId, workspaceId }, { $set: { autopilot: state } });
  if (request.videoUrl) void trackBackgroundWork(runImport(workspaceId, projectId, request.videoUrl));
  return state;
}

async function runImport(workspaceId: string, projectId: string, videoUrl: string): Promise<void> {
  const token = await acquireLease(importLease(projectId), LEASE_MS);
  if (!token) return;
  const stop = keepLeaseAlive(importLease(projectId), token, LEASE_MS);
  try {
    // Once the video is in, the upload hook in routes/projects.ts wakes the autopilot.
    await importVideoFromUrl(workspaceId, projectId, videoUrl);
  } catch (err) {
    if (!(err instanceof HttpError)) log.error('autopilot_import_failed', err, { projectId });
    await fail(workspaceId, projectId, ['importing'], describeImportError(err));
  } finally {
    stop();
    await releaseLease(importLease(projectId), token).catch(() => undefined);
  }
}

/** Stops an autopilot and any job it started (a queued dub is refunded in full, a running one refunds what it had not rendered). */
export async function cancelAutopilot(workspaceId: string, projectId: string): Promise<boolean> {
  const stored = await getStoredProject(workspaceId, projectId);
  const autopilot = stored?.autopilot;
  if (!autopilot?.open) return false;
  const moved = await transition(workspaceId, projectId, OPEN_STAGES, { stage: 'cancelled', error: { code: 'CANCELLED', message: 'The dub was cancelled.' } });
  const job = autopilot.jobId ? await getJob(autopilot.jobId) : null;
  if (job) await cancelJob(job);
  return moved;
}

// Asked to advance while another call here was advancing the same project: it goes round once more when that one is done.
const again = new Set<string>();

/** Moves an autopilot on as far as it can go now. Safe to call any time, from anywhere, as often as wanted. */
export async function advanceAutopilot(workspaceId: string, projectId: string): Promise<void> {
  for (let round = 0; round < 5; round++) {
    const token = await acquireLease(stepLease(projectId), LEASE_MS);
    if (!token) {
      again.add(projectId);
      return;
    }
    const stop = keepLeaseAlive(stepLease(projectId), token, LEASE_MS);
    try {
      await withLogContext({ projectId, workspaceId }, () => step(workspaceId, projectId));
    } catch (err) {
      log.error('autopilot_step_failed', err, { projectId });
    } finally {
      stop();
      await releaseLease(stepLease(projectId), token).catch(() => undefined);
    }
    if (!again.delete(projectId)) return;
  }
}

async function step(workspaceId: string, projectId: string): Promise<void> {
  const stored = await getStoredProject(workspaceId, projectId);
  const autopilot = stored?.autopilot;
  if (!stored || !autopilot?.open) return;
  const age = (iso: string) => Date.now() - new Date(iso).getTime();

  switch (autopilot.stage) {
    case 'awaiting_upload':
    case 'importing': {
      if (stored.videoStoragePath) return startAnalysis(workspaceId, stored, autopilot);
      if (autopilot.stage === 'awaiting_upload' && age(autopilot.createdAt) > UPLOAD_WAIT_MS) {
        return fail(workspaceId, projectId, ['awaiting_upload'], { code: 'UPLOAD_TIMEOUT', message: 'No video was uploaded within 24 hours, so this dub request was dropped. Ask for it again.' });
      }
      if (autopilot.stage === 'importing' && age(autopilot.updatedAt) > STALE_IMPORT_MS && !(await isLeaseHeld(importLease(projectId)))) {
        return fail(workspaceId, projectId, ['importing'], { code: 'IMPORT_INTERRUPTED', message: 'Fetching the video was interrupted by a server restart. Ask for the dub again.' });
      }
      return;
    }
    case 'analyzing': {
      const job = autopilot.jobId ? await getJob(autopilot.jobId) : null;
      if (!job) return fail(workspaceId, projectId, ['analyzing'], { code: 'ANALYSIS_FAILED', message: 'Analysis failed. Ask for the dub again.' });
      if (!job.settled) return;
      if (job.status !== 'completed') {
        const cancelled = job.status === 'cancelled' && job.errorCode === 'CANCELLED';
        return fail(workspaceId, projectId, ['analyzing'], {
          code: job.errorCode || 'ANALYSIS_FAILED',
          message: cancelled ? 'Analysis was cancelled.' : job.userMessage || 'Analysis failed. Ask for the dub again.',
        });
      }
      if (!(await transition(workspaceId, projectId, ['analyzing'], { stage: 'translating', jobId: undefined }))) return;
      return translateAndDub(workspaceId, projectId, autopilot);
    }
    case 'translating':
      // Reached only when the process translating it stopped (its lease lapsed): translations already made are reused, not bought again.
      return translateAndDub(workspaceId, projectId, autopilot);
    case 'dubbing': {
      const job = autopilot.jobId ? await getJob(autopilot.jobId) : null;
      if (!job) return fail(workspaceId, projectId, ['dubbing'], { code: 'DUB_FAILED', message: 'Dubbing failed. Ask for the dub again.' });
      if (!job.settled) return;
      if (job.status === 'completed' || job.status === 'partially_completed') {
        await transition(workspaceId, projectId, ['dubbing'], { stage: 'done' });
        return;
      }
      if (job.status === 'cancelled') {
        await transition(workspaceId, projectId, ['dubbing'], { stage: 'cancelled', error: { code: 'CANCELLED', message: job.userMessage || 'The dub was cancelled.' } });
        return;
      }
      return fail(workspaceId, projectId, ['dubbing'], { code: job.errorCode || 'DUB_FAILED', message: job.userMessage || 'Dubbing failed. Ask for the dub again.' });
    }
    default:
      return;
  }
}

const roundUp = (minutes: number) => Math.ceil(minutes * 10 - 1e-9) / 10;

async function startAnalysis(workspaceId: string, stored: StoredProject, autopilot: AutopilotState): Promise<void> {
  // Every language is a full video's worth of minutes. The dub is checked for all of them before the (paid) analysis, so a request
  // the allowance cannot cover stops here with the numbers, instead of after analysis and translation were bought for nothing.
  const [{ rate }, minutes] = await Promise.all([chargedExtras(workspaceId, autopilot.requestedBy), getMinuteStatus(workspaceId)]);
  const needed = roundUp((stored.videoDuration / 60) * rate * autopilot.languages.length);
  const left = Math.max(0, roundUp(minutes.limit - minutes.used));
  if (needed > left) {
    const count = autopilot.languages.length;
    return fail(workspaceId, stored.id, ['awaiting_upload', 'importing'], {
      code: 'QUOTA_EXCEEDED',
      message: `Dubbing this ${roundUp(stored.videoDuration / 60)}-minute video into ${count} language${count === 1 ? '' : 's'} needs ${needed} min, and ${left} min are left on the ${minutes.planName} plan. Ask for fewer languages, or request more minutes on the Usage page.`,
    });
  }
  try {
    const { job, run } = await startTranscription(workspaceId, autopilot.requestedBy, stored.id);
    if (!(await transition(workspaceId, stored.id, ['awaiting_upload', 'importing'], { stage: 'analyzing', jobId: job.id }))) {
      // Cancelled between the check and now.
      await requestCancel(job.id);
      return;
    }
    void trackBackgroundWork(run.then(() => advanceAutopilot(workspaceId, stored.id)));
  } catch (err) {
    if (!(err instanceof HttpError) && !(err instanceof JobConflictError)) log.error('autopilot_analysis_start_failed', err, { projectId: stored.id });
    await fail(workspaceId, stored.id, ['awaiting_upload', 'importing'], describeError(err, { code: 'ANALYSIS_FAILED', message: 'Analysis could not start. Ask for the dub again.' }));
  }
}

// Each language gets a voice of the main speaker's gender (as the studio seeds it), unless the assistant asked for a voice.
async function voicesFor(workspaceId: string, stored: StoredProject, autopilot: AutopilotState): Promise<{ voiceId?: string; languageVoiceMap?: Record<string, string> }> {
  if (autopilot.voiceId) return { voiceId: autopilot.voiceId, languageVoiceMap: Object.fromEntries(autopilot.languages.map((code) => [code, autopilot.voiceId!])) };
  const [{ voiceEngines }, settings] = await Promise.all([planForWorkspace(workspaceId), getSettings(autopilot.requestedBy)]);
  const allowed = VOICES.filter((v) => voiceAllowed(v, voiceEngines));
  const gender = mainSpeakerGender(stored.transcriptSegments, stored.speakerProfiles);
  const languageVoiceMap: Record<string, string> = {};
  for (const code of autopilot.languages) {
    const voice = defaultVoiceFor(code, gender, allowed);
    if (voice) languageVoiceMap[code] = voice.id;
  }
  return { voiceId: languageVoiceMap[autopilot.languages[0]] ?? settings.preferences.defaultVoiceId, languageVoiceMap };
}

async function translateAndDub(workspaceId: string, projectId: string, autopilot: AutopilotState): Promise<void> {
  try {
    const translated = await translateProject(workspaceId, autopilot.requestedBy, projectId, {
      targetLanguageCodes: autopilot.languages,
      ...(autopilot.translationStyle ? { style: autopilot.translationStyle } : {}),
    });
    const voices = await voicesFor(workspaceId, translated, autopilot);
    // Keyed to this request, so a retry after a restart between charging and recording the job replays it instead of charging twice.
    const { job } = await startDub(workspaceId, autopilot.requestedBy, projectId, { ...voices, languages: autopilot.languages }, `autopilot:${projectId}:${autopilot.createdAt}`);
    if (!(await transition(workspaceId, projectId, ['translating'], { stage: 'dubbing', jobId: job.id }))) await requestCancel(job.id);
  } catch (err) {
    if (!(err instanceof HttpError) && !(err instanceof JobConflictError)) log.error('autopilot_translate_failed', err, { projectId });
    await fail(workspaceId, projectId, ['translating'], describeError(err, { code: 'TRANSLATION_FAILED', message: 'Translation failed. Ask for the dub again.' }));
  }
}

/** Moves on every autopilot that has sat still for a minute (its event was lost to a restart, or it waits on a job). Run once a minute. */
export async function sweepAutopilots(limit = 200): Promise<number> {
  const idleSince = new Date(Date.now() - SWEEP_IDLE_MS).toISOString();
  // One waiting for an upload is woken by the upload itself; the sweep only drops it once the wait is over.
  const uploadLapsed = new Date(Date.now() - UPLOAD_WAIT_MS).toISOString();
  const docs = await projectsCol()
    .find(
      {
        'autopilot.open': true,
        $or: [
          { 'autopilot.stage': { $in: OPEN_STAGES.filter((s) => s !== 'awaiting_upload') }, 'autopilot.updatedAt': { $lt: idleSince } },
          { 'autopilot.stage': 'awaiting_upload', 'autopilot.createdAt': { $lt: uploadLapsed } },
        ],
      },
      { projection: { _id: 1, workspaceId: 1 } }
    )
    .limit(limit)
    .toArray();
  for (const doc of docs) await advanceAutopilot(doc.workspaceId, String(doc._id));
  return docs.length;
}

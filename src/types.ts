/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export type NavigationTab =
  | 'dashboard'
  | 'dubbing'
  | 'text-to-voice'
  | 'history'
  | 'workspace'
  | 'team'
  | 'glossary'
  | 'usage'
  | 'settings'
  | 'not-found';

export type DubbingStep = 'upload' | 'understand' | 'localize' | 'voice' | 'export';

export type TranslationStyle = 'natural' | 'literal' | 'professional' | 'casual' | 'marketing';

export type VoiceEmotion = 'neutral' | 'friendly' | 'energetic' | 'professional' | 'empathetic';

export type VoiceCategory = 'indian' | 'professional' | 'conversational' | 'narration' | 'expressive';

export type ProjectStatus = 'draft' | 'processing' | 'completed' | 'failed';

export interface Language {
  code: string;
  name: string;
  nativeName: string;
  flag: string;
  category: 'indian' | 'global' | 'asian';
  isPopular?: boolean;
  bcp47: string; // for speech synthesis
  /**
   * Set on a dialect or regional language with no word-timing model of its own: the forced
   * aligner uses this related language's model, which shares its script (e.g. 'hi' for
   * Bhojpuri). Voices still speak the dialect itself.
   */
  baseCode?: string;
}

/**
 * The Google model that voices a built-in voice. It decides how the voice sounds, what it
 * costs, and which plans may use it (Plan.voiceEngines).
 */
export type VoiceEngine = 'gemini-flash-lite' | 'gemini-flash' | 'chirp' | 'gemini-2.5-flash';

export interface Voice {
  id: string;
  name: string;
  gender: 'male' | 'female' | 'non-binary';
  languageCode: string;
  languageName: string;
  accent: string;
  category: VoiceCategory;
  description: string;
  avatarUrl: string;
  sampleQuote: string;
  tags: string[];
  pitch: number;
  speed: number;
  provider: 'vertex';
  engine: VoiceEngine;
  providerVoice: {
    /** The persona's Google voice name (e.g. "Charon"), shared by Gemini-TTS and Chirp3-HD. */
    vertex: string;
  };
}

export interface TranscriptWord {
  text: string;
  start: number; // in seconds
  end: number; // in seconds
}

export interface TranscriptSegment {
  id: string;
  startTime: number; // in seconds
  endTime: number; // in seconds
  text: string;
  speaker: string;
  wordsCount: number;
  confidence: number;
  /** Per-word timing within this segment — proportionally estimated from Gemini's segment-level timestamps (Vertex has no native word-level ASR). Refined further by forced alignment when available. Drives karaoke-style caption highlighting. */
  words?: TranscriptWord[];
  /** How the line is spoken in the original (e.g. "excited and fast"), heard by the transcription model; steers the dubbed voice's delivery. */
  delivery?: string;
  /** The same words with the laughs and sighs heard in the original marked inline (e.g. "[laughing] No way!"), so the dub performs them too. */
  performance?: string;
}

/** Who a detected speaker is, heard by transcription; drives voice casting and gendered grammar in translation. */
export interface SpeakerProfile {
  gender: 'male' | 'female' | 'unknown';
  age?: 'child' | 'young' | 'adult' | 'senior';
}

/** Why a line deserves a reviewer's look: text flags are recomputed on every save, render flags come from the line's last dub. */
export type QaFlag = 'untranslated' | 'wrong_script' | 'glossary' | 'condensed' | 'rushed' | 'overflow' | 'director';

export interface LocalizedSegment {
  id: string;
  segmentId: string;
  startTime: number;
  endTime: number;
  speaker: string;
  sourceText: string;
  translatedText: string;
  isEdited?: boolean;
  /** Delivery direction for the dubbed voice; starts as the original line's delivery and can be edited. */
  delivery?: string;
  qaFlags?: QaFlag[];
  /** What the AI review heard wrong in this line's last render (mispronounced word, flat delivery...); set with the `director` flag. */
  directorNote?: string;
  /** Server-owned fingerprint of what the last render spoke for this line; clients cannot set it. */
  renderKey?: string;
  /** Where the dubbed voice actually speaks this line in the last render (seconds). Captions follow these; server-owned. */
  dubStartTime?: number;
  dubEndTime?: number;
}

/** What a scan of sampled frames found on screen; a face means every line is fitted to the speaker's mouth. */
export interface FaceScan {
  /** Frames sampled across the video, and how many of them showed a face. */
  sampledFrames: number;
  framesWithFace: number;
  /** Most faces seen in a single frame. */
  maxFaces: number;
  /** Median share of the frame the main face covers (0..1), over frames that had one. */
  medianFaceArea: number;
  /** Share of face frames where the face looks towards the camera. */
  frontalRatio: number;
  /** A clear face is on screen for a good part of the video. */
  hasFaces: boolean;
  /** The clearest face seen: where (seconds) and its box as fractions of the frame [x1, y1, x2, y2]. */
  best?: { time: number; box: [number, number, number, number] };
  scannedAt: string;
}

/** How one language's last render came out, for the export screen's quality panel. */
export interface RenderReport {
  background: 'separated' | 'ducked';
  channels: 'stereo' | 'mono';
  /** Spoken lines, and how many of them start and end with the original speaker's mouth. */
  lines: number;
  inSync: number;
  condensed: number;
  rushed: number;
  overflow: number;
  /** Lines whose start was snapped to the measured onset of the original speech. */
  onsetsSnapped: number;
  renderedAt: string;
}

/** Lines of a rendered language that changed since its last render, and what re-rendering just those costs. */
export interface RetakeInfo {
  changedLineIds: string[];
  seconds: number;
  minutes: number;
}

/** A user's own defaults, saved to their account so they follow them to every device. */
export interface UserPreferences {
  /** Languages a new dub starts with already selected; empty means pick them each time. */
  defaultTargetLanguages: string[];
  defaultVoiceId: string;
  translationStyle: TranslationStyle;
  adaptExpressions: boolean;
  voiceEmotion: VoiceEmotion;
  voiceSpeed: number;
  /** Voice lines with emotion and delivery (Gemini-TTS); off uses the steadier standard voices. */
  expressiveVoices: boolean;
  separateBackground: boolean;
  /** Whether video downloads start with captions burned in. */
  burnCaptions: boolean;
  /** Paid extra, off by default: an AI reviewer listens to every rendered line against the original and re-records the ones that came out wrong. */
  aiReview: boolean;
  /** Paid extra, off by default: lines are voiced by the premium Gemini-TTS model (performs sighs, richer delivery; about twice the voice cost). */
  premiumVoices: boolean;
  /** Paid extra, off by default: a line that does not fit its slot is voiced again at a better pace before any time-stretching. */
  paceRetakes: boolean;
}

/** A workspace glossary term: `keep` terms (brand names) are never translated, `translate` terms use the given per-language rendering. */
export interface GlossaryEntry {
  id: string;
  term: string;
  mode: 'keep' | 'translate';
  /** Language code -> required translation, for `translate` terms. */
  translations?: Record<string, string>;
  /** How the voice should say the term (a phonetic respelling), in every language. */
  spokenAs?: string;
  note?: string;
}

/**
 * One target language's slice of a project: its own translation, its own render, its own
 * progress. A project holds one of these per language it is being dubbed into.
 *
 * The transcript, the uploaded video, the voice and the separated background bed are all
 * shared across them — those are the expensive parts, and doing them once is the whole
 * point of dubbing several languages together rather than as separate projects.
 */
export interface LanguageOutput {
  languageCode: string;
  localizedSegments: LocalizedSegment[];
  /** Per-language, because one language can fail (no voice for it, provider outage) while the rest render fine. */
  status: ProjectStatus;
  progressPercent: number;
  message?: string;
  wordsCount?: number;
  dubbedAudioUrl?: string;
  finalDubbedVideoUrl?: string;
  /** How the last render of this language came out (sync, background). */
  renderReport?: RenderReport;
  /** The id embedded in this render's file, which traces a copy found elsewhere back here. */
  aiMarkId?: string;
}

/** A dub an AI assistant asked for over MCP, which the server carries through by itself. */
export interface ProjectAutopilot {
  stage: 'awaiting_upload' | 'importing' | 'analyzing' | 'translating' | 'dubbing' | 'done' | 'failed' | 'cancelled';
  /** The assistant's own name for itself, such as Claude or ChatGPT. */
  via: string;
  languages: string[];
  error?: { code: string; message: string };
}

export interface DubbingProject {
  id: string;
  title: string;
  autopilot?: ProjectAutopilot;
  videoUrl: string;
  videoThumbnailUrl: string;
  videoFileName: string;
  videoDuration: number; // in seconds
  videoResolution: string;
  videoFileSize: string;
  sourceLanguage: string;
  /**
   * The project's primary language. Always the first entry of `targetLanguages`, and the
   * one the top-level `localizedSegments` / `finalDubbedVideoUrl` / caption export refer
   * to — so everything written before multi-language dubbing keeps working unchanged.
   */
  targetLanguage: string;
  /** Every language this project dubs into, primary first. Absent on projects created before multi-language support; treat as `[targetLanguage]`. */
  targetLanguages?: string[];
  /** Per-language translation and render state, keyed by language code. */
  languageOutputs?: Record<string, LanguageOutput>;
  selectedVoiceId: string;
  translationStyle: TranslationStyle;
  adaptExpressions: boolean;
  /** Run speech/background separation so music and ambience keep playing *under* the dubbed voice, not just between lines. Opt-in. */
  separateBackground?: boolean;
  voiceSpeed: number;
  voicePitch: number;
  voiceEmotion: VoiceEmotion;
  transcriptSegments: TranscriptSegment[];
  localizedSegments: LocalizedSegment[];
  dubbedAudioUrl?: string;
  finalDubbedVideoUrl?: string;
  status: ProjectStatus;
  currentStep: DubbingStep;
  progressPercent: number;
  currentProcessingMessage?: string;
  createdAt: string;
  updatedAt: string;
  wordsCount: number;
  speakersCount: number;
  /** Speaker label -> who that speaker is (gender, age), as heard during analysis. Absent on projects analyzed before profiles existed. */
  speakerProfiles?: Record<string, SpeakerProfile>;
  /** Speaker label (e.g. "Speaker 1") -> voice id, for videos with more than one detected speaker. Falls back to selectedVoiceId when a speaker has no override. */
  speakerVoiceMap?: Record<string, string>;
  /**
   * Language code -> voice id: the main voice for that language, so a project can be
   * dubbed with (say) a male Hindi voice and a female Spanish one. Falls back to
   * `selectedVoiceId` for any language with no entry.
   */
  languageVoiceMap?: Record<string, string>;
  /**
   * Language code -> speaker label -> voice id. The most specific choice there is: which
   * voice a given speaker gets *in a given language*. Falls back through
   * `languageVoiceMap`, then `speakerVoiceMap`, then `selectedVoiceId`.
   */
  languageSpeakerVoiceMap?: Record<string, Record<string, string>>;
  /** Faces found on screen when the video was uploaded; absent until scanned. */
  faceScan?: FaceScan;
  /** The job (dub or analysis) currently running on this project, if any. */
  activeJobId?: string | null;
  /** Language code -> edits waiting to be rendered, for languages whose last render recorded line fingerprints. Computed by the server. */
  retakeInfo?: Record<string, RetakeInfo>;
  /** How many lines the transcript and each language have, kept by the server, so a list (which leaves the lines out) can tell how far a project got. */
  segmentCounts?: SegmentCounts;
  /** True for a project from a list: it carries no lines. Open it through projectService.get for the whole project. */
  summary?: boolean;
}

export interface SegmentCounts {
  transcript?: number;
  languages?: Record<string, number>;
  /** Set once every part has been counted (new projects, and older ones the first time they are listed). */
  complete?: boolean;
}

export interface TextToVoiceItem {
  id: string;
  title: string;
  scriptText: string;
  languageCode: string;
  voiceId: string;
  speed: number;
  pitch: number;
  emotion: VoiceEmotion;
  audioUrl?: string;
  duration: number;
  characterCount: number;
  wordCount: number;
  createdAt: string;
}

export interface SampleVideoPreset {
  id: string;
  title: string;
  description: string;
  duration: number; // in seconds
  durationFormatted: string;
  resolution: string;
  fileSize: string;
  detectedLanguage: string;
  speakerCount: number;
  videoUrl: string;
  thumbnailUrl: string;
}

export interface ToastMessage {
  id: string;
  title: string;
  description?: string;
  type: 'success' | 'error' | 'info' | 'warning';
  timestamp: number;
}

export interface UserUsageStats {
  /** Minutes dubbed this calendar month (resets on the 1st), or in total on a plan that does not renew. */
  minutesDubbed: number;
  minutesLimit: number;
  /** Whether the allowance refreshes every month; false for Free, whose minutes are a one-time total. */
  renewsMonthly: boolean;
  /** When this month's minutes refresh (ISO); set by the server, absent on a plan that does not renew. */
  resetsAt?: string;
  totalProjects: number;
  storageUsedMb: number;
  storageLimitMb: number;
  languagesUsed: number;
  wordsTranslated: number;
  /** The workspace plan's display name (Free, Starter, Enterprise), read from the plan in the database. */
  activePlan: string;
  planId: PlanId;
  /** Whether this plan lets its users switch on the paid extras. */
  paidExtrasAllowed: boolean;
  /** Extra allowance used per dubbed minute by each paid extra that is on (0.5 = a dubbed minute uses 1.5 min). */
  extraRates: Record<PaidExtra, number>;
  /** Whether this plan lets the workspace invite teammates. */
  teamInvites: boolean;
  /** The voice engines this plan can use; voices of the others are shown locked. */
  voiceEngines: VoiceEngine[];
  /** Whether this plan's dubs show the "Dubbed by Dubly Studio" label; every plan's dubs carry the AI tags in the file. */
  visibleWatermark: boolean;
  /** The largest source video accepted, and its longest length. */
  maxUploadMb: number;
  maxVideoMinutes: number;
}

export type PlanId = 'free' | 'starter' | 'enterprise';
export type PaidExtra = 'aiReview' | 'premiumVoices' | 'paceRetakes';

/** A workspace plan, stored in Firestore (`dublyPlans/{id}`) so its limits change without a deploy. */
export interface Plan {
  id: PlanId;
  name: string;
  /** The plan's allowance of dubbed minutes: each month, or in total when `renewsMonthly` is false. */
  minutesPerMonth: number;
  /** False for a one-time allowance (Free) that is never topped up; true for the monthly plans. */
  renewsMonthly: boolean;
  paidExtras: boolean;
  extraRates: Record<PaidExtra, number>;
  /** Whether workspace admins can invite teammates; without it the workspace is its owner alone. */
  teamInvites: boolean;
  /** The voice engines (models) the workspace's dubs and previews may use. */
  voiceEngines: VoiceEngine[];
  /** Whether this plan's dubs carry the visible "Dubbed by Dubly Studio" label. Every dub carries the AI metadata either way. */
  visibleWatermark: boolean;
}

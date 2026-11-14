import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Loader2, UploadCloud, XCircle } from 'lucide-react';
import type { DubbingProject } from '../types';
import { LANGUAGES } from '../data/mockData';
import { projectService } from '../services/projectService';

const MAX_BYTES = 500 * 1024 * 1024;
const languageName = (code: string) => LANGUAGES.find((l) => l.code === code)?.name || code;
const list = (names: string[]) => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

type Phase = { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ready' } | { kind: 'uploading'; fraction: number | null } | { kind: 'done' };

/**
 * The page an AI assistant gives out when someone asks it to dub a video without a link (GET /upload/<project>): pick the file and the
 * server carries the dub through by itself (server/lib/autopilot.ts). Signed in like the rest of the app, so only the workspace's members
 * can upload here.
 */
export const AutopilotUpload: React.FC<{ projectId: string }> = ({ projectId }) => {
  const [project, setProject] = useState<DubbingProject | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [dragging, setDragging] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    document.title = 'Upload a video to dub · Dubly';
    projectService.get(projectId).then(
      (p) => {
        setProject(p);
        setPhase(p.videoUrl ? { kind: 'done' } : { kind: 'ready' });
      },
      (err: Error) => setPhase({ kind: 'error', message: err.message })
    );
  }, [projectId]);

  const autopilot = project?.autopilot;
  const names = (autopilot?.languages ?? project?.targetLanguages ?? []).map(languageName);
  const closed = autopilot && (autopilot.stage === 'cancelled' || autopilot.stage === 'failed');

  const send = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > MAX_BYTES) {
      setPhase({ kind: 'error', message: 'That file is over 500 MB. Use a shorter or smaller video.' });
      return;
    }
    if (!/^video\//.test(file.type) && !/\.(mp4|mov|webm|m4v)$/i.test(file.name)) {
      setPhase({ kind: 'error', message: 'Pick a video file: MP4, MOV or WebM.' });
      return;
    }
    setPhase({ kind: 'uploading', fraction: null });
    try {
      const updated = await projectService.uploadVideo(projectId, file, (fraction) => setPhase({ kind: 'uploading', fraction }));
      setProject(updated);
      setPhase({ kind: 'done' });
    } catch (err) {
      setPhase({ kind: 'error', message: (err as Error).message });
    }
  };

  return (
    <div className="min-h-screen bg-background flex items-center justify-center px-4 py-8">
      <div className="w-full max-w-lg glass-panel rounded-3xl p-7 sm:p-8 space-y-6 shadow-lg">
        <div className="text-center space-y-2">
          <span className="text-[11px] font-bold uppercase tracking-wider text-[#94A3B8]">{autopilot ? `Asked by ${autopilot.via}` : 'Dubly'}</span>
          <h1 className="text-xl font-extrabold text-[#0F172A] tracking-tight">{project?.title || 'Upload a video to dub'}</h1>
          {names.length > 0 && (
            <p className="text-sm text-[#64748B]">
              It will be dubbed into <span className="font-semibold text-[#0F172A]">{list(names)}</span>.
            </p>
          )}
        </div>

        {phase.kind === 'loading' && (
          <div className="flex items-center justify-center gap-2 text-sm text-[#64748B] py-8">
            <Loader2 className="w-4 h-4 animate-spin" /> Loading…
          </div>
        )}

        {closed && phase.kind !== 'done' && (
          <div className="flex gap-2 p-4 rounded-2xl bg-slate-50 border border-[#E2E8F0] text-sm text-[#475569]">
            <XCircle className="w-5 h-5 text-[#94A3B8] shrink-0" />
            <span>{autopilot?.error?.message ?? 'This dub request is closed.'} Ask your assistant to start a new one.</span>
          </div>
        )}

        {!closed && (phase.kind === 'ready' || phase.kind === 'error') && (
          <>
            <button
              type="button"
              onClick={() => input.current?.click()}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                void send(e.dataTransfer.files?.[0]);
              }}
              className={`w-full rounded-2xl border-2 border-dashed p-8 flex flex-col items-center gap-3 transition-colors ${
                dragging ? 'border-[#F05637] bg-[#F05637]/5' : 'border-[#CBD5E1] hover:border-[#F05637]/60 bg-white'
              }`}
            >
              <UploadCloud className="w-9 h-9 text-[#F05637]" />
              <span className="text-sm font-semibold text-[#0F172A]">Drop the video here, or choose it</span>
              <span className="text-xs text-[#64748B]">MP4, MOV or WebM · up to 500 MB and 60 minutes</span>
            </button>
            <input ref={input} type="file" accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm,.m4v" className="hidden" onChange={(e) => void send(e.target.files?.[0])} />
            {phase.kind === 'error' && <p className="text-xs text-center text-rose-600">{phase.message}</p>}
          </>
        )}

        {phase.kind === 'uploading' && (
          <div className="space-y-3 py-4">
            <div className="flex items-center justify-between text-xs font-semibold text-[#0F172A]">
              <span className="flex items-center gap-2">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#F05637]" /> Uploading and checking the video…
              </span>
              {phase.fraction !== null && <span>{Math.round(phase.fraction * 100)}%</span>}
            </div>
            <div className="h-2 rounded-full bg-[#E2E8F0] overflow-hidden">
              <div className="h-full bg-[#F05637] transition-all" style={{ width: `${phase.fraction === null ? 35 : Math.max(4, phase.fraction * 100)}%` }} />
            </div>
            <p className="text-[11px] text-[#94A3B8] text-center">Keep this page open until the upload finishes.</p>
          </div>
        )}

        {phase.kind === 'done' && (
          <div className="space-y-4 text-center">
            <CheckCircle2 className="w-12 h-12 text-emerald-600 mx-auto" />
            <div className="space-y-1">
              <p className="text-sm font-semibold text-[#0F172A]">{autopilot ? 'Video received. Dubly is dubbing it now.' : 'This project already has its video.'}</p>
              {autopilot && <p className="text-xs text-[#64748B]">You can close this page. Ask {autopilot.via} how the dub is going, or follow it in Dubly.</p>}
            </div>
            <a href={`/projects/${projectId}`} className="inline-flex items-center justify-center px-4 py-2.5 rounded-xl border border-[#E2E8F0] text-sm font-semibold text-[#0F172A] hover:bg-[#F8FAFC]">
              Open in Dubly
            </a>
          </div>
        )}
      </div>
    </div>
  );
};

import React, { useEffect, useState } from 'react';
import { AlertTriangle, Check, Loader2, Plug, X } from 'lucide-react';
import { apiGet, apiPost } from '../lib/apiClient';

interface ConsentDetails {
  clientName: string;
  redirectTo: string;
  redirectKind: 'web' | 'loopback' | 'app';
  expiresAt: string;
  account: { email?: string };
  workspace: { name: string };
}

// What the tools in server/mcp/tools.ts can and cannot do; keep the two lists true to them.
const CAN = [
  'Dub videos you upload or link to, using this workspace’s minutes',
  'See the workspace’s projects, transcripts and translations',
  'Fix translated lines and re-voice them',
  'Make 24-hour watch links for finished dubs',
];
const CANNOT = 'It cannot delete projects, manage your team, or change your settings.';

/**
 * The consent screen an AI assistant sends the person to (GET /oauth/authorize → /connect/<request>). Only reached signed in: the app
 * shows its sign-in first and keeps this address. Allowing or declining sends the browser back to the assistant.
 */
export const ConnectConsent: React.FC<{ requestId: string; onSignOut: () => void }> = ({ requestId, onSignOut }) => {
  const [details, setDetails] = useState<ConsentDetails | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'allow' | 'deny' | null>(null);

  useEffect(() => {
    document.title = 'Connect an AI assistant · Dubly';
    apiGet<ConsentDetails>(`/api/oauth/requests/${encodeURIComponent(requestId)}`).then(setDetails, (err: Error) => setError(err.message));
  }, [requestId]);

  const decide = async (allow: boolean) => {
    setBusy(allow ? 'allow' : 'deny');
    try {
      const { redirectTo } = await apiPost<{ redirectTo: string }>(`/api/oauth/requests/${encodeURIComponent(requestId)}/decision`, { allow });
      window.location.assign(redirectTo);
    } catch (err) {
      setError((err as Error).message);
      setBusy(null);
    }
  };

  return (
    <div className="min-h-screen bg-background flex items-center justify-center px-4 py-8">
      <div className="w-full max-w-md glass-panel rounded-3xl p-7 sm:p-8 space-y-6 shadow-lg">
        <div className="flex justify-center">
          <div className="w-14 h-14 rounded-2xl bg-[#F05637]/10 flex items-center justify-center">
            <Plug className="w-6 h-6 text-[#F05637]" />
          </div>
        </div>

        {!details && !error && (
          <div className="flex items-center justify-center gap-2 text-sm text-[#64748B] py-6">
            <Loader2 className="w-4 h-4 animate-spin" /> Loading…
          </div>
        )}

        {error && !details && (
          <div className="text-center space-y-2">
            <h1 className="text-lg font-bold text-[#0F172A]">This request cannot be used</h1>
            <p className="text-sm text-[#64748B]">{error}</p>
          </div>
        )}

        {details && (
          <>
            <div className="text-center space-y-2">
              <h1 className="text-xl font-extrabold text-[#0F172A] tracking-tight">Connect {details.clientName} to Dubly?</h1>
              <p className="text-xs text-[#64748B]">
                “{details.clientName}” is the name the app gave itself. It will work as you in <span className="font-semibold text-[#0F172A]">{details.workspace.name}</span>.
              </p>
            </div>

            <div className="rounded-2xl border border-[#E2E8F0] bg-white p-4 space-y-3">
              <span className="text-[11px] font-bold uppercase tracking-wider text-[#94A3B8]">It will be able to</span>
              <ul className="space-y-2">
                {CAN.map((item) => (
                  <li key={item} className="flex gap-2 text-sm text-[#0F172A]">
                    <Check className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                    {item}
                  </li>
                ))}
              </ul>
              <p className="text-xs text-[#64748B]">{CANNOT}</p>
            </div>

            {details.redirectKind !== 'web' && (
              <div className="flex gap-2 p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-800">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>
                  {details.redirectKind === 'loopback'
                    ? 'This app runs on your own computer. Allow it only if you just started connecting it yourself.'
                    : 'This app opens on your device. Allow it only if you just started connecting it yourself.'}
                </span>
              </div>
            )}

            <p className="text-xs text-center text-[#64748B]">
              Afterwards you go back to <span className="font-semibold text-[#0F172A]">{details.redirectTo}</span>.
            </p>

            {error && <p className="text-xs text-center text-rose-600">{error}</p>}

            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void decide(false)}
                className="flex items-center justify-center gap-2 py-2.5 rounded-xl border border-[#E2E8F0] text-sm font-semibold text-[#0F172A] hover:bg-[#F8FAFC] disabled:opacity-60"
              >
                {busy === 'deny' ? <Loader2 className="w-4 h-4 animate-spin" /> : <X className="w-4 h-4" />}
                Cancel
              </button>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void decide(true)}
                className="flex items-center justify-center gap-2 py-2.5 rounded-xl bg-[#F05637] hover:bg-[#D94B2E] text-white text-sm font-semibold shadow-sm disabled:opacity-60"
              >
                {busy === 'allow' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                Allow
              </button>
            </div>

            <div className="text-[11px] text-center text-[#94A3B8] space-y-1">
              <p>
                Signed in as {details.account.email}.{' '}
                <button type="button" onClick={onSignOut} className="font-semibold text-[#64748B] hover:text-[#0F172A] underline-offset-2 hover:underline">
                  Not you?
                </button>
              </p>
              <p>You can disconnect it any time in Settings → AI assistants.</p>
            </div>
          </>
        )}
      </div>
    </div>
  );
};

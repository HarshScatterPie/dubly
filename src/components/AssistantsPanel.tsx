import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Check, ChevronDown, Copy, ExternalLink, Loader2, Plug, Terminal, Unplug } from 'lucide-react';
import { apiDelete, apiGet } from '../lib/apiClient';
import { copyText } from '../lib/clipboard';
import {
  CHATGPT_ADVANCED_SETTINGS,
  CHATGPT_APPS_SETTINGS,
  claudeCodeCommand,
  claudeConnectLink,
  cursorInstallLink,
  GEMINI_CLI_AUTH,
  geminiCliCommand,
  genericConfig,
  isPrivateHost,
  mcpServerUrl,
  vscodeInstallLink,
} from '../lib/mcpLinks';
import { ConfirmDialog } from './ConfirmDialog';

interface Connection {
  id: string;
  clientName: string;
  redirectTo: string;
  connectedAt: string;
  lastUsedAt: string;
}

const when = (iso: string) => {
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (minutes < 2) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
};

const CopyButton: React.FC<{ copied: boolean; onCopy: () => void; label?: string }> = ({ copied, onCopy, label = 'Copy' }) => (
  <button
    type="button"
    onClick={onCopy}
    className="flex items-center gap-1.5 px-3 py-2 rounded-xl border border-[#E2E8F0] bg-white text-xs font-semibold text-[#0F172A] hover:bg-[#F8FAFC] shrink-0"
  >
    {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
    {copied ? 'Copied' : label}
  </button>
);

const Code: React.FC<{ text: string; copied: boolean; onCopy: () => void }> = ({ text, copied, onCopy }) => (
  <div className="flex items-start gap-2">
    <code className="flex-1 min-w-0 px-3 py-2 rounded-xl bg-[#0F172A] text-[#E2E8F0] text-[11px] font-mono overflow-x-auto whitespace-pre">{text}</code>
    <CopyButton copied={copied} onCopy={onCopy} />
  </div>
);

// A monogram in the assistant's colour; no logos.
const Mark: React.FC<{ letter: string; color: string }> = ({ letter, color }) => (
  <span className="w-10 h-10 rounded-2xl flex items-center justify-center text-white text-base font-extrabold shrink-0 shadow-sm" style={{ backgroundColor: color }} aria-hidden>
    {letter}
  </span>
);

const Steps: React.FC<{ children: React.ReactNode }> = ({ children }) => <ol className="space-y-1.5 text-xs text-[#475569] list-decimal pl-4 marker:text-[#94A3B8] marker:font-semibold">{children}</ol>;

const primaryButton =
  'flex items-center justify-center gap-2 w-full px-4 py-2.5 rounded-xl bg-[#F05637] hover:bg-[#D94B2E] text-white text-sm font-semibold shadow-sm transition-colors';
const textLink = 'font-semibold text-[#F05637] hover:text-[#D94B2E] underline-offset-2 hover:underline';

/**
 * Settings → AI assistants: connect Dubly to Claude, ChatGPT, Gemini or any MCP app, and see or end the connections this account has.
 * Each assistant signs in through Dubly's own consent screen (/connect/…), so nothing here hands out a key.
 */
export const AssistantsPanel: React.FC<{ onShowToast: (title: string, desc?: string, type?: 'success' | 'info' | 'error') => void }> = ({ onShowToast }) => {
  const url = mcpServerUrl(window.location.origin);
  const privateAddress = isPrivateHost(window.location.hostname);
  const [copied, setCopied] = useState<string | null>(null);
  const [connections, setConnections] = useState<Connection[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [showOther, setShowOther] = useState(false);
  const [confirming, setConfirming] = useState<Connection | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);

  const copy = (key: string, text: string) => {
    void copyText(text).then((ok) => {
      if (!ok) {
        onShowToast('Could Not Copy', 'Select the text and copy it yourself.', 'error');
        return;
      }
      setCopied(key);
      window.setTimeout(() => setCopied((current) => (current === key ? null : current)), 2500);
    });
  };

  const load = useCallback(() => {
    apiGet<{ connections: Connection[] }>('/api/oauth/connections').then(
      (res) => {
        setConnections(res.connections);
        setLoadFailed(false);
      },
      () => setLoadFailed(true)
    );
  }, []);

  // Coming back from the assistant's tab is when a new connection appears.
  useEffect(() => {
    load();
    window.addEventListener('focus', load);
    return () => window.removeEventListener('focus', load);
  }, [load]);

  const disconnect = async (connection: Connection) => {
    setConfirming(null);
    setRemoving(connection.id);
    try {
      await apiDelete(`/api/oauth/connections/${encodeURIComponent(connection.id)}`);
      setConnections((list) => list?.filter((c) => c.id !== connection.id) ?? null);
      onShowToast('Disconnected', `${connection.clientName} can no longer use your Dubly account.`, 'success');
    } catch (err) {
      onShowToast('Could Not Disconnect', (err as Error).message, 'error');
    } finally {
      setRemoving(null);
    }
  };

  return (
    <>
      <div className="px-5 sm:px-6 py-5 space-y-4">
        <p className="text-sm text-[#475569]">
          Connect once, then just ask your assistant, for example: <span className="font-semibold text-[#0F172A]">“Dub lesson-1.mp4 into Hindi and Tamil.”</span> It dubs in this
          workspace with its minutes, after you approve it on a Dubly screen.
        </p>
        <div className="space-y-1.5">
          <span className="text-[11px] font-bold uppercase tracking-wider text-[#94A3B8]">Dubly's MCP address</span>
          <Code text={url} copied={copied === 'url'} onCopy={() => copy('url', url)} />
        </div>
        {privateAddress && (
          <div className="flex gap-2 p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-800">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>
              You opened Dubly at a private address, which assistants on the internet (Claude, ChatGPT) cannot reach. Open Dubly at its public address and connect from there. Apps
              on this computer, such as Gemini CLI or Claude Code, can use this one.
            </span>
          </div>
        )}
      </div>

      <div className="px-5 sm:px-6 py-5 grid grid-cols-1 md:grid-cols-3 gap-4">
        {/* Claude: its install link opens the Add connector dialog already filled in. */}
        <div className="rounded-2xl border border-[#E2E8F0] bg-white p-4 flex flex-col gap-3">
          <div className="flex items-center gap-3">
            <Mark letter="C" color="#D97757" />
            <div>
              <h4 className="text-sm font-bold text-[#0F172A]">Claude</h4>
              <p className="text-[11px] text-[#64748B]">claude.ai, Desktop and mobile</p>
            </div>
          </div>
          <a href={claudeConnectLink(url)} target="_blank" rel="noopener noreferrer" className={primaryButton}>
            <Plug className="w-4 h-4" />
            Connect with Claude
          </a>
          <Steps>
            <li>Claude opens with Dubly already filled in. Confirm it there.</li>
            <li>Sign in when Claude asks, and approve Dubly on the screen that opens.</li>
          </Steps>
          <p className="text-[11px] text-[#94A3B8] mt-auto">
            Team or Enterprise plan? An owner{' '}
            <a href={claudeConnectLink(url, true)} target="_blank" rel="noopener noreferrer" className={textLink}>
              adds it for the organization
            </a>
            , then each person connects it.
          </p>
        </div>

        {/* ChatGPT: no install link, so the address goes on the clipboard and its Apps settings open. */}
        <div className="rounded-2xl border border-[#E2E8F0] bg-white p-4 flex flex-col gap-3">
          <div className="flex items-center gap-3">
            <Mark letter="G" color="#10A37F" />
            <div>
              <h4 className="text-sm font-bold text-[#0F172A]">ChatGPT</h4>
              <p className="text-[11px] text-[#64748B]">Web and desktop, with developer mode</p>
            </div>
          </div>
          <a href={CHATGPT_APPS_SETTINGS} target="_blank" rel="noopener noreferrer" onClick={() => copy('chatgpt', url)} className={primaryButton}>
            {copied === 'chatgpt' ? <Check className="w-4 h-4" /> : <Plug className="w-4 h-4" />}
            {copied === 'chatgpt' ? 'Address copied' : 'Connect with ChatGPT'}
          </a>
          <Steps>
            <li>ChatGPT's Apps settings open, and Dubly's address is copied.</li>
            <li>
              First time only: under{' '}
              <a href={CHATGPT_ADVANCED_SETTINGS} target="_blank" rel="noopener noreferrer" className={textLink}>
                Advanced settings
              </a>
              , turn on Developer mode.
            </li>
            <li>Choose Create, name it Dubly, paste the address, and pick OAuth.</li>
            <li>Approve Dubly on the screen that opens. In a chat, mention Dubly to use it.</li>
          </Steps>
          <p className="text-[11px] text-[#94A3B8] mt-auto">ChatGPT has no link that fills this in. Developer mode depends on your ChatGPT plan and, in a workspace, on your admin.</p>
        </div>

        {/* Gemini: Gemini CLI adds a remote MCP server with one command and signs in by itself. */}
        <div className="rounded-2xl border border-[#E2E8F0] bg-white p-4 flex flex-col gap-3">
          <div className="flex items-center gap-3">
            <Mark letter="✦" color="#4285F4" />
            <div>
              <h4 className="text-sm font-bold text-[#0F172A]">Gemini</h4>
              <p className="text-[11px] text-[#64748B]">Gemini CLI</p>
            </div>
          </div>
          <button type="button" onClick={() => copy('gemini', geminiCliCommand(url))} className={primaryButton}>
            {copied === 'gemini' ? <Check className="w-4 h-4" /> : <Terminal className="w-4 h-4" />}
            {copied === 'gemini' ? 'Command copied' : 'Connect with Gemini'}
          </button>
          <Steps>
            <li>Paste the copied command in a terminal and run it.</li>
            <li>
              In Gemini CLI, run <code className="px-1 py-0.5 rounded bg-[#F1F5F9] text-[#0F172A] font-mono">{GEMINI_CLI_AUTH}</code> and approve Dubly in the browser.
            </li>
          </Steps>
          <p className="text-[11px] text-[#94A3B8] mt-auto">Using the Gemini app instead? Where your account offers custom connected apps, add one with Dubly's address.</p>
        </div>
      </div>

      <div className="px-5 sm:px-6 py-4">
        <button type="button" onClick={() => setShowOther((open) => !open)} className="w-full flex items-center justify-between text-left" aria-expanded={showOther}>
          <span>
            <span className="text-sm font-semibold text-[#0F172A] block">Another AI app or agent</span>
            <span className="text-xs text-[#64748B] block mt-0.5">Claude Code, Cursor, VS Code, or any app that supports MCP servers</span>
          </span>
          <ChevronDown className={`w-4 h-4 text-[#64748B] transition-transform ${showOther ? 'rotate-180' : ''}`} />
        </button>
        {showOther && (
          <div className="mt-4 space-y-5">
            <div className="space-y-1.5">
              <span className="text-xs font-semibold text-[#0F172A]">Claude Code</span>
              <Code text={claudeCodeCommand(url)} copied={copied === 'claude-code'} onCopy={() => copy('claude-code', claudeCodeCommand(url))} />
              <p className="text-[11px] text-[#94A3B8]">Then run /mcp in Claude Code and choose Dubly to sign in.</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <a href={cursorInstallLink(url)} className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-[#E2E8F0] text-xs font-semibold text-[#0F172A] hover:bg-[#F8FAFC]">
                <ExternalLink className="w-3.5 h-3.5" />
                Add to Cursor
              </a>
              <a href={vscodeInstallLink(url)} className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-[#E2E8F0] text-xs font-semibold text-[#0F172A] hover:bg-[#F8FAFC]">
                <ExternalLink className="w-3.5 h-3.5" />
                Add to VS Code
              </a>
            </div>
            <div className="space-y-2">
              <span className="text-xs font-semibold text-[#0F172A]">Any other MCP app</span>
              <Steps>
                <li>Add a remote MCP server of the Streamable HTTP kind with Dubly's address above.</li>
                <li>Leave the sign-in on OAuth with no client ID: the app registers itself with Dubly.</li>
                <li>When the app opens Dubly in your browser, sign in and approve it.</li>
              </Steps>
              <p className="text-[11px] text-[#94A3B8]">For an app set up by a JSON file:</p>
              <Code text={genericConfig(url)} copied={copied === 'json'} onCopy={() => copy('json', genericConfig(url))} />
            </div>
          </div>
        )}
      </div>

      <div className="px-5 sm:px-6 py-4 space-y-3">
        <span className="text-sm font-semibold text-[#0F172A] block">Connected assistants</span>
        {connections === null && !loadFailed && (
          <div className="flex items-center gap-2 text-xs text-[#64748B]">
            <Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading…
          </div>
        )}
        {loadFailed && <p className="text-xs text-rose-600">The list could not be loaded. Reopen Settings to try again.</p>}
        {connections?.length === 0 && <p className="text-xs text-[#64748B]">None yet. Once you approve an assistant, it is listed here and you can disconnect it at any time.</p>}
        {connections && connections.length > 0 && (
          <ul className="space-y-2">
            {connections.map((c) => (
              <li key={c.id} className="flex items-center justify-between gap-3 p-3 rounded-xl border border-[#E2E8F0] bg-white">
                <div className="min-w-0">
                  <span className="text-sm font-semibold text-[#0F172A] block truncate">{c.clientName}</span>
                  <span className="text-[11px] text-[#64748B] block truncate">
                    Signs in through {c.redirectTo} · connected {when(c.connectedAt)} · last used {when(c.lastUsedAt)}
                  </span>
                </div>
                <button
                  type="button"
                  disabled={removing === c.id}
                  onClick={() => setConfirming(c)}
                  className="flex items-center gap-1.5 px-3 py-2 rounded-xl border border-[#E2E8F0] text-xs font-semibold text-rose-600 hover:bg-rose-50 disabled:opacity-50 shrink-0"
                >
                  {removing === c.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Unplug className="w-3.5 h-3.5" />}
                  Disconnect
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <ConfirmDialog
        isOpen={confirming !== null}
        title={`Disconnect ${confirming?.clientName ?? 'this assistant'}?`}
        description="It stops working with your Dubly account at once. Dubs it already started carry on. You can connect it again later."
        confirmLabel="Disconnect"
        onConfirm={() => confirming && void disconnect(confirming)}
        onCancel={() => setConfirming(null)}
      />
    </>
  );
};

import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";

export type HostKeyStatus = "unknown" | "changed";

export interface HostKeyPromptInfo {
  host: string;
  port: number;
  algorithm: string;
  fingerprint: string;
  keyBase64: string;
  status: HostKeyStatus;
  knownHostsLine: string;
  changedLine?: number | null;
}

export interface HostKeyDialogProps {
  info: HostKeyPromptInfo | null;
  saving?: boolean;
  error?: string | null;
  onTrust: (info: HostKeyPromptInfo) => Promise<void> | void;
  onReject: () => void;
}

export function HostKeyDialog({
  info,
  saving = false,
  error = null,
  onTrust,
  onReject,
}: HostKeyDialogProps) {
  const [copied, setCopied] = useState(false);
  const rejectButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setCopied(false);
    if (!info) return;
    if (info.status === "changed") {
      requestAnimationFrame(() => rejectButtonRef.current?.focus());
    }
  }, [info]);

  useEffect(() => {
    if (!info) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !saving) {
        onReject();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [info, saving, onReject]);

  if (!info) return null;

  const isChanged = info.status === "changed";
  const displayEndpoint = info.port === 22 ? info.host : `${info.host}:${info.port}`;

  async function handleCopyFingerprint() {
    if (!info) return;
    try {
      await navigator.clipboard.writeText(info.fingerprint);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API may be unavailable in restricted contexts.
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) onReject();
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="host-key-dialog-title"
        aria-describedby="host-key-dialog-desc"
        className="w-full max-w-lg overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-zinc-900"
      >
        <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-3 select-none dark:border-zinc-800">
          <div className="flex items-center gap-2">
            {isChanged ? (
              <ShieldAlert className="h-4.5 w-4.5 text-rose-600 dark:text-rose-400" />
            ) : (
              <AlertTriangle className="h-4.5 w-4.5 text-amber-600 dark:text-amber-400" />
            )}
            <h3
              id="host-key-dialog-title"
              className="text-sm font-semibold text-zinc-900 dark:text-zinc-100"
            >
              {isChanged ? "Host Key Changed" : "Unknown Host Key"}
            </h3>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onReject}
            aria-label="Close"
            className="rounded p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-50 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3.5 p-4">
          {isChanged ? (
            <div
              id="host-key-dialog-desc"
              className="flex gap-2.5 rounded-lg border border-rose-300 bg-rose-50 px-3 py-2.5 text-xs leading-relaxed text-rose-800 dark:border-rose-500/40 dark:bg-rose-950/60 dark:text-rose-200"
            >
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
              <div className="space-y-1">
                <p className="font-semibold">
                  Warning: The remote host identification has changed.
                </p>
                <p>
                  This could indicate a man-in-the-middle attack, or the server&apos;s
                  host key may have been legitimately rotated
                  {info.changedLine != null
                    ? ` (known_hosts line ${info.changedLine})`
                    : ""}
                  . Only trust this key if you verified the new fingerprint out of band.
                </p>
              </div>
            </div>
          ) : (
            <div
              id="host-key-dialog-desc"
              className="flex gap-2.5 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-900 dark:border-amber-500/40 dark:bg-amber-950/50 dark:text-amber-200"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <p>
                The authenticity of <span className="font-semibold">{displayEndpoint}</span>{" "}
                cannot be established because it is not in your{" "}
                <code className="rounded bg-amber-200/60 px-1 py-0.5 font-mono text-[11px] dark:bg-amber-900/60">
                  known_hosts
                </code>{" "}
                file. Verify the fingerprint below before trusting it.
              </p>
            </div>
          )}

          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 rounded-lg border border-zinc-200 bg-zinc-50 px-3.5 py-2.5 text-xs dark:border-zinc-800 dark:bg-zinc-950/70">
            <dt className="font-medium text-zinc-500 dark:text-zinc-400">Host</dt>
            <dd className="break-all font-mono text-zinc-900 dark:text-zinc-100">
              {info.host}
            </dd>
            <dt className="font-medium text-zinc-500 dark:text-zinc-400">Port</dt>
            <dd className="font-mono text-zinc-900 dark:text-zinc-100">{info.port}</dd>
            <dt className="font-medium text-zinc-500 dark:text-zinc-400">Algorithm</dt>
            <dd className="font-mono text-zinc-900 dark:text-zinc-100">
              {info.algorithm}
            </dd>
            {isChanged && info.changedLine != null && (
              <>
                <dt className="font-medium text-zinc-500 dark:text-zinc-400">
                  Existing entry
                </dt>
                <dd className="font-mono text-rose-700 dark:text-rose-300">
                  Line {info.changedLine}
                </dd>
              </>
            )}
          </dl>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-zinc-600 dark:text-zinc-400">
                SHA-256 Fingerprint
              </span>
              <button
                type="button"
                onClick={handleCopyFingerprint}
                className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
              >
                {copied ? (
                  <>
                    <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                    <span className="text-emerald-600 dark:text-emerald-400">Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" />
                    <span>Copy</span>
                  </>
                )}
              </button>
            </div>
            <div className="select-all break-all rounded-md border border-zinc-300 bg-zinc-100 px-3 py-2 font-mono text-xs text-zinc-900 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100">
              {info.fingerprint}
            </div>
          </div>

          {error && (
            <div className="rounded-md border border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-950/60 dark:text-rose-200">
              {error}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-zinc-200 bg-zinc-50/70 px-4 py-2.5 select-none dark:border-zinc-800 dark:bg-zinc-950/60">
          <button
            ref={rejectButtonRef}
            type="button"
            disabled={saving}
            onClick={onReject}
            className="h-8 rounded-md border border-zinc-300 bg-white px-3.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100 focus:outline-none focus:ring-2 focus:ring-zinc-400/50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
          >
            Reject
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => void onTrust(info)}
            className={`flex h-8 items-center gap-1.5 rounded-md px-3.5 text-xs font-medium text-white disabled:opacity-60 ${
              isChanged
                ? "bg-rose-600 hover:bg-rose-500"
                : "bg-amber-600 hover:bg-amber-500 dark:bg-amber-600 dark:hover:bg-amber-500"
            }`}
          >
            {saving ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <ShieldCheck className="h-3.5 w-3.5" />
            )}
            Trust &amp; Save to known_hosts
          </button>
        </div>
      </div>
    </div>
  );
}

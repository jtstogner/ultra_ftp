import { useEffect, useState } from "react";
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  HardDrive,
  Server,
  X,
} from "lucide-react";
import type { TransferDirection } from "../types/transfer";
import { formatBytes } from "./FilePane";

export type ConflictAction = "overwrite" | "skip" | "resume" | "overwriteNewer";

export interface ConflictInfo {
  fileName: string;
  direction: TransferDirection;
  localPath: string;
  remotePath: string;
  localSize: number;
  localModifiedMs: number | null;
  remoteSize: number;
  remoteModifiedMs: number | null;
  supportsResume: boolean;
  remainingCount?: number;
}

export interface ConflictDialogProps {
  conflict: ConflictInfo | null;
  onResolve: (action: ConflictAction, applyToAll: boolean) => void;
  onCancel?: () => void;
}

const dateFormatter = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

function formatTimestamp(ms: number | null): string {
  if (ms === null || ms === 0) return "Unknown";
  return dateFormatter.format(ms);
}

export function ConflictDialog({ conflict, onResolve, onCancel }: ConflictDialogProps) {
  const [applyToAll, setApplyToAll] = useState(false);

  useEffect(() => {
    setApplyToAll(false);
  }, [conflict]);

  useEffect(() => {
    if (!conflict) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (onCancel) {
          onCancel();
        } else {
          onResolve("skip", false);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [conflict, onCancel, onResolve]);

  if (!conflict) return null;

  const isUpload = conflict.direction === "upload";
  const localNewer =
    conflict.localModifiedMs !== null &&
    conflict.remoteModifiedMs !== null &&
    conflict.localModifiedMs > conflict.remoteModifiedMs + 2_000;
  const remoteNewer =
    conflict.localModifiedMs !== null &&
    conflict.remoteModifiedMs !== null &&
    conflict.remoteModifiedMs > conflict.localModifiedMs + 2_000;
  const localLarger = conflict.localSize > conflict.remoteSize;
  const remoteLarger = conflict.remoteSize > conflict.localSize;

  function handleDismiss() {
    if (onCancel) {
      onCancel();
    } else {
      onResolve("skip", false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleDismiss();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="File already exists"
        className="w-full max-w-lg overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-zinc-900"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-3 select-none dark:border-zinc-800">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-amber-500 dark:text-amber-400" />
            <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              File Already Exists
            </h3>
            <span
              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                isUpload
                  ? "bg-blue-600/10 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300"
                  : "bg-emerald-600/10 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300"
              }`}
            >
              {isUpload ? (
                <>
                  <ArrowUpRight className="h-3 w-3" />
                  Upload
                </>
              ) : (
                <>
                  <ArrowDownLeft className="h-3 w-3" />
                  Download
                </>
              )}
            </span>
          </div>
          <button
            type="button"
            onClick={handleDismiss}
            aria-label="Close"
            className="rounded p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="space-y-3.5 p-4">
          <div className="flex items-center justify-between gap-2">
            <p className="min-w-0 truncate text-xs text-zinc-700 dark:text-zinc-300">
              <span className="font-semibold text-zinc-900 dark:text-zinc-100">
                {conflict.fileName}
              </span>{" "}
              already exists at the destination. Choose how to proceed.
            </p>
            {typeof conflict.remainingCount === "number" && conflict.remainingCount > 1 && (
              <span className="shrink-0 rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[10px] text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400">
                {conflict.remainingCount} remaining
              </span>
            )}
          </div>

          {/* Local vs Remote comparison */}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div
              className={`rounded-lg border p-3 ${
                isUpload
                  ? "border-blue-200 bg-blue-50/50 dark:border-blue-500/30 dark:bg-blue-950/20"
                  : "border-zinc-200 bg-zinc-50/70 dark:border-zinc-800 dark:bg-zinc-950/50"
              }`}
            >
              <div className="mb-2 flex items-center justify-between gap-1">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-zinc-800 dark:text-zinc-200">
                  <HardDrive className="h-3.5 w-3.5 text-zinc-500 dark:text-zinc-400" />
                  Local {isUpload ? "(Source)" : "(Existing)"}
                </span>
                {localNewer && (
                  <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-semibold uppercase text-emerald-700 dark:text-emerald-300">
                    Newer
                  </span>
                )}
              </div>
              <div className="space-y-1 text-[11px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-500 dark:text-zinc-400">Size</span>
                  <span
                    className={`font-mono font-medium ${
                      localLarger
                        ? "text-amber-700 dark:text-amber-300"
                        : "text-zinc-800 dark:text-zinc-200"
                    }`}
                  >
                    {formatBytes(conflict.localSize)}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-500 dark:text-zinc-400">Modified</span>
                  <span className="truncate font-mono text-[10px] text-zinc-700 dark:text-zinc-300">
                    {formatTimestamp(conflict.localModifiedMs)}
                  </span>
                </div>
                <div
                  title={conflict.localPath}
                  className="truncate pt-1 font-mono text-[10px] text-zinc-400 dark:text-zinc-500"
                >
                  {conflict.localPath}
                </div>
              </div>
            </div>

            <div
              className={`rounded-lg border p-3 ${
                !isUpload
                  ? "border-emerald-200 bg-emerald-50/50 dark:border-emerald-500/30 dark:bg-emerald-950/20"
                  : "border-zinc-200 bg-zinc-50/70 dark:border-zinc-800 dark:bg-zinc-950/50"
              }`}
            >
              <div className="mb-2 flex items-center justify-between gap-1">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-zinc-800 dark:text-zinc-200">
                  <Server className="h-3.5 w-3.5 text-zinc-500 dark:text-zinc-400" />
                  Remote {isUpload ? "(Existing)" : "(Source)"}
                </span>
                {remoteNewer && (
                  <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-semibold uppercase text-emerald-700 dark:text-emerald-300">
                    Newer
                  </span>
                )}
              </div>
              <div className="space-y-1 text-[11px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-500 dark:text-zinc-400">Size</span>
                  <span
                    className={`font-mono font-medium ${
                      remoteLarger
                        ? "text-amber-700 dark:text-amber-300"
                        : "text-zinc-800 dark:text-zinc-200"
                    }`}
                  >
                    {formatBytes(conflict.remoteSize)}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-500 dark:text-zinc-400">Modified</span>
                  <span className="truncate font-mono text-[10px] text-zinc-700 dark:text-zinc-300">
                    {formatTimestamp(conflict.remoteModifiedMs)}
                  </span>
                </div>
                <div
                  title={conflict.remotePath}
                  className="truncate pt-1 font-mono text-[10px] text-zinc-400 dark:text-zinc-500"
                >
                  {conflict.remotePath}
                </div>
              </div>
            </div>
          </div>

          <label className="flex cursor-pointer items-center gap-2 pt-0.5 text-xs text-zinc-700 select-none dark:text-zinc-300">
            <input
              type="checkbox"
              checked={applyToAll}
              onChange={(e) => setApplyToAll(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-zinc-300 accent-blue-600 dark:border-zinc-700"
            />
            Apply to all remaining conflicts
          </label>
        </div>

        {/* Footer actions */}
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-zinc-200 bg-zinc-50/70 px-4 py-2.5 select-none dark:border-zinc-800 dark:bg-zinc-950/60">
          <button
            type="button"
            onClick={() => onResolve("skip", applyToAll)}
            className="h-8 rounded-md border border-zinc-300 bg-white px-3 text-xs font-medium text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
          >
            Skip
          </button>
          <button
            type="button"
            onClick={() => onResolve("overwriteNewer", applyToAll)}
            className="h-8 rounded-md border border-zinc-300 bg-white px-3 text-xs font-medium text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
          >
            Overwrite if Newer
          </button>
          {conflict.supportsResume && (
            <button
              type="button"
              onClick={() => onResolve("resume", applyToAll)}
              className="h-8 rounded-md border border-emerald-600/30 bg-emerald-600/10 px-3 text-xs font-medium text-emerald-700 hover:bg-emerald-600/20 dark:border-emerald-500/40 dark:bg-emerald-500/15 dark:text-emerald-300 dark:hover:bg-emerald-500/25"
            >
              Resume
            </button>
          )}
          <button
            type="button"
            onClick={() => onResolve("overwrite", applyToAll)}
            className="h-8 rounded-md bg-blue-600 px-3.5 text-xs font-medium text-white hover:bg-blue-500"
          >
            Overwrite
          </button>
        </div>
      </div>
    </div>
  );
}

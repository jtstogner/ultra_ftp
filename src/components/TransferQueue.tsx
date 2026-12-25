import { memo, type MouseEvent } from "react";
import {
  AlertCircle,
  ArrowDownLeft,
  ArrowUpRight,
  Ban,
  CheckCircle2,
  ClipboardCopy,
  Clock,
  Folder,
  Loader2,
  Play,
  RotateCcw,
  SkipForward,
  Trash2,
  X,
} from "lucide-react";
import type { TransferRecord } from "../types/transfer";
import { getBaseName } from "../utils/paths";
import type { ContextMenuItem } from "./ContextMenu";
import { formatBytes } from "./FilePane";

interface TransferQueueProps {
  transfers: TransferRecord[];
  maxConcurrentTransfers: number;
  onOpenSettings: () => void;
  onOpenContextMenu: (x: number, y: number, items: ContextMenuItem[]) => void;
  onClearCompleted: () => void;
  onCancelTransfer: (id: string) => void;
  onRetryTransfer: (item: TransferRecord, resume: boolean) => void;
  onCopyText: (text: string) => void;
}

function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "";
  return `${formatBytes(bytesPerSec)}/s`;
}

function formatEta(etaSecs: number | null): string {
  if (etaSecs === null || !Number.isFinite(etaSecs) || etaSecs < 0) return "";
  const total = Math.round(etaSecs);
  if (total < 60) return `${total}s`;
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m ${secs}s`;
}

export const TransferQueue = memo(function TransferQueue({
  transfers,
  maxConcurrentTransfers,
  onOpenSettings,
  onOpenContextMenu,
  onClearCompleted,
  onCancelTransfer,
  onRetryTransfer,
  onCopyText,
}: TransferQueueProps) {
  const activeCount = transfers.filter(
    (t) => t.status === "inProgress" || t.status === "preparing",
  ).length;
  const queuedCount = transfers.filter((t) => t.status === "queued").length;
  const hasClearable = transfers.some(
    (t) =>
      t.status === "completed" ||
      t.status === "failed" ||
      t.status === "cancelled" ||
      t.status === "skipped",
  );

  function handleRowContextMenu(e: MouseEvent<HTMLDivElement>, item: TransferRecord) {
    e.preventDefault();
    e.stopPropagation();

    const sourcePath = item.direction === "upload" ? item.localPath : item.remotePath;
    const destPath = item.direction === "upload" ? item.remotePath : item.localPath;

    const isCancellable =
      item.status === "preparing" ||
      item.status === "queued" ||
      item.status === "inProgress";
    const isRetryable = item.status === "failed" || item.status === "cancelled";
    const offerResume = isRetryable && item.canResume && item.transferredBytes > 0;

    const menuItems: ContextMenuItem[] = [];
    if (isCancellable) {
      menuItems.push({
        id: "cancel-transfer",
        label: "Cancel Transfer",
        icon: X,
        danger: true,
        onSelect: () => onCancelTransfer(item.id),
      });
    }
    if (offerResume) {
      menuItems.push({
        id: "resume-transfer",
        label: "Resume Transfer",
        icon: Play,
        onSelect: () => onRetryTransfer(item, true),
      });
    }
    if (isRetryable) {
      menuItems.push({
        id: "retry-transfer",
        label: "Retry from Start",
        icon: RotateCcw,
        onSelect: () => onRetryTransfer(item, false),
      });
    }
    if (menuItems.length > 0) {
      menuItems.push({ type: "separator", id: "sep-actions" });
    }
    menuItems.push(
      {
        id: "copy-src",
        label: "Copy Source Path",
        icon: ClipboardCopy,
        onSelect: () => onCopyText(sourcePath),
      },
      {
        id: "copy-dst",
        label: "Copy Destination Path",
        icon: ClipboardCopy,
        onSelect: () => onCopyText(destPath),
      },
      { type: "separator", id: "sep-1" },
      {
        id: "clear-completed",
        label: "Clear Completed",
        icon: Trash2,
        disabled: !hasClearable,
        onSelect: onClearCompleted,
      },
    );

    onOpenContextMenu(e.clientX, e.clientY, menuItems);
  }

  function handleContainerContextMenu(e: MouseEvent<HTMLDivElement>) {
    e.preventDefault();
    e.stopPropagation();
    if (!hasClearable) return;
    onOpenContextMenu(e.clientX, e.clientY, [
      {
        id: "clear-completed",
        label: "Clear Completed",
        icon: Trash2,
        onSelect: onClearCompleted,
      },
    ]);
  }

  return (
    <aside className="flex h-full min-h-0 flex-1 flex-col bg-zinc-50 dark:bg-zinc-900/70">
      <div className="flex items-center justify-between border-b border-zinc-200 px-3 py-1.5 select-none dark:border-zinc-800">
        <div className="flex items-center gap-2.5">
          <h2 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
            Transfer Queue
          </h2>
          {activeCount > 0 && (
            <span className="rounded-full bg-blue-600/10 px-2 py-0.5 text-[10px] font-medium text-blue-700 dark:bg-blue-500/15 dark:text-blue-300">
              {activeCount} active
            </span>
          )}
          {queuedCount > 0 && (
            <span className="rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:bg-amber-500/15 dark:text-amber-300">
              {queuedCount} queued
            </span>
          )}
        </div>
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onOpenSettings}
            title="Configure concurrent file transfers"
            className="rounded bg-zinc-200/70 px-1.5 py-0.5 font-mono text-[10px] text-zinc-600 transition hover:bg-zinc-300/70 dark:bg-zinc-800 dark:text-zinc-400 dark:hover:bg-zinc-700"
          >
            Max {maxConcurrentTransfers} parallel
          </button>
          {hasClearable && (
            <button
              type="button"
              onClick={onClearCompleted}
              className="text-[11px] font-medium text-zinc-500 transition hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
            >
              Clear completed
            </button>
          )}
          <span className="text-[11px] text-zinc-500">{transfers.length} transfers</span>
        </div>
      </div>

      <div
        className="min-h-0 flex-1 overflow-auto"
        onContextMenu={handleContainerContextMenu}
      >
        {transfers.length === 0 ? (
          <div className="flex h-full items-center justify-center text-xs text-zinc-500 select-none">
            No transfers yet. Select files or folders (Ctrl/Shift+click for multiple) and
            click Upload or Download.
          </div>
        ) : (
          <div className="divide-y divide-zinc-200/80 dark:divide-zinc-800/70">
            {transfers.map((item) => {
              const pct =
                item.totalBytes > 0
                  ? Math.min(100, Math.round((item.transferredBytes / item.totalBytes) * 100))
                  : item.status === "completed"
                    ? 100
                    : 0;
              const name =
                item.direction === "upload"
                  ? getBaseName(item.localPath)
                  : getBaseName(item.remotePath);

              const speedLabel =
                item.status === "inProgress" ? formatSpeed(item.speedBytesPerSec) : "";
              const etaLabel =
                item.status === "inProgress" ? formatEta(item.etaSecs) : "";
              const isCancellable =
                item.status === "preparing" ||
                item.status === "queued" ||
                item.status === "inProgress";
              const isRetryable =
                item.status === "failed" || item.status === "cancelled";
              const offerResume =
                isRetryable && item.canResume && item.transferredBytes > 0;

              return (
                <div
                  key={item.id}
                  onContextMenu={(e) => handleRowContextMenu(e, item)}
                  className="grid grid-cols-[20px_54px_1fr_210px_190px] items-center gap-3 px-3 py-2 text-xs hover:bg-zinc-100/70 dark:hover:bg-zinc-800/40"
                >
                  {item.direction === "upload" ? (
                    <span title="Upload">
                      <ArrowUpRight className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                    </span>
                  ) : (
                    <span title="Download">
                      <ArrowDownLeft className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                    </span>
                  )}

                  <span className="rounded bg-zinc-200 px-1.5 py-0.5 text-center font-mono text-[10px] font-semibold uppercase text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                    {item.protocol}
                  </span>

                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 truncate font-medium text-zinc-800 dark:text-zinc-200">
                      {item.isDir && (
                        <Folder className="h-3.5 w-3.5 shrink-0 text-amber-500 dark:text-amber-400" />
                      )}
                      <span className="truncate">{name}</span>
                      {item.filesTotal !== null && (
                        <span className="shrink-0 rounded bg-zinc-200/80 px-1.5 py-0.5 font-mono text-[9px] font-medium text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400">
                          {item.filesCompleted ?? 0}/{item.filesTotal} files
                        </span>
                      )}
                    </div>
                    <div className="truncate font-mono text-[10px] text-zinc-500">
                      {item.currentFile
                        ? item.currentFile
                        : item.status === "preparing"
                          ? "Preparing transfer…"
                          : item.direction === "upload"
                            ? `${item.localPath} → ${item.remotePath}`
                            : `${item.remotePath} → ${item.localPath}`}
                    </div>
                  </div>

                  <div className="flex flex-col gap-1">
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800">
                      {item.status === "preparing" ? (
                        <div className="h-full w-1/2 animate-pulse rounded-full bg-sky-500" />
                      ) : (
                        <div
                          className={`h-full w-full origin-left ${
                            item.status === "failed"
                              ? "bg-rose-500"
                              : item.status === "cancelled"
                                ? "bg-zinc-400 dark:bg-zinc-600"
                                : item.status === "skipped"
                                  ? "bg-zinc-300 dark:bg-zinc-700"
                                  : item.status === "completed"
                                    ? "bg-emerald-500"
                                    : item.status === "queued"
                                      ? "bg-amber-400"
                                      : "bg-blue-500"
                          }`}
                          style={{ transform: `scaleX(${pct / 100})` }}
                        />
                      )}
                    </div>
                    <div className="flex items-center justify-between gap-2 font-mono text-[10px] text-zinc-500 dark:text-zinc-400">
                      {item.status === "preparing" ? (
                        <>
                          <span>
                            {item.totalBytes > 0
                              ? formatBytes(item.totalBytes)
                              : "Preparing…"}
                          </span>
                          <span>—</span>
                        </>
                      ) : (
                        <>
                          <span className="truncate">
                            {formatBytes(item.transferredBytes)} /{" "}
                            {formatBytes(item.totalBytes)}
                          </span>
                          <span className="shrink-0">
                            {speedLabel && etaLabel
                              ? `${speedLabel} · ${etaLabel}`
                              : speedLabel
                                ? speedLabel
                                : `${pct}%`}
                          </span>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center justify-end gap-1.5">
                    {item.status === "completed" && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                        <CheckCircle2 className="h-3 w-3" />
                        Completed
                      </span>
                    )}
                    {item.status === "preparing" && (
                      <span className="inline-flex items-center gap-1 text-[11px] text-sky-600 dark:text-sky-400">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        Preparing
                      </span>
                    )}
                    {item.status === "queued" && (
                      <span className="inline-flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400">
                        <Clock className="h-3.5 w-3.5" />
                        Queued
                      </span>
                    )}
                    {item.status === "inProgress" && (
                      <span className="inline-flex items-center gap-1 text-[11px] text-blue-600 dark:text-blue-400">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        {pct}%
                      </span>
                    )}
                    {item.status === "cancelled" && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-zinc-200/80 px-2 py-0.5 text-[10px] font-medium text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                        <Ban className="h-3 w-3" />
                        Cancelled
                      </span>
                    )}
                    {item.status === "skipped" && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-zinc-200/80 px-2 py-0.5 text-[10px] font-medium text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400">
                        <SkipForward className="h-3 w-3" />
                        Skipped
                      </span>
                    )}
                    {item.status === "failed" && (
                      <span
                        title={item.error ?? "Transfer failed"}
                        className="inline-flex items-center gap-1 truncate rounded-full bg-rose-500/10 px-2 py-0.5 text-[10px] font-medium text-rose-700 dark:text-rose-300"
                      >
                        <AlertCircle className="h-3 w-3 shrink-0" />
                        Failed
                      </span>
                    )}

                    {isCancellable && (
                      <button
                        type="button"
                        onClick={() => onCancelTransfer(item.id)}
                        title="Cancel transfer"
                        aria-label="Cancel transfer"
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded border border-zinc-300 bg-white text-zinc-500 transition hover:border-rose-300 hover:bg-rose-50 hover:text-rose-600 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-400 dark:hover:border-rose-800 dark:hover:bg-rose-950/60 dark:hover:text-rose-400"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}

                    {offerResume && (
                      <button
                        type="button"
                        onClick={() => onRetryTransfer(item, true)}
                        title={`Resume from ${formatBytes(item.transferredBytes)}`}
                        aria-label="Resume transfer"
                        className="inline-flex h-6 shrink-0 items-center gap-1 rounded border border-blue-500/40 bg-blue-50 px-1.5 text-[10px] font-medium text-blue-700 transition hover:bg-blue-100 dark:border-blue-400/40 dark:bg-blue-500/15 dark:text-blue-300 dark:hover:bg-blue-500/25"
                      >
                        <Play className="h-2.5 w-2.5" />
                        Resume
                      </button>
                    )}

                    {isRetryable && (
                      <button
                        type="button"
                        onClick={() => onRetryTransfer(item, false)}
                        title="Retry transfer"
                        aria-label="Retry transfer"
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded border border-zinc-300 bg-white text-zinc-600 transition hover:bg-zinc-100 hover:text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                      >
                        <RotateCcw className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </aside>
  );
});

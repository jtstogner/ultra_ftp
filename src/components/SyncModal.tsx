import { useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  Check,
  File,
  Folder,
  Loader2,
  X,
} from "lucide-react";
import type { FileEntry, TransferDirection } from "../types/transfer";
import {
  compareDirectories,
  type DirCompareItem,
  type DirCompareStatus,
} from "../utils/dirCompare";
import { joinPath } from "../utils/paths";
import { formatBytes } from "./FilePane";

export type SyncMode = "localToRemote" | "remoteToLocal" | "bidirectional";

export interface SyncActionItem {
  name: string;
  status: DirCompareStatus;
  direction: TransferDirection;
  localPath: string;
  remotePath: string;
  isDir: boolean;
  size: number;
}

export interface SyncModalProps {
  isOpen: boolean;
  localPath: string;
  remotePath: string;
  localEntries: FileEntry[];
  remoteEntries: FileEntry[];
  onClose: () => void;
  onSync: (actions: SyncActionItem[], mode: SyncMode) => Promise<void> | void;
}

const dateFormatter = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

function formatModified(ms: number | null | undefined): string {
  if (!ms) return "—";
  return dateFormatter.format(ms);
}

const STATUS_META: Record<
  DirCompareStatus,
  { label: string; badgeClass: string }
> = {
  same: {
    label: "Identical",
    badgeClass:
      "bg-zinc-200/80 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400",
  },
  localOnly: {
    label: "Local only",
    badgeClass:
      "bg-blue-600/10 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300",
  },
  remoteOnly: {
    label: "Remote only",
    badgeClass:
      "bg-purple-600/10 text-purple-700 dark:bg-purple-500/15 dark:text-purple-300",
  },
  localNewer: {
    label: "Local newer",
    badgeClass:
      "bg-emerald-600/10 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300",
  },
  remoteNewer: {
    label: "Remote newer",
    badgeClass:
      "bg-amber-500/15 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300",
  },
  sizeDiff: {
    label: "Size differs",
    badgeClass:
      "bg-rose-600/10 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300",
  },
};

function resolveDirection(
  status: DirCompareStatus,
  mode: SyncMode,
): TransferDirection | null {
  if (status === "same") return null;

  if (mode === "localToRemote") {
    if (status === "localOnly" || status === "localNewer" || status === "sizeDiff" || status === "remoteNewer") {
      return "upload";
    }
    return null;
  }

  if (mode === "remoteToLocal") {
    if (status === "remoteOnly" || status === "remoteNewer" || status === "sizeDiff" || status === "localNewer") {
      return "download";
    }
    return null;
  }

  // Bidirectional
  if (status === "localOnly" || status === "localNewer") return "upload";
  if (status === "remoteOnly" || status === "remoteNewer") return "download";
  return null;
}

function isDefaultSelected(status: DirCompareStatus, mode: SyncMode): boolean {
  if (mode === "localToRemote") {
    return status === "localOnly" || status === "localNewer" || status === "sizeDiff";
  }
  if (mode === "remoteToLocal") {
    return status === "remoteOnly" || status === "remoteNewer" || status === "sizeDiff";
  }
  return (
    status === "localOnly" ||
    status === "remoteOnly" ||
    status === "localNewer" ||
    status === "remoteNewer"
  );
}

export function SyncModal({
  isOpen,
  localPath,
  remotePath,
  localEntries,
  remoteEntries,
  onClose,
  onSync,
}: SyncModalProps) {
  const [mode, setMode] = useState<SyncMode>("localToRemote");
  const [hideIdentical, setHideIdentical] = useState(true);
  const [selectedNames, setSelectedNames] = useState<Set<string>>(new Set());
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const comparison = useMemo(
    () => compareDirectories(localEntries, remoteEntries),
    [localEntries, remoteEntries],
  );

  // Reset default selections whenever the modal opens, mode changes, or target directories change.
  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    const next = new Set<string>();
    for (const item of comparison.items) {
      if (resolveDirection(item.status, mode) && isDefaultSelected(item.status, mode)) {
        next.add(item.name);
      }
    }
    setSelectedNames(next);
    // Intentionally reset only when opening or switching mode/directory so manual
    // checkboxes aren't wiped by background refreshes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, mode, localPath, remotePath]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !submitting) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, submitting, onClose]);

  const visibleItems = useMemo(() => {
    if (!hideIdentical) return comparison.items;
    return comparison.items.filter((item) => item.status !== "same");
  }, [comparison.items, hideIdentical]);

  const actionableVisibleNames = useMemo(() => {
    return visibleItems
      .filter((item) => resolveDirection(item.status, mode) !== null)
      .map((item) => item.name);
  }, [visibleItems, mode]);

  const selectedActions = useMemo<SyncActionItem[]>(() => {
    const actions: SyncActionItem[] = [];
    for (const item of comparison.items) {
      if (!selectedNames.has(item.name)) continue;
      const direction = resolveDirection(item.status, mode);
      if (!direction) continue;

      const resolvedLocalPath =
        item.local?.path ?? joinPath(localPath, item.name, "local");
      const resolvedRemotePath =
        item.remote?.path ?? joinPath(remotePath, item.name, "remote");
      const size =
        direction === "upload"
          ? (item.local?.size ?? 0)
          : (item.remote?.size ?? 0);

      actions.push({
        name: item.name,
        status: item.status,
        direction,
        localPath: resolvedLocalPath,
        remotePath: resolvedRemotePath,
        isDir: item.isDir,
        size,
      });
    }
    return actions;
  }, [comparison.items, selectedNames, mode, localPath, remotePath]);

  if (!isOpen) return null;

  const allVisibleSelected =
    actionableVisibleNames.length > 0 &&
    actionableVisibleNames.every((name) => selectedNames.has(name));

  function toggleItem(item: DirCompareItem) {
    if (!resolveDirection(item.status, mode)) return;
    setSelectedNames((prev) => {
      const next = new Set(prev);
      if (next.has(item.name)) {
        next.delete(item.name);
      } else {
        next.add(item.name);
      }
      return next;
    });
  }

  function handleSelectAllVisible() {
    setSelectedNames((prev) => {
      const next = new Set(prev);
      for (const name of actionableVisibleNames) {
        next.add(name);
      }
      return next;
    });
  }

  function handleDeselectAll() {
    setSelectedNames(new Set());
  }

  async function handleSyncClick() {
    if (selectedActions.length === 0 || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onSync(selectedActions, mode);
      onClose();
    } catch (err) {
      setError(String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Compare and Sync Directories"
        className="flex max-h-[85vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-zinc-900"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-zinc-200 px-4 py-3 select-none dark:border-zinc-800">
          <div className="min-w-0">
            <h3 className="flex items-center gap-2 text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              <ArrowLeftRight className="h-4 w-4 text-blue-600 dark:text-blue-400" />
              Directory Compare &amp; Sync
            </h3>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10px] text-zinc-500 dark:text-zinc-400">
              <span className="truncate" title={localPath}>
                {localPath}
              </span>
              <span>↔</span>
              <span className="truncate" title={remotePath}>
                {remotePath}
              </span>
            </div>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="Close"
            className="rounded p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-50 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Toolbar: mode selector, summary, filters */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200 bg-zinc-50/70 px-4 py-2.5 select-none dark:border-zinc-800 dark:bg-zinc-950/60">
          <div className="inline-flex rounded-lg border border-zinc-200 bg-white p-0.5 dark:border-zinc-700 dark:bg-zinc-900">
            {(
              [
                { id: "localToRemote", label: "Local → Remote" },
                { id: "remoteToLocal", label: "Remote → Local" },
                { id: "bidirectional", label: "Bidirectional" },
              ] as const
            ).map((option) => (
              <button
                key={option.id}
                type="button"
                disabled={submitting}
                onClick={() => setMode(option.id)}
                className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                  mode === option.id
                    ? "bg-blue-600 text-white shadow-xs"
                    : "text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                }`}
              >
                {option.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs">
            <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-zinc-700 dark:text-zinc-300">
              <input
                type="checkbox"
                checked={hideIdentical}
                onChange={(e) => setHideIdentical(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-zinc-300 accent-blue-600 dark:border-zinc-700"
              />
              Hide identical ({comparison.summary.same})
            </label>
            <div className="flex items-center gap-1.5 border-l border-zinc-200 pl-3 dark:border-zinc-700">
              <button
                type="button"
                disabled={actionableVisibleNames.length === 0 || submitting}
                onClick={handleSelectAllVisible}
                className="text-[11px] font-medium text-blue-600 hover:underline disabled:opacity-40 dark:text-blue-400"
              >
                Select All
              </button>
              <span className="text-zinc-300 dark:text-zinc-700">·</span>
              <button
                type="button"
                disabled={selectedNames.size === 0 || submitting}
                onClick={handleDeselectAll}
                className="text-[11px] font-medium text-zinc-500 hover:underline disabled:opacity-40 dark:text-zinc-400"
              >
                Clear
              </button>
            </div>
          </div>
        </div>

        {/* Summary chips */}
        <div className="flex flex-wrap items-center gap-1.5 border-b border-zinc-200 px-4 py-2 text-[10px] font-medium select-none dark:border-zinc-800">
          <span className="rounded-full bg-zinc-200/80 px-2 py-0.5 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
            {comparison.summary.differences} differences
          </span>
          {comparison.summary.localOnly > 0 && (
            <span className={`rounded-full px-2 py-0.5 ${STATUS_META.localOnly.badgeClass}`}>
              {comparison.summary.localOnly} local only
            </span>
          )}
          {comparison.summary.remoteOnly > 0 && (
            <span className={`rounded-full px-2 py-0.5 ${STATUS_META.remoteOnly.badgeClass}`}>
              {comparison.summary.remoteOnly} remote only
            </span>
          )}
          {comparison.summary.localNewer > 0 && (
            <span className={`rounded-full px-2 py-0.5 ${STATUS_META.localNewer.badgeClass}`}>
              {comparison.summary.localNewer} local newer
            </span>
          )}
          {comparison.summary.remoteNewer > 0 && (
            <span className={`rounded-full px-2 py-0.5 ${STATUS_META.remoteNewer.badgeClass}`}>
              {comparison.summary.remoteNewer} remote newer
            </span>
          )}
          {comparison.summary.sizeDiff > 0 && (
            <span className={`rounded-full px-2 py-0.5 ${STATUS_META.sizeDiff.badgeClass}`}>
              {comparison.summary.sizeDiff} size diff
            </span>
          )}
        </div>

        {/* Table */}
        <div className="min-h-0 flex-1 overflow-auto">
          {visibleItems.length === 0 ? (
            <div className="flex h-48 flex-col items-center justify-center gap-2 text-xs text-zinc-500 select-none dark:text-zinc-400">
              <Check className="h-5 w-5 text-emerald-500" />
              <span>
                {comparison.summary.total === 0
                  ? "Both directories are empty."
                  : "All entries match. Uncheck “Hide identical” to view them."}
              </span>
            </div>
          ) : (
            <table className="w-full border-collapse text-left text-xs">
              <thead className="sticky top-0 z-10 border-b border-zinc-200 bg-zinc-50 text-[10px] font-semibold uppercase tracking-wider text-zinc-500 select-none dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400">
                <tr>
                  <th className="w-9 px-3 py-2">
                    <input
                      type="checkbox"
                      aria-label="Select all visible rows"
                      disabled={actionableVisibleNames.length === 0 || submitting}
                      checked={allVisibleSelected}
                      onChange={(e) => {
                        if (e.target.checked) {
                          handleSelectAllVisible();
                        } else {
                          handleDeselectAll();
                        }
                      }}
                      className="h-3.5 w-3.5 rounded border-zinc-300 accent-blue-600 dark:border-zinc-700"
                    />
                  </th>
                  <th className="px-2 py-2">Name</th>
                  <th className="px-2 py-2">Status</th>
                  <th className="px-2 py-2">Action</th>
                  <th className="px-2 py-2 text-right">Local</th>
                  <th className="px-3 py-2 text-right">Remote</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200/80 dark:divide-zinc-800/70">
                {visibleItems.map((item) => {
                  const direction = resolveDirection(item.status, mode);
                  const selectable = direction !== null;
                  const checked = selectable && selectedNames.has(item.name);
                  const meta = STATUS_META[item.status];

                  return (
                    <tr
                      key={item.name}
                      onClick={() => {
                        if (selectable && !submitting) toggleItem(item);
                      }}
                      className={`${
                        selectable
                          ? "cursor-pointer hover:bg-zinc-100/70 dark:hover:bg-zinc-800/40"
                          : "opacity-60"
                      } ${checked ? "bg-blue-50/40 dark:bg-blue-950/15" : ""}`}
                    >
                      <td
                        className="px-3 py-2"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          disabled={!selectable || submitting}
                          checked={checked}
                          onChange={() => toggleItem(item)}
                          aria-label={`Select ${item.name}`}
                          className="h-3.5 w-3.5 rounded border-zinc-300 accent-blue-600 disabled:opacity-30 dark:border-zinc-700"
                        />
                      </td>
                      <td className="max-w-[220px] px-2 py-2">
                        <div className="flex items-center gap-1.5 truncate font-medium text-zinc-800 dark:text-zinc-200">
                          {item.isDir ? (
                            <Folder className="h-3.5 w-3.5 shrink-0 text-amber-500 dark:text-amber-400" />
                          ) : (
                            <File className="h-3.5 w-3.5 shrink-0 text-zinc-400 dark:text-zinc-500" />
                          )}
                          <span className="truncate" title={item.name}>
                            {item.name}
                          </span>
                        </div>
                      </td>
                      <td className="px-2 py-2 whitespace-nowrap">
                        <span
                          className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-medium ${meta.badgeClass}`}
                        >
                          {meta.label}
                        </span>
                      </td>
                      <td className="px-2 py-2 whitespace-nowrap">
                        {direction === "upload" ? (
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-600 dark:text-blue-400">
                            <ArrowRight className="h-3 w-3" />
                            Upload
                          </span>
                        ) : direction === "download" ? (
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                            <ArrowLeft className="h-3 w-3" />
                            Download
                          </span>
                        ) : (
                          <span className="text-[11px] text-zinc-400 dark:text-zinc-500">
                            —
                          </span>
                        )}
                      </td>
                      <td className="px-2 py-2 text-right font-mono text-[10px] whitespace-nowrap text-zinc-600 dark:text-zinc-400">
                        {item.local ? (
                          <div>
                            <div className="text-zinc-800 dark:text-zinc-200">
                              {item.local.isDir ? "Folder" : formatBytes(item.local.size)}
                            </div>
                            <div className="text-zinc-400 dark:text-zinc-500">
                              {formatModified(item.local.modifiedMs)}
                            </div>
                          </div>
                        ) : (
                          <span>—</span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right font-mono text-[10px] whitespace-nowrap text-zinc-600 dark:text-zinc-400">
                        {item.remote ? (
                          <div>
                            <div className="text-zinc-800 dark:text-zinc-200">
                              {item.remote.isDir ? "Folder" : formatBytes(item.remote.size)}
                            </div>
                            <div className="text-zinc-400 dark:text-zinc-500">
                              {formatModified(item.remote.modifiedMs)}
                            </div>
                          </div>
                        ) : (
                          <span>—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {error && (
          <div className="border-t border-rose-200 bg-rose-50 px-4 py-2 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-950/60 dark:text-rose-200">
            {error}
          </div>
        )}

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 border-t border-zinc-200 bg-zinc-50/70 px-4 py-2.5 select-none dark:border-zinc-800 dark:bg-zinc-950/60">
          <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
            {selectedActions.length} of {comparison.summary.differences} changed items
            selected
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="h-8 rounded-md border border-zinc-300 bg-white px-3 text-xs font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={selectedActions.length === 0 || submitting}
              onClick={handleSyncClick}
              className="flex h-8 items-center gap-1.5 rounded-md bg-blue-600 px-3.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50"
            >
              {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Sync Selected ({selectedActions.length})
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

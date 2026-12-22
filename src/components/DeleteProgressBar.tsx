import { memo } from "react";
import { AlertCircle, CheckCircle2, Loader2, X } from "lucide-react";
import type { DeleteProgressEvent } from "../types/transfer";
import { getBaseName } from "../utils/paths";

interface DeleteProgressBarProps {
  deletions: DeleteProgressEvent[];
  onDismiss: (id: string) => void;
}

export const DeleteProgressBar = memo(function DeleteProgressBar({ deletions, onDismiss }: DeleteProgressBarProps) {
  if (deletions.length === 0) return null;

  return (
    <div className="divide-y divide-rose-200/70 border-t border-rose-200 bg-rose-50/70 select-none dark:divide-rose-900/40 dark:border-rose-900/50 dark:bg-rose-950/25">
      {deletions.map((item) => {
        const isDeterminate = item.phase === "deleting" && item.totalItems > 0;
        const pct =
          item.phase === "completed"
            ? 100
            : isDeterminate
              ? Math.min(100, Math.round((item.deletedItems / item.totalItems) * 100))
              : 0;
        const name = getBaseName(item.targetPath);

        return (
          <div
            key={item.id}
            className="grid grid-cols-[18px_58px_1fr_200px_180px_24px] items-center gap-2.5 px-3 py-1.5 text-xs"
          >
            {item.phase === "completed" ? (
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
            ) : item.phase === "failed" ? (
              <AlertCircle className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400" />
            ) : (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-rose-600 dark:text-rose-400" />
            )}

            <span className="rounded bg-rose-200/70 px-1.5 py-0.5 text-center font-mono text-[9px] font-semibold uppercase text-rose-800 dark:bg-rose-900/50 dark:text-rose-200">
              {item.side}
            </span>

            <div className="min-w-0">
              <div className="truncate text-[11px] font-medium text-zinc-800 dark:text-zinc-200">
                Deleting {name}
              </div>
              {item.currentPath && item.phase !== "completed" && (
                <div className="truncate font-mono text-[10px] text-zinc-500 dark:text-zinc-400">
                  {item.currentPath}
                </div>
              )}
              {item.phase === "failed" && item.error && (
                <div
                  title={item.error}
                  className="truncate text-[10px] text-rose-600 dark:text-rose-300"
                >
                  {item.error}
                </div>
              )}
            </div>

            <div className="h-1.5 w-full overflow-hidden rounded-full bg-rose-200/70 dark:bg-rose-950/80">
              {item.phase === "scanning" ||
              (item.phase === "deleting" && item.totalItems === 0) ? (
                <div className="h-full w-1/2 animate-pulse rounded-full bg-rose-500" />
              ) : (
                <div
                  className={`h-full w-full origin-left ${
                    item.phase === "completed"
                      ? "bg-emerald-500"
                      : item.phase === "failed"
                        ? "bg-rose-600"
                        : "bg-rose-500"
                  }`}
                  style={{ transform: `scaleX(${pct / 100})` }}
                />
              )}
            </div>

            <div className="text-right font-mono text-[10px] text-zinc-600 dark:text-zinc-300">
              {item.phase === "scanning" &&
                `Scanning… (${item.totalItems} found)`}
              {item.phase === "deleting" &&
                (item.totalItems > 0
                  ? `Deleting ${item.deletedItems} / ${item.totalItems} (${pct}%)`
                  : "Deleting…")}
              {item.phase === "completed" &&
                `Deleted ${item.totalItems} item${item.totalItems === 1 ? "" : "s"}`}
              {item.phase === "failed" && "Delete failed"}
            </div>

            <div className="flex justify-end">
              {(item.phase === "completed" || item.phase === "failed") && (
                <button
                  type="button"
                  onClick={() => onDismiss(item.id)}
                  aria-label="Dismiss delete status"
                  className="rounded p-0.5 text-zinc-500 hover:bg-rose-100 hover:text-zinc-800 dark:text-zinc-400 dark:hover:bg-rose-900/50 dark:hover:text-zinc-100"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
});

import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowUpCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  ExternalLink,
  Loader2,
  X,
} from "lucide-react";
import {
  GITHUB_RELEASES_PAGE,
  openReleaseUrl,
  relaunchApp,
  type UpdateInfo,
  type UpdateProgress,
} from "../api/updater";

export interface UpdateBannerProps {
  update: UpdateInfo;
  onDismiss: () => void;
  /** When true, immediately starts download & install once for this update. */
  autoStartInstall?: boolean;
  /** Optional override for install+relaunch (defaults to update.downloadAndInstall + relaunchApp). */
  onInstall?: () => Promise<void>;
}

type InstallPhase =
  | "idle"
  | "downloading"
  | "installing"
  | "restarting"
  | "opened"
  | "error";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[unitIndex]}`;
}

function formatReleaseDate(raw: string | null): string | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

export const UpdateBanner = memo(function UpdateBanner({
  update,
  onDismiss,
  autoStartInstall = false,
  onInstall,
}: UpdateBannerProps) {
  const [phase, setPhase] = useState<InstallPhase>("idle");
  const [progress, setProgress] = useState<UpdateProgress | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notesExpanded, setNotesExpanded] = useState(false);

  const autoStartedVersionRef = useRef<string | null>(null);

  useEffect(() => {
    setPhase("idle");
    setProgress(null);
    setStatusMessage(null);
    setError(null);
    setNotesExpanded(false);
    autoStartedVersionRef.current = null;
  }, [update.version]);

  const isBusy =
    phase === "downloading" || phase === "installing" || phase === "restarting";

  const handleInstall = useCallback(async (): Promise<void> => {
    if (isBusy) return;
    setError(null);
    setStatusMessage(null);

    if (!update.canAutoInstall) {
      try {
        await openReleaseUrl(update.releaseUrl || GITHUB_RELEASES_PAGE);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        setPhase("error");
      }
      return;
    }

    setPhase("downloading");
    setProgress({
      phase: "started",
      downloadedBytes: 0,
      totalBytes: null,
      fraction: null,
    });

    try {
      if (onInstall) {
        await onInstall();
        setPhase("idle");
        setProgress(null);
        return;
      }

      const result = await update.downloadAndInstall((next) => {
        setProgress(next);
        if (next.phase === "restarting") {
          setPhase("restarting");
        } else if (next.phase === "installing" || next.phase === "finished") {
          setPhase("installing");
        } else {
          setPhase("downloading");
        }
      });

      if (result.relaunching) {
        // Native updater already spawned the updated app and scheduled exit.
        setPhase("restarting");
        if (result.message) setStatusMessage(result.message);
      } else if (result.launchedExternal) {
        setPhase("opened");
        setStatusMessage(result.message || "Installer opened.");
      } else {
        setPhase("restarting");
        await relaunchApp();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPhase("error");
    }
  }, [isBusy, onInstall, update]);

  useEffect(() => {
    if (
      autoStartInstall &&
      update.available &&
      update.canAutoInstall &&
      phase === "idle" &&
      autoStartedVersionRef.current !== update.version
    ) {
      autoStartedVersionRef.current = update.version;
      void handleInstall();
    }
  }, [autoStartInstall, update.available, update.canAutoInstall, update.version, phase, handleInstall]);

  if (!update.available) {
    return null;
  }

  const releaseDate = formatReleaseDate(update.date);
  const trimmedNotes = update.body?.trim() ?? "";
  const notesPreview =
    trimmedNotes.length > 180
      ? `${trimmedNotes.slice(0, 177).trimEnd()}…`
      : trimmedNotes;

  const fraction = progress?.fraction ?? null;
  const clampedFraction =
    fraction !== null ? Math.min(1, Math.max(0, fraction)) : null;
  const pct = clampedFraction !== null ? Math.round(clampedFraction * 100) : null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="border-b border-sky-200 bg-sky-50/90 text-zinc-900 select-none dark:border-sky-900/60 dark:bg-sky-950/40 dark:text-zinc-100"
    >
      <div className="flex flex-wrap items-center gap-2.5 px-3 py-1.5 text-xs">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {phase === "error" ? (
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-600 dark:text-rose-400" />
          ) : phase === "opened" ? (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
          ) : isBusy ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-600 dark:text-sky-400" />
          ) : (
            <ArrowUpCircle className="h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
          )}

          <span className="shrink-0 font-medium">
            UltraFTP{" "}
            <span className="font-mono font-semibold text-sky-700 dark:text-sky-300">
              v{update.version}
            </span>{" "}
            is available
          </span>

          {releaseDate && !isBusy && phase !== "opened" && (
            <span className="hidden shrink-0 text-[11px] text-zinc-500 sm:inline dark:text-zinc-400">
              ({releaseDate})
            </span>
          )}

          {trimmedNotes && (
            <button
              type="button"
              onClick={() => setNotesExpanded((prev) => !prev)}
              title={notesPreview}
              aria-expanded={notesExpanded}
              className="inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium text-sky-700 hover:bg-sky-100 dark:text-sky-300 dark:hover:bg-sky-900/50"
            >
              Release notes
              {notesExpanded ? (
                <ChevronUp className="h-3 w-3" />
              ) : (
                <ChevronDown className="h-3 w-3" />
              )}
            </button>
          )}

          {phase === "opened" && statusMessage && (
            <span className="min-w-0 truncate text-[11px] text-emerald-700 dark:text-emerald-300">
              {statusMessage}
            </span>
          )}

          {phase === "error" && error && (
            <span
              title={error}
              className="min-w-0 truncate text-[11px] text-rose-600 dark:text-rose-300"
            >
              {error}
            </span>
          )}
        </div>

        {isBusy && (
          <div className="flex items-center gap-2">
            <div
              className="h-1.5 w-36 overflow-hidden rounded-full bg-sky-200/80 dark:bg-sky-900/70"
              aria-label="Update download progress"
            >
              {phase === "downloading" && clampedFraction === null ? (
                <div className="h-full w-1/2 animate-pulse rounded-full bg-sky-500 dark:bg-sky-400" />
              ) : (
                <div
                  className="h-full w-full origin-left bg-sky-600 transition-transform duration-150 ease-out dark:bg-sky-400"
                  style={{
                    transform: `scaleX(${
                      phase === "installing" || phase === "restarting"
                        ? 1
                        : (clampedFraction ?? 0)
                    })`,
                  }}
                />
              )}
            </div>
            <span className="min-w-[96px] text-right font-mono text-[10px] text-zinc-600 dark:text-zinc-300">
              {phase === "restarting"
                ? "Restarting…"
                : phase === "installing"
                  ? "Installing…"
                  : progress && progress.totalBytes !== null && pct !== null
                    ? `${formatBytes(progress.downloadedBytes)} / ${formatBytes(progress.totalBytes)} (${pct}%)`
                    : progress
                      ? formatBytes(progress.downloadedBytes)
                      : "Starting…"}
            </span>
          </div>
        )}

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => void handleInstall()}
            disabled={isBusy}
            className="inline-flex items-center gap-1 rounded-md bg-sky-600 px-2.5 py-1 text-[11px] font-medium text-white shadow-xs transition-colors hover:bg-sky-700 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-sky-500 dark:text-zinc-950 dark:hover:bg-sky-400"
          >
            {isBusy ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : update.canAutoInstall ? (
              <Download className="h-3 w-3" />
            ) : (
              <ExternalLink className="h-3 w-3" />
            )}
            {update.canAutoInstall
              ? phase === "error"
                ? "Retry Download & Install"
                : phase === "opened"
                  ? "Open Installer Again"
                  : "Download & Install"
              : "Download Release"}
          </button>

          <button
            type="button"
            onClick={onDismiss}
            disabled={isBusy}
            aria-label="Dismiss update notification"
            title="Dismiss"
            className="rounded p-1 text-zinc-500 transition-colors hover:bg-sky-100 hover:text-zinc-800 disabled:cursor-not-allowed disabled:opacity-40 dark:text-zinc-400 dark:hover:bg-sky-900/50 dark:hover:text-zinc-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {notesExpanded && trimmedNotes && (
        <div className="border-t border-sky-200/70 bg-white/70 px-3 py-2 dark:border-sky-900/50 dark:bg-zinc-900/50">
          <div className="mb-1 text-[10px] font-semibold tracking-wide text-zinc-500 uppercase dark:text-zinc-400">
            What&apos;s new in v{update.version}
          </div>
          <pre className="max-h-36 overflow-y-auto whitespace-pre-wrap font-sans text-[11px] leading-relaxed text-zinc-700 select-text dark:text-zinc-300">
            {trimmedNotes}
          </pre>
        </div>
      )}
    </div>
  );
});

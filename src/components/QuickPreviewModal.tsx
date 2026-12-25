import { useEffect, useMemo, useState } from "react";
import {
  Check,
  Copy,
  FileCode2,
  FileQuestion,
  Image as ImageIcon,
  Loader2,
  Pencil,
  X,
} from "lucide-react";
import { formatBytes } from "./FilePane";

export type PreviewKind = "text" | "image" | "binary";

export interface FilePreview {
  kind: PreviewKind;
  mimeType: string;
  content: string;
  totalSize: number;
  truncated: boolean;
}

export interface QuickPreviewModalProps {
  isOpen: boolean;
  fileName: string;
  filePath: string;
  side: "local" | "remote";
  preview: FilePreview | null;
  loading: boolean;
  error: string | null;
  onClose: () => void;
  onEditInEditor?: () => void;
}

export function QuickPreviewModal({
  isOpen,
  fileName,
  filePath,
  side,
  preview,
  loading,
  error,
  onClose,
  onEditInEditor,
}: QuickPreviewModalProps) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setCopied(false);
  }, [isOpen, filePath]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === " ") {
        const target = e.target as HTMLElement | null;
        const tag = target?.tagName;
        if (
          tag === "INPUT" ||
          tag === "TEXTAREA" ||
          tag === "SELECT" ||
          tag === "BUTTON" ||
          target?.isContentEditable
        ) {
          return;
        }
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, onClose]);

  const lines = useMemo(() => {
    if (!preview || preview.kind !== "text") return [];
    if (preview.content.length === 0) return [""];
    return preview.content.split(/\r\n|\r|\n/);
  }, [preview]);

  if (!isOpen) return null;

  async function handleCopy() {
    if (!preview || preview.kind !== "text") return;
    try {
      await navigator.clipboard.writeText(preview.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failures
    }
  }

  const canEdit = side === "remote" && preview?.kind === "text" && !!onEditInEditor;

  const HeaderIcon =
    preview?.kind === "image"
      ? ImageIcon
      : preview?.kind === "binary"
        ? FileQuestion
        : FileCode2;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Quick preview: ${fileName}`}
        className="flex max-h-[85vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-zinc-900"
      >
        <div className="flex items-center justify-between gap-3 border-b border-zinc-200 px-4 py-2.5 select-none dark:border-zinc-800">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-blue-600/10 text-blue-600 dark:bg-blue-500/15 dark:text-blue-400">
              <HeaderIcon className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h3 className="truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                  {fileName}
                </h3>
                {preview && (
                  <span className="shrink-0 rounded-full bg-zinc-100 px-2 py-0.5 font-mono text-[10px] font-medium text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                    {formatBytes(preview.totalSize)}
                  </span>
                )}
                {preview?.truncated && (
                  <span className="shrink-0 rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-800 dark:border-amber-500/40 dark:bg-amber-950/60 dark:text-amber-200">
                    Truncated
                  </span>
                )}
              </div>
              <p
                className="truncate text-[11px] text-zinc-500 dark:text-zinc-400"
                title={filePath}
              >
                {side === "remote" ? "Remote" : "Local"} · {filePath}
                {preview?.mimeType ? ` · ${preview.mimeType}` : ""}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {preview?.kind === "text" && (
              <button
                type="button"
                onClick={handleCopy}
                className="flex h-7 items-center gap-1.5 rounded-md border border-zinc-300 bg-white px-2.5 text-[11px] font-medium text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
              >
                {copied ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-500" />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    Copy
                  </>
                )}
              </button>
            )}
            {canEdit && (
              <button
                type="button"
                onClick={onEditInEditor}
                className="flex h-7 items-center gap-1.5 rounded-md bg-blue-600 px-2.5 text-[11px] font-medium text-white hover:bg-blue-500"
              >
                <Pencil className="h-3.5 w-3.5" />
                Edit in Editor
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close preview"
              className="rounded-md p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="min-h-[240px] flex-1 overflow-auto bg-zinc-50 dark:bg-zinc-950">
          {loading ? (
            <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
              <Loader2 className="h-5 w-5 animate-spin text-blue-500" />
              <span>Loading preview…</span>
            </div>
          ) : error ? (
            <div className="p-6">
              <div className="rounded-md border border-rose-300 bg-rose-50 px-3 py-2.5 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-950/60 dark:text-rose-200">
                {error}
              </div>
            </div>
          ) : preview?.kind === "text" ? (
            <div className="flex min-w-max font-mono text-xs leading-5">
              <div
                aria-hidden="true"
                className="sticky left-0 shrink-0 border-r border-zinc-200 bg-zinc-100/90 px-2.5 py-3 text-right text-[11px] text-zinc-400 select-none dark:border-zinc-800 dark:bg-zinc-900/90 dark:text-zinc-600"
              >
                {lines.map((_, i) => (
                  <div key={i}>{i + 1}</div>
                ))}
              </div>
              <pre className="m-0 flex-1 px-3 py-3 text-zinc-800 select-text dark:text-zinc-200">
                {lines.map((line, i) => (
                  <div key={i} className="min-h-[1.25rem]">
                    {line || " "}
                  </div>
                ))}
              </pre>
            </div>
          ) : preview?.kind === "image" ? (
            <div className="flex min-h-[280px] items-center justify-center p-6">
              <div
                className="flex max-h-[65vh] max-w-full items-center justify-center overflow-hidden rounded-lg border border-zinc-200 p-2 shadow-sm dark:border-zinc-800"
                style={{
                  backgroundImage:
                    "linear-gradient(45deg, rgba(161,161,170,0.14) 25%, transparent 25%), linear-gradient(-45deg, rgba(161,161,170,0.14) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, rgba(161,161,170,0.14) 75%), linear-gradient(-45deg, transparent 75%, rgba(161,161,170,0.14) 75%)",
                  backgroundSize: "16px 16px",
                  backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0px",
                }}
              >
                <img
                  src={preview.content}
                  alt={fileName}
                  className="max-h-[62vh] max-w-full object-contain"
                />
              </div>
            </div>
          ) : preview?.kind === "binary" ? (
            <div className="flex min-h-[240px] flex-col items-center justify-center gap-2 p-8 text-center">
              <div className="flex h-11 w-11 items-center justify-center rounded-full bg-zinc-200/70 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">
                <FileQuestion className="h-5 w-5" />
              </div>
              <p className="text-sm font-medium text-zinc-800 dark:text-zinc-200">
                Preview unavailable
              </p>
              <p className="max-w-md text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
                {preview.content}
              </p>
            </div>
          ) : null}
        </div>

        <div className="flex items-center justify-between border-t border-zinc-200 bg-zinc-50/70 px-4 py-1.5 text-[11px] text-zinc-500 select-none dark:border-zinc-800 dark:bg-zinc-950/60 dark:text-zinc-400">
          <span>
            {preview?.truncated
              ? "Showing partial content — open in editor to view the full file."
              : "Press Space or Esc to close."}
          </span>
          <button
            type="button"
            onClick={onClose}
            className="rounded px-2 py-0.5 font-medium text-zinc-600 hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

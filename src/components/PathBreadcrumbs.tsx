import {
  Fragment,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type WheelEvent,
} from "react";
import { ArrowLeft, ArrowRight, ChevronRight, Pencil } from "lucide-react";
import { buildBreadcrumbs } from "../utils/paneHelpers";

export interface PathBreadcrumbsProps {
  path: string;
  side: "local" | "remote";
  disabled?: boolean;
  canBack?: boolean;
  canForward?: boolean;
  onBack?: () => void;
  onForward?: () => void;
  onNavigate: (path: string) => void;
  placeholder?: string;
  className?: string;
}

export const PathBreadcrumbs = memo(function PathBreadcrumbs({
  path,
  side,
  disabled = false,
  canBack = false,
  canForward = false,
  onBack,
  onForward,
  onNavigate,
  placeholder,
  className = "",
}: PathBreadcrumbsProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(path);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const segments = useMemo(() => buildBreadcrumbs(path, side), [path, side]);

  // Keep draft synced when path changes externally or edit mode closes
  useEffect(() => {
    if (!editing) {
      setDraft(path);
    }
  }, [path, editing]);

  // Exit edit mode if the pane becomes disabled (e.g. disconnected)
  useEffect(() => {
    if (disabled && editing) {
      setEditing(false);
      setDraft(path);
    }
  }, [disabled, editing, path]);

  // Focus & select the raw input when entering edit mode
  useEffect(() => {
    if (editing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [editing]);

  // Auto-scroll breadcrumb strip to reveal the current directory segment
  useEffect(() => {
    if (editing) return;
    const el = scrollRef.current;
    if (el && el.scrollWidth > el.clientWidth) {
      el.scrollLeft = el.scrollWidth;
    }
  }, [segments, editing]);

  const enterEditMode = () => {
    if (disabled) return;
    setDraft(path);
    setEditing(true);
  };

  const cancelEdit = () => {
    setDraft(path);
    setEditing(false);
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = draft.trim();
    setEditing(false);
    if (trimmed.length === 0) {
      setDraft(path);
      return;
    }
    onNavigate(trimmed);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      cancelEdit();
    }
  };

  const handleContainerClick = (e: MouseEvent<HTMLDivElement>) => {
    if (disabled) return;
    // Only enter edit mode when clicking empty bar area (not a segment or button)
    if (e.target === e.currentTarget || (e.target as HTMLElement).dataset.emptyTrack === "true") {
      enterEditMode();
    }
  };

  const handleWheel = (e: WheelEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    if (!el || el.scrollWidth <= el.clientWidth) return;
    if (e.deltaY !== 0 && e.deltaX === 0) {
      el.scrollLeft += e.deltaY;
    }
  };

  const effectivePlaceholder =
    placeholder ?? (disabled ? "Not connected" : side === "remote" ? "/" : "Path...");

  return (
    <div className={`flex min-w-0 flex-1 items-center gap-1 ${className}`}>
      {/* Back / Forward navigation buttons */}
      <button
        type="button"
        onClick={onBack}
        disabled={disabled || !canBack || !onBack}
        title="Back"
        aria-label="Go back"
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded border border-zinc-300 bg-white text-zinc-600 transition hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-300 dark:hover:bg-zinc-800"
      >
        <ArrowLeft className="h-3.5 w-3.5" />
      </button>

      <button
        type="button"
        onClick={onForward}
        disabled={disabled || !canForward || !onForward}
        title="Forward"
        aria-label="Go forward"
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded border border-zinc-300 bg-white text-zinc-600 transition hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-300 dark:hover:bg-zinc-800"
      >
        <ArrowRight className="h-3.5 w-3.5" />
      </button>

      {/* Breadcrumb strip or raw editable path input */}
      {editing ? (
        <form onSubmit={handleSubmit} className="min-w-0 flex-1">
          <input
            ref={inputRef}
            type="text"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={handleKeyDown}
            onBlur={cancelEdit}
            placeholder={effectivePlaceholder}
            aria-label="Edit path"
            spellCheck={false}
            autoComplete="off"
            className="h-7 w-full rounded border border-blue-500 bg-white px-2.5 font-mono text-xs text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:ring-1 focus:ring-blue-500/40 dark:bg-zinc-950 dark:text-zinc-100 dark:placeholder:text-zinc-600"
          />
        </form>
      ) : (
        <div
          onClick={handleContainerClick}
          className={`flex h-7 min-w-0 flex-1 items-center rounded border border-zinc-300 bg-white px-1 transition dark:border-zinc-800 dark:bg-zinc-950 ${
            disabled
              ? "cursor-default opacity-50"
              : "cursor-text hover:border-zinc-400 dark:hover:border-zinc-700"
          }`}
        >
          <div
            ref={scrollRef}
            onClick={handleContainerClick}
            onWheel={handleWheel}
            data-empty-track="true"
            role="navigation"
            aria-label="Path breadcrumbs"
            className="flex min-w-0 flex-1 items-center overflow-x-auto whitespace-nowrap px-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {segments.length === 0 ? (
              <span
                data-empty-track="true"
                className="truncate px-1 font-mono text-xs text-zinc-400 dark:text-zinc-600"
              >
                {effectivePlaceholder}
              </span>
            ) : (
              segments.map((segment, index) => {
                const isLast = index === segments.length - 1;
                return (
                  <Fragment key={`${index}:${segment.path}`}>
                    {index > 0 && (
                      <ChevronRight
                        aria-hidden="true"
                        className="pointer-events-none h-3 w-3 shrink-0 text-zinc-400 dark:text-zinc-600"
                      />
                    )}
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={(e) => {
                        e.stopPropagation();
                        onNavigate(segment.path);
                      }}
                      title={segment.path}
                      aria-current={isLast ? "location" : undefined}
                      className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-xs leading-tight transition focus:outline-none focus-visible:ring-1 focus-visible:ring-blue-500 disabled:cursor-default ${
                        isLast
                          ? "font-semibold text-zinc-900 hover:bg-zinc-100 dark:text-zinc-100 dark:hover:bg-zinc-800/80"
                          : "font-normal text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800/80 dark:hover:text-zinc-100"
                      }`}
                    >
                      {segment.label}
                    </button>
                  </Fragment>
                );
              })
            )}
          </div>

          <button
            type="button"
            disabled={disabled}
            onClick={(e) => {
              e.stopPropagation();
              enterEditMode();
            }}
            title="Edit path"
            aria-label="Edit path"
            className="ml-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 disabled:cursor-default disabled:hover:bg-transparent disabled:hover:text-zinc-400 dark:text-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-zinc-200 dark:disabled:hover:bg-transparent dark:disabled:hover:text-zinc-500"
          >
            <Pencil className="h-3 w-3" />
          </button>
        </div>
      )}
    </div>
  );
});

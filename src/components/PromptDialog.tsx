import { useEffect, useRef, useState, type FormEvent } from "react";
import { Loader2, X } from "lucide-react";

export type PromptDialogConfig =
  | {
      mode: "input";
      title: string;
      message?: string;
      label: string;
      initialValue: string;
      placeholder?: string;
      confirmLabel: string;
      onConfirm: (value: string) => Promise<void> | void;
    }
  | {
      mode: "confirm";
      title: string;
      message: string;
      confirmLabel: string;
      danger?: boolean;
      onConfirm: () => Promise<void> | void;
    };

interface PromptDialogProps {
  dialog: PromptDialogConfig | null;
  onClose: () => void;
}

export function PromptDialog({ dialog, onClose }: PromptDialogProps) {
  const [value, setValue] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!dialog) return;
    setError(null);
    setSubmitting(false);
    if (dialog.mode === "input") {
      setValue(dialog.initialValue);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    }
  }, [dialog]);

  useEffect(() => {
    if (!dialog) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !submitting) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [dialog, submitting, onClose]);

  if (!dialog) return null;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!dialog) return;
    setError(null);

    if (dialog.mode === "input") {
      const trimmed = value.trim();
      if (!trimmed) {
        setError("Value cannot be empty.");
        return;
      }
      setSubmitting(true);
      try {
        await dialog.onConfirm(trimmed);
        onClose();
      } catch (err) {
        setError(String(err));
      } finally {
        setSubmitting(false);
      }
    } else {
      setSubmitting(true);
      try {
        await dialog.onConfirm();
        onClose();
      } catch (err) {
        setError(String(err));
      } finally {
        setSubmitting(false);
      }
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <form
        onSubmit={handleSubmit}
        role="dialog"
        aria-modal="true"
        aria-label={dialog.title}
        className="w-full max-w-md overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-zinc-900"
      >
        <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-3 select-none dark:border-zinc-800">
          <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
            {dialog.title}
          </h3>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="Close"
            className="rounded p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3 p-4">
          {dialog.message && (
            <p className="text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
              {dialog.message}
            </p>
          )}

          {dialog.mode === "input" && (
            <div>
              <label
                htmlFor="prompt-dialog-input"
                className="mb-1 block text-[11px] font-medium text-zinc-600 dark:text-zinc-400"
              >
                {dialog.label}
              </label>
              <input
                id="prompt-dialog-input"
                ref={inputRef}
                type="text"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                placeholder={dialog.placeholder}
                className="h-8.5 w-full rounded-md border border-zinc-300 bg-white px-2.5 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-blue-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:placeholder:text-zinc-500"
              />
            </div>
          )}

          {error && (
            <div className="rounded-md border border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-950/60 dark:text-rose-200">
              {error}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-zinc-200 bg-zinc-50/70 px-4 py-2.5 select-none dark:border-zinc-800 dark:bg-zinc-950/60">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="h-8 rounded-md border border-zinc-300 bg-white px-3 text-xs font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={submitting}
            className={`flex h-8 items-center gap-1.5 rounded-md px-3.5 text-xs font-medium text-white disabled:opacity-60 ${
              dialog.mode === "confirm" && dialog.danger
                ? "bg-rose-600 hover:bg-rose-500"
                : "bg-blue-600 hover:bg-blue-500"
            }`}
          >
            {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {dialog.confirmLabel}
          </button>
        </div>
      </form>
    </div>
  );
}

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Loader2, Shield, X } from "lucide-react";

export interface PermissionsDialogProps {
  isOpen: boolean;
  targetName: string;
  targetPath: string;
  isDir: boolean;
  initialMode?: string | null;
  onApply: (modeOctal: string, recursive: boolean) => Promise<void> | void;
  onClose: () => void;
}

const SCOPE_ROWS = [
  { label: "Owner", shift: 6 },
  { label: "Group", shift: 3 },
  { label: "Other", shift: 0 },
] as const;

const BIT_COLS = [
  { label: "Read", short: "r", bit: 4 },
  { label: "Write", short: "w", bit: 2 },
  { label: "Execute", short: "x", bit: 1 },
] as const;

function parseSymbolicMode(raw: string): number | null {
  const s = raw.trim();
  const perms = s.length === 10 ? s.slice(1) : s;
  if (perms.length !== 9) return null;
  let mode = 0;
  // Owner
  if (perms[0] === "r") mode |= 0o400;
  if (perms[1] === "w") mode |= 0o200;
  if (perms[2] === "x") mode |= 0o100;
  else if (perms[2] === "s") mode |= 0o4100;
  else if (perms[2] === "S") mode |= 0o4000;
  // Group
  if (perms[3] === "r") mode |= 0o040;
  if (perms[4] === "w") mode |= 0o020;
  if (perms[5] === "x") mode |= 0o010;
  else if (perms[5] === "s") mode |= 0o2010;
  else if (perms[5] === "S") mode |= 0o2000;
  // Other
  if (perms[6] === "r") mode |= 0o004;
  if (perms[7] === "w") mode |= 0o002;
  if (perms[8] === "x") mode |= 0o001;
  else if (perms[8] === "t") mode |= 0o1001;
  else if (perms[8] === "T") mode |= 0o1000;
  return mode;
}

function parseInitialMode(raw: string | null | undefined, isDir: boolean): number {
  if (raw) {
    const trimmed = raw.trim();
    if (/^[0-7]{3,4}$/.test(trimmed)) {
      return parseInt(trimmed, 8);
    }
    const sym = parseSymbolicMode(trimmed);
    if (sym !== null) return sym;
  }
  return isDir ? 0o755 : 0o644;
}

function formatOctal(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(4, "0");
}

function formatSymbolic(mode: number): string {
  const chars = [
    mode & 0o400 ? "r" : "-",
    mode & 0o200 ? "w" : "-",
    mode & 0o4000 ? (mode & 0o100 ? "s" : "S") : mode & 0o100 ? "x" : "-",
    mode & 0o040 ? "r" : "-",
    mode & 0o020 ? "w" : "-",
    mode & 0o2000 ? (mode & 0o010 ? "s" : "S") : mode & 0o010 ? "x" : "-",
    mode & 0o004 ? "r" : "-",
    mode & 0o002 ? "w" : "-",
    mode & 0o1000 ? (mode & 0o001 ? "t" : "T") : mode & 0o001 ? "x" : "-",
  ];
  return chars.join("");
}

export function PermissionsDialog({
  isOpen,
  targetName,
  targetPath,
  isDir,
  initialMode,
  onApply,
  onClose,
}: PermissionsDialogProps) {
  const [mode, setMode] = useState<number>(() => parseInitialMode(initialMode, isDir));
  const [octalText, setOctalText] = useState<string>(() =>
    formatOctal(parseInitialMode(initialMode, isDir)),
  );
  const [recursive, setRecursive] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const octalInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const parsed = parseInitialMode(initialMode, isDir);
    setMode(parsed);
    setOctalText(formatOctal(parsed));
    setRecursive(false);
    setSubmitting(false);
    setError(null);
    requestAnimationFrame(() => {
      octalInputRef.current?.focus();
      octalInputRef.current?.select();
    });
  }, [isOpen, initialMode, isDir, targetPath]);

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

  const isOctalValid = /^[0-7]{3,4}$/.test(octalText.trim());
  const symbolicPreview = useMemo(() => formatSymbolic(mode), [mode]);

  if (!isOpen) return null;

  function toggleBit(shift: number, bit: number) {
    const mask = bit << shift;
    const next = mode ^ mask;
    setMode(next);
    setOctalText(formatOctal(next));
    setError(null);
  }

  function handleOctalChange(value: string) {
    const cleaned = value.trim();
    setOctalText(cleaned);
    if (/^[0-7]{3,4}$/.test(cleaned)) {
      setMode(parseInt(cleaned, 8));
      setError(null);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const cleaned = octalText.trim();
    if (!/^[0-7]{3,4}$/.test(cleaned)) {
      setError("Enter 3 or 4 octal digits (0–7), e.g. 0644 or 755.");
      return;
    }

    const normalized = formatOctal(parseInt(cleaned, 8));
    setError(null);
    setSubmitting(true);
    try {
      await onApply(normalized, isDir && recursive);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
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
      <form
        onSubmit={handleSubmit}
        role="dialog"
        aria-modal="true"
        aria-label="Edit permissions"
        className="w-full max-w-md overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-zinc-900"
      >
        <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-3 select-none dark:border-zinc-800">
          <div className="flex items-center gap-2 min-w-0">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-blue-600/10 text-blue-600 dark:bg-blue-500/15 dark:text-blue-400">
              <Shield className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h3 className="truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                Permissions
              </h3>
              <p
                className="truncate text-[11px] text-zinc-500 dark:text-zinc-400"
                title={targetPath}
              >
                {targetName}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="Close permissions dialog"
            className="rounded-md p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 p-4">
          <div className="overflow-hidden rounded-lg border border-zinc-200 dark:border-zinc-800">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-zinc-200 bg-zinc-50 text-zinc-600 dark:border-zinc-800 dark:bg-zinc-950/70 dark:text-zinc-400">
                  <th className="px-3 py-2 text-left font-medium">Scope</th>
                  {BIT_COLS.map((col) => (
                    <th key={col.short} className="px-3 py-2 text-center font-medium">
                      {col.label}{" "}
                      <span className="font-mono text-[10px] text-zinc-400 dark:text-zinc-500">
                        ({col.short})
                      </span>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
                {SCOPE_ROWS.map((row) => (
                  <tr
                    key={row.label}
                    className="bg-white dark:bg-zinc-900"
                  >
                    <td className="px-3 py-2 font-medium text-zinc-800 dark:text-zinc-200">
                      {row.label}
                    </td>
                    {BIT_COLS.map((col) => {
                      const checked = (mode & (col.bit << row.shift)) !== 0;
                      const id = `perm-${row.label.toLowerCase()}-${col.short}`;
                      return (
                        <td key={col.short} className="px-3 py-2 text-center">
                          <label
                            htmlFor={id}
                            className="inline-flex cursor-pointer items-center justify-center rounded p-1 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                          >
                            <input
                              id={id}
                              type="checkbox"
                              checked={checked}
                              disabled={submitting}
                              onChange={() => toggleBit(row.shift, col.bit)}
                              className="h-3.5 w-3.5 cursor-pointer rounded border-zinc-300 accent-blue-600 dark:border-zinc-700"
                            />
                          </label>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="flex items-center gap-3">
            <div className="flex-1">
              <label
                htmlFor="permissions-octal-input"
                className="mb-1 block text-[11px] font-medium text-zinc-600 dark:text-zinc-400"
              >
                Octal mode
              </label>
              <input
                id="permissions-octal-input"
                ref={octalInputRef}
                type="text"
                inputMode="numeric"
                maxLength={4}
                value={octalText}
                disabled={submitting}
                onChange={(e) => handleOctalChange(e.target.value)}
                placeholder="0644"
                className={`h-8.5 w-full rounded-md border bg-white px-2.5 font-mono text-xs text-zinc-900 placeholder:text-zinc-400 focus:outline-none dark:bg-zinc-950 dark:text-zinc-100 dark:placeholder:text-zinc-500 ${
                  isOctalValid
                    ? "border-zinc-300 focus:border-blue-500 dark:border-zinc-700"
                    : "border-rose-400 focus:border-rose-500 dark:border-rose-500/70"
                }`}
              />
            </div>

            <div className="shrink-0">
              <div className="mb-1 text-[11px] font-medium text-zinc-600 dark:text-zinc-400">
                Symbolic
              </div>
              <div className="flex h-8.5 items-center rounded-md border border-zinc-200 bg-zinc-50 px-3 font-mono text-xs tracking-wider text-zinc-700 dark:border-zinc-800 dark:bg-zinc-950/60 dark:text-zinc-300">
                {symbolicPreview}
              </div>
            </div>
          </div>

          {!isOctalValid && (
            <p className="text-[11px] text-rose-600 dark:text-rose-400">
              Use 3 or 4 octal digits (0–7), for example 0644 or 0755.
            </p>
          )}

          {isDir && (
            <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs text-zinc-700 select-none hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-950/60 dark:text-zinc-300 dark:hover:bg-zinc-800/70">
              <input
                type="checkbox"
                checked={recursive}
                disabled={submitting}
                onChange={(e) => setRecursive(e.target.checked)}
                className="h-3.5 w-3.5 cursor-pointer rounded border-zinc-300 accent-blue-600 dark:border-zinc-700"
              />
              <span>Apply recursively to subdirectories and files</span>
            </label>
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
            disabled={submitting || !isOctalValid}
            className="flex h-8 items-center gap-1.5 rounded-md bg-blue-600 px-3.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-60"
          >
            {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Apply
          </button>
        </div>
      </form>
    </div>
  );
}

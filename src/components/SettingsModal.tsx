import { useEffect, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  ArrowUpCircle,
  Download,
  FileCode2,
  FolderOpen,
  Layers,
  Loader2,
  Save,
  Settings,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { pickEditorExecutable } from "../api/tauri";
import {
  checkForUpdateWithStatus,
  getCurrentAppVersion,
  type UpdateCheckStatus,
  type UpdateInfo,
} from "../api/updater";
import type { AppSettings, ConflictPolicy } from "../types/transfer";
import { playSound, type SoundEffect } from "../utils/sounds";

interface SettingsModalProps {
  isOpen: boolean;
  settings: AppSettings;
  onClose: () => void;
  onSave: (next: AppSettings) => Promise<AppSettings>;
  onUpdateFound?: (update: UpdateInfo) => void;
  onInstallUpdate?: (update: UpdateInfo) => void;
}

const CONFLICT_POLICY_OPTIONS: { value: ConflictPolicy; label: string }[] = [
  { value: "ask", label: "Ask every time" },
  { value: "overwrite", label: "Overwrite" },
  { value: "skip", label: "Skip" },
  { value: "overwriteNewerOrDifferent", label: "Overwrite if Newer or Different" },
  { value: "resume", label: "Resume partial transfers" },
];

const EDITOR_PRESETS: { label: string; value: string }[] = [
  { label: "System Default", value: "" },
  { label: "VS Code", value: "code" },
  { label: "Cursor", value: "cursor" },
  { label: "Zed", value: "zed" },
  { label: "Sublime Text", value: "subl" },
  { label: "Notepad++", value: "notepad++" },
];

const CONCURRENCY_PRESETS = [1, 2, 4, 8, 12];

const SOUND_PREVIEWS: { effect: SoundEffect; label: string }[] = [
  { effect: "connect", label: "Connect" },
  { effect: "disconnect", label: "Disconnect" },
  { effect: "transferComplete", label: "Transfer" },
  { effect: "alert", label: "Alert" },
  { effect: "error", label: "Error" },
];

export function SettingsModal({
  isOpen,
  settings,
  onClose,
  onSave,
  onUpdateFound,
  onInstallUpdate,
}: SettingsModalProps) {
  const [editor, setEditor] = useState("");
  const [maxConcurrent, setMaxConcurrent] = useState(4);
  const [conflictPolicy, setConflictPolicy] = useState<ConflictPolicy>("ask");
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [appVersion, setAppVersion] = useState<string | null>(null);
  const [foundUpdate, setFoundUpdate] = useState<UpdateInfo | null>(null);
  const [updateStatus, setUpdateStatus] = useState<{
    kind: UpdateCheckStatus;
    message: string;
  } | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setEditor(settings.defaultEditor ?? "");
    setMaxConcurrent(settings.maxConcurrentTransfers || 4);
    setConflictPolicy(settings.defaultConflictPolicy ?? "ask");
    setSoundEnabled(settings.soundEnabled ?? true);
    setError(null);
    setSaving(false);
    setCheckingUpdate(false);
    setFoundUpdate(null);
    setUpdateStatus(null);
    let active = true;
    getCurrentAppVersion().then((v) => {
      if (active && v !== "0.0.0") setAppVersion(v);
    });
    return () => {
      active = false;
    };
  }, [isOpen, settings]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !saving) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, saving, onClose]);

  if (!isOpen) return null;

  async function handleBrowse() {
    const selected = await pickEditorExecutable();
    if (selected) {
      setEditor(selected.includes(" ") ? `"${selected}"` : selected);
    }
  }

  function setClampedConcurrency(raw: number) {
    if (!Number.isFinite(raw)) return;
    setMaxConcurrent(Math.min(16, Math.max(1, Math.round(raw))));
  }

  async function handleCheckUpdates() {
    setCheckingUpdate(true);
    setFoundUpdate(null);
    setUpdateStatus(null);
    try {
      const result = await checkForUpdateWithStatus({ allowInDev: true });
      setUpdateStatus({ kind: result.status, message: result.message });
      if (result.status === "available" && result.update) {
        setFoundUpdate(result.update);
        onUpdateFound?.(result.update);
      }
    } catch (err) {
      setUpdateStatus({
        kind: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setCheckingUpdate(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      await onSave({
        defaultEditor: editor.trim() || null,
        maxConcurrentTransfers: Math.min(16, Math.max(1, maxConcurrent)),
        defaultConflictPolicy: conflictPolicy,
        soundEnabled,
      });
      onClose();
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <form
        onSubmit={handleSubmit}
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        className="w-full max-w-lg overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-zinc-900"
      >
        <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-3 select-none dark:border-zinc-800">
          <div className="flex items-center gap-2">
            <div className="flex h-7 w-7 items-center justify-center rounded-md bg-blue-600/10 text-blue-600 dark:bg-blue-500/15 dark:text-blue-400">
              <Settings className="h-4 w-4" />
            </div>
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              Settings
            </h2>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label="Close settings"
            className="rounded-md p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-5 p-5">
          {/* Transfers section */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Layers className="h-4 w-4 text-zinc-500 dark:text-zinc-400" />
                <span className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                  Concurrent File Transfers
                </span>
              </div>
              <span className="rounded-full bg-zinc-100 px-2 py-0.5 font-mono text-[11px] font-semibold text-zinc-700 dark:bg-zinc-800 dark:text-zinc-200">
                {maxConcurrent} at a time
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {CONCURRENCY_PRESETS.map((n) => {
                const active = maxConcurrent === n;
                return (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setMaxConcurrent(n)}
                    className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition ${
                      active
                        ? "border-blue-500 bg-blue-600/10 text-blue-700 dark:border-blue-400/60 dark:bg-blue-500/15 dark:text-blue-300"
                        : "border-zinc-300 bg-zinc-50 text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-300 dark:hover:bg-zinc-800"
                    }`}
                  >
                    {n}
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-3">
              <input
                type="range"
                min={1}
                max={16}
                step={1}
                value={maxConcurrent}
                onChange={(e) => setClampedConcurrency(Number(e.target.value))}
                aria-label="Concurrent file transfers slider"
                className="flex-1 accent-blue-600"
              />
              <input
                type="number"
                min={1}
                max={16}
                value={maxConcurrent}
                onChange={(e) => setClampedConcurrency(Number(e.target.value))}
                aria-label="Concurrent file transfers count"
                className="h-8 w-16 rounded-md border border-zinc-300 bg-white px-2 text-center font-mono text-xs text-zinc-900 focus:border-blue-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
              />
            </div>

            <p className="text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
              Applies to both multi-file selections and files inside recursive folder
              transfers. Most SSH servers allow up to 8–10 simultaneous channels per
              session.
            </p>
          </div>

          <div className="h-px bg-zinc-200 dark:bg-zinc-800" />

          {/* Default Conflict Policy section */}
          <div className="space-y-2.5">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-zinc-500 dark:text-zinc-400" />
              <label
                htmlFor="settings-conflict-policy"
                className="text-xs font-semibold text-zinc-900 dark:text-zinc-100"
              >
                Default Conflict Policy
              </label>
            </div>
            <select
              id="settings-conflict-policy"
              value={conflictPolicy}
              onChange={(e) => setConflictPolicy(e.target.value as ConflictPolicy)}
              className="h-8.5 w-full rounded-md border border-zinc-300 bg-white px-2.5 text-xs text-zinc-900 focus:border-blue-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
            >
              {CONFLICT_POLICY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <p className="text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
              Controls what happens when uploading or downloading a file that already exists
              at the destination.
            </p>
          </div>

          <div className="h-px bg-zinc-200 dark:bg-zinc-800" />

          {/* Audio Indicators section */}
          <div className="space-y-2.5">
            <div className="flex items-center gap-2">
              {soundEnabled ? (
                <Volume2 className="h-4 w-4 text-zinc-500 dark:text-zinc-400" />
              ) : (
                <VolumeX className="h-4 w-4 text-zinc-400 dark:text-zinc-500" />
              )}
              <span className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                Audio Indicators
              </span>
            </div>
            <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-700 select-none dark:text-zinc-300">
              <input
                type="checkbox"
                checked={soundEnabled}
                onChange={(e) => setSoundEnabled(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-zinc-300 text-blue-600 focus:ring-blue-500 dark:border-zinc-600 dark:bg-zinc-950"
              />
              Play sound effects for connections, transfers, alerts, and errors
            </label>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="mr-1 text-[11px] text-zinc-500 dark:text-zinc-400">
                Preview:
              </span>
              {SOUND_PREVIEWS.map(({ effect, label }) => (
                <button
                  key={effect}
                  type="button"
                  onClick={() => playSound(effect, { force: true })}
                  className="rounded-md border border-zinc-300 bg-zinc-50 px-2 py-1 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-300 dark:hover:bg-zinc-800"
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="h-px bg-zinc-200 dark:bg-zinc-800" />

          {/* Updates section */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <ArrowUpCircle className="h-4 w-4 text-zinc-500 dark:text-zinc-400" />
                <span className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                  Application Updates
                </span>
                {appVersion && (
                  <span className="rounded-full bg-zinc-100 px-2 py-0.5 font-mono text-[10px] font-medium text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                    v{appVersion}
                  </span>
                )}
              </div>
              <button
                type="button"
                disabled={checkingUpdate}
                onClick={handleCheckUpdates}
                className="flex h-8 items-center gap-1.5 rounded-md border border-zinc-300 bg-white px-2.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
              >
                {checkingUpdate ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ArrowUpCircle className="h-3.5 w-3.5" />
                )}
                {checkingUpdate ? "Checking…" : "Check for Updates"}
              </button>
            </div>
            {updateStatus && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p
                  className={`text-[11px] ${
                    updateStatus.kind === "available"
                      ? "font-medium text-blue-600 dark:text-blue-400"
                      : updateStatus.kind === "up-to-date"
                        ? "text-emerald-600 dark:text-emerald-400"
                        : updateStatus.kind === "error"
                          ? "text-rose-600 dark:text-rose-400"
                          : "text-zinc-500 dark:text-zinc-400"
                  }`}
                >
                  {updateStatus.message}
                </p>
                {foundUpdate && onInstallUpdate && (
                  <button
                    type="button"
                    onClick={() => onInstallUpdate(foundUpdate)}
                    className="inline-flex h-7 items-center gap-1 rounded-md bg-blue-600 px-2.5 text-[11px] font-medium text-white transition hover:bg-blue-500"
                  >
                    <Download className="h-3 w-3" />
                    {foundUpdate.canAutoInstall
                      ? "Download & Install"
                      : "Download Release"}
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="h-px bg-zinc-200 dark:bg-zinc-800" />

          {/* Default editor section */}
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <FileCode2 className="h-4 w-4 text-zinc-500 dark:text-zinc-400" />
              <span className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                Default Remote File Editor
              </span>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {EDITOR_PRESETS.map((preset) => {
                const active = editor.trim() === preset.value;
                return (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => setEditor(preset.value)}
                    className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition ${
                      active
                        ? "border-blue-500 bg-blue-600/10 text-blue-700 dark:border-blue-400/60 dark:bg-blue-500/15 dark:text-blue-300"
                        : "border-zinc-300 bg-zinc-50 text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-300 dark:hover:bg-zinc-800"
                    }`}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>

            <div>
              <label
                htmlFor="settings-editor"
                className="mb-1 block text-[11px] font-medium text-zinc-600 dark:text-zinc-400"
              >
                Editor command or executable path (leave empty for system default)
              </label>
              <div className="flex gap-1.5">
                <input
                  id="settings-editor"
                  type="text"
                  value={editor}
                  onChange={(e) => setEditor(e.target.value)}
                  placeholder="code --reuse-window (or full path to editor)"
                  className="h-8.5 w-full rounded-md border border-zinc-300 bg-white px-2.5 font-mono text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-blue-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:placeholder:text-zinc-500"
                />
                <button
                  type="button"
                  onClick={handleBrowse}
                  title="Browse for editor executable"
                  className="flex h-8.5 shrink-0 items-center gap-1.5 rounded-md border border-zinc-300 bg-white px-2.5 text-xs text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  Browse
                </button>
              </div>
            </div>

            <p className="rounded-md border border-zinc-200 bg-zinc-50 px-3 py-2 text-[11px] leading-relaxed text-zinc-600 dark:border-zinc-800 dark:bg-zinc-950/60 dark:text-zinc-400">
              When editing a remote file, UltraFTP downloads a temporary copy, opens it in this
              editor, watches it for saves, and asks before uploading your changes back to the
              server.
            </p>
          </div>

          {error && (
            <div className="rounded-md border border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-950/60 dark:text-rose-200">
              {error}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-zinc-200 bg-zinc-50/70 px-4 py-2.5 select-none dark:border-zinc-800 dark:bg-zinc-950/60">
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="h-8 rounded-md border border-zinc-300 bg-white px-3 text-xs font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving}
            className="flex h-8 items-center gap-1.5 rounded-md bg-blue-600 px-3.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-60"
          >
            {saving ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="h-3.5 w-3.5" />
            )}
            Save Settings
          </button>
        </div>
      </form>
    </div>
  );
}

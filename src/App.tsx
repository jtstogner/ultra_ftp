import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  Clipboard,
  Copy,
  FilePenLine,
  Loader2,
  Scissors,
  TextSelect,
  Upload,
  X,
} from "lucide-react";
import {
  clearCompletedTransfers,
  closeRemoteEdit,
  connect,
  connectProfile,
  createLocalDir,
  createRemoteDir,
  deleteLocalEntries,
  deleteProfile,
  deleteRemoteEntries,
  disconnect,
  getLocalHome,
  getSettings,
  inspectLocalPaths,
  listLocalDir,
  listProfiles,
  listRemoteDir,
  listTransfers,
  onDeleteProgress,
  onNativeDragDrop,
  onRemoteEditChanged,
  onTransferProgress,
  openRemoteFileForEdit,
  readClipboardText,
  renameLocalEntry,
  renameRemoteEntry,
  saveProfile,
  saveRemoteEdit,
  saveSettings,
  transferFile,
  writeClipboardText,
} from "./api/tauri";
import { ConnectionBar } from "./components/ConnectionBar";
import { ConnectionManager } from "./components/ConnectionManager";
import {
  ContextMenu,
  type ContextMenuItem,
  type ContextMenuState,
} from "./components/ContextMenu";
import { DeleteProgressBar } from "./components/DeleteProgressBar";
import {
  FilePane,
  formatBytes,
  type InternalDragPayload,
} from "./components/FilePane";
import { PromptDialog, type PromptDialogConfig } from "./components/PromptDialog";
import { SettingsModal } from "./components/SettingsModal";
import { TransferQueue } from "./components/TransferQueue";
import { useTheme } from "./hooks/useTheme";
import { pruneSelectedPaths, reconcileFileEntries } from "./utils/fileEntries";
import { getParentPath, isMacOS, joinPath } from "./utils/paths";
import type {
  AppSettings,
  ConnectionConfig,
  ConnectionProfile,
  DeleteProgressEvent,
  FileEntry,
  QuickConnectDraft,
  RemoteEditChangedEvent,
  RemoteEditSession,
  SaveProfileInput,
  SessionInfo,
  TransferProgressEvent,
  TransferRecord,
} from "./types/transfer";

function validateEntryName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error("Name cannot be empty.");
  }
  if (trimmed === "." || trimmed === "..") {
    throw new Error("Name cannot be '.' or '..'.");
  }
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    throw new Error("Name cannot contain path separators ('/' or '\\').");
  }
  return trimmed;
}

function isEditableElement(
  target: EventTarget | null,
): target is HTMLInputElement | HTMLTextAreaElement {
  if (target instanceof HTMLTextAreaElement) {
    return !target.disabled;
  }
  if (target instanceof HTMLInputElement) {
    if (target.disabled) return false;
    const textTypes = new Set([
      "text",
      "password",
      "search",
      "url",
      "email",
      "tel",
      "number",
    ]);
    return textTypes.has(target.type);
  }
  return false;
}

function replaceInputSelection(
  el: HTMLInputElement | HTMLTextAreaElement,
  replacement: string,
  selStart?: number,
  selEnd?: number,
) {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;

  const len = el.value.length;
  const rawStart = selStart ?? el.selectionStart ?? len;
  const rawEnd = selEnd ?? el.selectionEnd ?? rawStart;
  const start = Math.max(0, Math.min(len, rawStart));
  const end = Math.max(start, Math.min(len, rawEnd));
  const nextValue = el.value.slice(0, start) + replacement + el.value.slice(end);

  if (setter) {
    setter.call(el, nextValue);
  } else {
    el.value = nextValue;
  }

  el.dispatchEvent(new Event("input", { bubbles: true }));
  const caret = start + replacement.length;
  try {
    el.setSelectionRange(caret, caret);
  } catch {
    // Some input types (e.g. number) do not support setSelectionRange
  }
}

const LEFT_PANE_STORAGE_KEY = "ultra-ftp.left-pane-pct";
const QUEUE_HEIGHT_STORAGE_KEY = "ultra-ftp.queue-height-px";
const DEFAULT_LEFT_PANE_PCT = 50;
const MIN_LEFT_PANE_PCT = 20;
const MAX_LEFT_PANE_PCT = 80;
const DEFAULT_QUEUE_HEIGHT_PX = 176;
const MIN_QUEUE_HEIGHT_PX = 96;
const MAX_QUEUE_HEIGHT_PX = 560;

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function loadNumberFromStorage(
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return fallback;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return fallback;
    return clampNumber(parsed, min, max);
  } catch {
    return fallback;
  }
}

function saveNumberToStorage(key: string, value: number) {
  try {
    window.localStorage.setItem(key, String(value));
  } catch {
    // Ignore storage write errors
  }
}

export default function App() {
  const { theme, setTheme } = useTheme();

  const [leftPanePct, setLeftPanePct] = useState(() =>
    loadNumberFromStorage(
      LEFT_PANE_STORAGE_KEY,
      DEFAULT_LEFT_PANE_PCT,
      MIN_LEFT_PANE_PCT,
      MAX_LEFT_PANE_PCT,
    ),
  );
  const [queueHeight, setQueueHeight] = useState(() =>
    loadNumberFromStorage(
      QUEUE_HEIGHT_STORAGE_KEY,
      DEFAULT_QUEUE_HEIGHT_PX,
      MIN_QUEUE_HEIGHT_PX,
      MAX_QUEUE_HEIGHT_PX,
    ),
  );
  const [draggingSplit, setDraggingSplit] = useState<"vertical" | "horizontal" | null>(
    null,
  );
  const mainSplitRef = useRef<HTMLElement | null>(null);
  const queueWrapRef = useRef<HTMLDivElement | null>(null);
  const splitCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      if (splitCleanupRef.current) {
        splitCleanupRef.current();
        splitCleanupRef.current = null;
      }
    };
  }, []);

  const [session, setSession] = useState<SessionInfo | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [connError, setConnError] = useState<string | null>(null);

  const [settings, setSettings] = useState<AppSettings>({
    defaultEditor: null,
    maxConcurrentTransfers: 4,
  });
  const [settingsOpen, setSettingsOpen] = useState(false);

  const [profiles, setProfiles] = useState<ConnectionProfile[]>([]);
  const [activeProfileId, setActiveProfileId] = useState<string | null>(null);
  const [managerOpen, setManagerOpen] = useState(false);
  const [managerDraft, setManagerDraft] = useState<QuickConnectDraft | null>(null);
  const [quickConnectDraft, setQuickConnectDraft] = useState<QuickConnectDraft | null>(
    null,
  );

  const [localPath, setLocalPath] = useState("");
  const [localEntries, setLocalEntries] = useState<FileEntry[]>([]);
  const [localSelected, setLocalSelected] = useState<string[]>([]);
  const [localLoading, setLocalLoading] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const [remotePath, setRemotePath] = useState("");
  const [remoteEntries, setRemoteEntries] = useState<FileEntry[]>([]);
  const [remoteSelected, setRemoteSelected] = useState<string[]>([]);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [remoteLiveSync, setRemoteLiveSync] = useState(true);

  const [transfers, setTransfers] = useState<TransferRecord[]>([]);
  const [contextMenu, setContextMenu] = useState<ContextMenuState>(null);
  const [dialog, setDialog] = useState<PromptDialogConfig | null>(null);

  const [remoteEdits, setRemoteEdits] = useState<RemoteEditSession[]>([]);
  const [pendingEditPrompts, setPendingEditPrompts] = useState<RemoteEditChangedEvent[]>(
    [],
  );
  const [savingEditId, setSavingEditId] = useState<string | null>(null);
  const [deletions, setDeletions] = useState<DeleteProgressEvent[]>([]);
  const [activeDrag, setActiveDrag] = useState<InternalDragPayload | null>(null);
  const [externalDropTarget, setExternalDropTarget] = useState<{
    side: "local" | "remote";
    folderPath: string | null;
  } | null>(null);

  const sessionRef = useRef<SessionInfo | null>(null);
  const remotePathRef = useRef("");
  const localPathRef = useRef("");
  const activeDragRef = useRef<InternalDragPayload | null>(null);
  const remoteLoadGenRef = useRef(0);
  const remoteSyncInFlightRef = useRef(false);
  const remotePollErrorsRef = useRef(0);
  const hasActiveRemoteMutationRef = useRef(false);
  sessionRef.current = session;
  remotePathRef.current = remotePath;
  localPathRef.current = localPath;
  activeDragRef.current = activeDrag;
  hasActiveRemoteMutationRef.current =
    transfers.some(
      (t) =>
        t.direction === "upload" &&
        (t.status === "preparing" || t.status === "inProgress"),
    ) ||
    deletions.some(
      (d) =>
        d.side === "remote" && (d.phase === "scanning" || d.phase === "deleting"),
    );

  const handleToggleRemoteLiveSync = useCallback(() => {
    setRemoteLiveSync((v) => !v);
  }, []);

  const closeContextMenu = useCallback(() => setContextMenu(null), []);
  const openContextMenu = useCallback(
    (x: number, y: number, items: ContextMenuItem[]) => {
      setContextMenu({ x, y, items });
    },
    [],
  );

  const copyText = useCallback((text: string) => {
    writeClipboardText(text).catch(() => {});
  }, []);

  const loadLocal = useCallback(async (path: string) => {
    setLocalLoading(true);
    setLocalError(null);
    try {
      const entries = await listLocalDir(path);
      setLocalPath(path);
      setLocalEntries(entries);
      setLocalSelected([]);
    } catch (err) {
      setLocalError(String(err));
    } finally {
      setLocalLoading(false);
    }
  }, []);

  const loadRemote = useCallback(async (path: string) => {
    const gen = ++remoteLoadGenRef.current;
    remotePollErrorsRef.current = 0;
    const isSamePath = remotePathRef.current === path;
    setRemoteLoading(true);
    setRemoteError(null);
    try {
      const entries = await listRemoteDir(path);
      if (remoteLoadGenRef.current !== gen) return;
      setRemotePath(path);
      if (isSamePath) {
        setRemoteEntries((prev) => {
          const reconciled = reconcileFileEntries(prev, entries);
          return reconciled.changed ? reconciled.entries : prev;
        });
        setRemoteSelected((prev) => pruneSelectedPaths(prev, entries));
      } else {
        setRemoteEntries(entries);
        setRemoteSelected([]);
      }
    } catch (err) {
      if (remoteLoadGenRef.current !== gen) return;
      setRemoteError(String(err));
    } finally {
      if (remoteLoadGenRef.current === gen) {
        setRemoteLoading(false);
      }
    }
  }, []);

  const refreshRemoteSilent = useCallback(async () => {
    const currentSession = sessionRef.current;
    const targetPath = remotePathRef.current;
    if (
      !currentSession ||
      !targetPath ||
      remoteSyncInFlightRef.current ||
      activeDragRef.current !== null ||
      document.hidden
    ) {
      return;
    }

    const gen = remoteLoadGenRef.current;
    const sessionId = currentSession.sessionId;
    remoteSyncInFlightRef.current = true;
    try {
      const entries = await listRemoteDir(targetPath);
      remotePollErrorsRef.current = 0;
      if (
        remoteLoadGenRef.current !== gen ||
        remotePathRef.current !== targetPath ||
        sessionRef.current?.sessionId !== sessionId
      ) {
        return;
      }
      let didChange = false;
      setRemoteEntries((prev) => {
        const reconciled = reconcileFileEntries(prev, entries);
        didChange = reconciled.changed;
        return reconciled.changed ? reconciled.entries : prev;
      });
      if (didChange) {
        setRemoteSelected((prev) => pruneSelectedPaths(prev, entries));
      }
      setRemoteError((prev) => (prev === null ? prev : null));
    } catch {
      remotePollErrorsRef.current += 1;
    } finally {
      remoteSyncInFlightRef.current = false;
    }
  }, []);

  const refreshProfiles = useCallback(async () => {
    const list = await listProfiles();
    setProfiles(list);
    return list;
  }, []);

  // Globally suppress default WebView context menu; show custom edit menu on inputs.
  useEffect(() => {
    const handleContextMenu = (e: MouseEvent) => {
      e.preventDefault();

      if (isEditableElement(e.target)) {
        const el = e.target;
        const wasFocused = document.activeElement === el;
        const start = wasFocused ? (el.selectionStart ?? el.value.length) : el.value.length;
        const end = wasFocused ? (el.selectionEnd ?? el.value.length) : el.value.length;
        const hasSelection = end > start;
        const isPassword = el instanceof HTMLInputElement && el.type === "password";
        const mod = isMacOS() ? "⌘" : "Ctrl+";

        openContextMenu(e.clientX, e.clientY, [
          {
            id: "edit-cut",
            label: "Cut",
            icon: Scissors,
            shortcut: `${mod}X`,
            disabled: el.readOnly || !hasSelection || isPassword,
            onSelect: () => {
              const selected = el.value.slice(start, end);
              copyText(selected);
              el.focus();
              replaceInputSelection(el, "", start, end);
            },
          },
          {
            id: "edit-copy",
            label: "Copy",
            icon: Copy,
            shortcut: `${mod}C`,
            disabled: !hasSelection || isPassword,
            onSelect: () => {
              copyText(el.value.slice(start, end));
              el.focus();
            },
          },
          {
            id: "edit-paste",
            label: "Paste",
            icon: Clipboard,
            shortcut: `${mod}V`,
            disabled: el.readOnly,
            onSelect: () => {
              readClipboardText()
                .then((text) => {
                  if (text.length > 0) {
                    el.focus();
                    replaceInputSelection(el, text, start, end);
                  }
                })
                .catch(() => {});
            },
          },
          { type: "separator", id: "edit-sep" },
          {
            id: "edit-select-all",
            label: "Select All",
            icon: TextSelect,
            shortcut: `${mod}A`,
            disabled: el.value.length === 0,
            onSelect: () => {
              el.focus();
              el.select();
            },
          },
        ]);
        return;
      }

      setContextMenu(null);
    };

    document.addEventListener("contextmenu", handleContextMenu);
    return () => document.removeEventListener("contextmenu", handleContextMenu);
  }, [openContextMenu, copyText]);

  useEffect(() => {
    let active = true;

    async function init() {
      try {
        const home = await getLocalHome();
        if (active) {
          await loadLocal(home);
        }
      } catch (err) {
        if (active) setLocalError(String(err));
      }

      try {
        const existing = await listTransfers();
        if (active) setTransfers(existing);
      } catch {
        // Ignore if transfer history is unavailable on startup
      }

      try {
        const saved = await listProfiles();
        if (active) setProfiles(saved);
      } catch {
        // Ignore if profiles cannot be read on startup
      }

      try {
        const loadedSettings = await getSettings();
        if (active) setSettings(loadedSettings);
      } catch {
        // Ignore if settings cannot be read on startup
      }
    }

    init();

    const pendingTransfers = new Map<string, TransferProgressEvent>();
    let transferFlushTimer: number | null = null;

    const flushTransfers = () => {
      if (transferFlushTimer !== null) {
        window.clearTimeout(transferFlushTimer);
        transferFlushTimer = null;
      }
      if (pendingTransfers.size === 0) return;
      const batch = new Map(pendingTransfers);
      pendingTransfers.clear();

      setTransfers((prev) => {
        let missing = false;
        const next = prev.map((item) => {
          const evt = batch.get(item.id);
          if (!evt) return item;
          batch.delete(item.id);
          return {
            ...item,
            isDir: evt.isDir,
            transferredBytes: evt.transferredBytes,
            totalBytes: evt.totalBytes || item.totalBytes,
            filesTotal: evt.filesTotal ?? item.filesTotal,
            filesCompleted: evt.filesCompleted ?? item.filesCompleted,
            currentFile: evt.currentFile,
            status: evt.status,
            error: evt.error,
          };
        });
        if (batch.size > 0) {
          missing = true;
        }
        if (missing) {
          listTransfers()
            .then((records) => {
              if (active) setTransfers(records);
            })
            .catch(() => {});
        }
        return next;
      });
    };

    const unlistenProgressPromise = onTransferProgress((evt) => {
      pendingTransfers.set(evt.id, evt);
      if (evt.status === "completed" || evt.status === "failed") {
        flushTransfers();
      } else if (transferFlushTimer === null) {
        transferFlushTimer = window.setTimeout(flushTransfers, 60);
      }
    });

    const unlistenEditPromise = onRemoteEditChanged((evt) => {
      setPendingEditPrompts((prev) => {
        const exists = prev.some((p) => p.editId === evt.editId);
        if (exists) {
          return prev.map((p) => (p.editId === evt.editId ? evt : p));
        }
        return [...prev, evt];
      });
    });

    const pendingDeletes = new Map<string, DeleteProgressEvent>();
    let deleteFlushTimer: number | null = null;

    const flushDeletes = () => {
      if (deleteFlushTimer !== null) {
        window.clearTimeout(deleteFlushTimer);
        deleteFlushTimer = null;
      }
      if (pendingDeletes.size === 0) return;
      const batch = new Map(pendingDeletes);
      pendingDeletes.clear();

      const completedIds: string[] = [];
      for (const evt of batch.values()) {
        if (evt.phase === "completed") {
          completedIds.push(evt.id);
        }
      }

      setDeletions((prev) => {
        const next = prev.map((d) => {
          const evt = batch.get(d.id);
          if (!evt) return d;
          batch.delete(d.id);
          return evt;
        });
        for (const evt of batch.values()) {
          next.push(evt);
        }
        return next;
      });

      for (const id of completedIds) {
        window.setTimeout(() => {
          setDeletions((prev) => prev.filter((d) => d.id !== id));
        }, 2500);
      }
    };

    const unlistenDeletePromise = onDeleteProgress((evt) => {
      pendingDeletes.set(evt.id, evt);
      if (evt.phase === "completed" || evt.phase === "failed") {
        flushDeletes();
      } else if (deleteFlushTimer === null) {
        deleteFlushTimer = window.setTimeout(flushDeletes, 60);
      }
    });

    return () => {
      active = false;
      if (transferFlushTimer !== null) {
        window.clearTimeout(transferFlushTimer);
      }
      if (deleteFlushTimer !== null) {
        window.clearTimeout(deleteFlushTimer);
      }
      unlistenProgressPromise.then((unlisten) => unlisten());
      unlistenEditPromise.then((unlisten) => unlisten());
      unlistenDeletePromise.then((unlisten) => unlisten());
    };
  }, [loadLocal]);

  const handleConnect = useCallback(
    async (config: ConnectionConfig) => {
      setConnecting(true);
      setConnError(null);
      try {
        const info = await connect(config);
        setSession(info);
        setActiveProfileId(null);
        await loadRemote(info.initialRemotePath);
      } catch (err) {
        setConnError(String(err));
      } finally {
        setConnecting(false);
      }
    },
    [loadRemote],
  );

  const handleDisconnect = useCallback(async () => {
    remoteLoadGenRef.current += 1;
    remotePollErrorsRef.current = 0;
    try {
      await disconnect();
    } finally {
      setSession(null);
      setActiveProfileId(null);
      setRemotePath("");
      setRemoteEntries([]);
      setRemoteSelected([]);
      setRemoteError(null);
      setRemoteEdits([]);
      setPendingEditPrompts([]);
    }
  }, []);

  // Adaptive background live view for the remote pane.
  useEffect(() => {
    if (!session || !remotePath || !remoteLiveSync) return;

    let cancelled = false;
    let timerId: number | null = null;

    const getDelayMs = () => {
      if (remotePollErrorsRef.current > 0) {
        return Math.min(15000, 2000 * Math.pow(2, remotePollErrorsRef.current));
      }
      return hasActiveRemoteMutationRef.current ? 750 : 2000;
    };

    const scheduleNext = () => {
      if (cancelled) return;
      timerId = window.setTimeout(async () => {
        timerId = null;
        await refreshRemoteSilent();
        scheduleNext();
      }, getDelayMs());
    };

    scheduleNext();

    const handleImmediateRefresh = () => {
      if (!document.hidden) {
        void refreshRemoteSilent();
      }
    };

    window.addEventListener("focus", handleImmediateRefresh);
    document.addEventListener("visibilitychange", handleImmediateRefresh);

    return () => {
      cancelled = true;
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
      window.removeEventListener("focus", handleImmediateRefresh);
      document.removeEventListener("visibilitychange", handleImmediateRefresh);
    };
  }, [session, remotePath, remoteLiveSync, refreshRemoteSilent]);

  async function handleSaveSettings(next: AppSettings): Promise<AppSettings> {
    const saved = await saveSettings(next);
    setSettings(saved);
    return saved;
  }

  async function handleSaveProfile(input: SaveProfileInput): Promise<ConnectionProfile> {
    const saved = await saveProfile(input);
    await refreshProfiles();
    return saved;
  }

  async function handleDeleteProfile(id: string): Promise<void> {
    await deleteProfile(id);
    if (activeProfileId === id) {
      setActiveProfileId(null);
    }
    await refreshProfiles();
  }

  async function handleConnectFromProfile(
    profile: ConnectionProfile,
    secretOverride: string | null,
  ): Promise<void> {
    setConnecting(true);
    setConnError(null);
    try {
      const info = await connectProfile(profile.id, secretOverride);
      setSession(info);
      setActiveProfileId(profile.id);
      setQuickConnectDraft({
        protocol: profile.protocol,
        host: profile.host,
        port: profile.port,
        username: profile.username,
        authType: profile.authType,
        keyPath: profile.keyPath ?? "",
        strictHostKeyChecking: profile.strictHostKeyChecking,
      });
      setManagerOpen(false);
      setManagerDraft(null);

      if (profile.defaultLocalPath) {
        await loadLocal(profile.defaultLocalPath);
      }
      await loadRemote(profile.defaultRemotePath || info.initialRemotePath);

      try {
        await refreshProfiles();
      } catch {
        // Non-fatal refresh failure
      }
    } finally {
      setConnecting(false);
    }
  }

  const handleOpenManager = useCallback(() => {
    setManagerDraft(null);
    setManagerOpen(true);
  }, []);

  const handleOpenSettings = useCallback(() => {
    setSettingsOpen(true);
  }, []);

  const handleDismissError = useCallback(() => {
    setConnError(null);
  }, []);

  const handleSaveCurrentAsProfile = useCallback((draft: QuickConnectDraft) => {
    setManagerDraft(draft);
    setManagerOpen(true);
  }, []);

  const handleUpload = useCallback(
    async (entries: FileEntry[], targetRemoteDir?: string) => {
      const currentSession = sessionRef.current;
      if (!currentSession || entries.length === 0) return;
      const baseRemote = targetRemoteDir || remotePathRef.current || "/";
      const jobs = entries.map((entry) => ({
        id: crypto.randomUUID(),
        entry,
        targetRemote: joinPath(baseRemote, entry.name, "remote"),
      }));

      // Immediately show "Preparing transfer…" placeholders before the IPC call returns.
      setTransfers((prev) => [
        ...jobs.map<TransferRecord>(({ id, entry, targetRemote }) => ({
          id,
          direction: "upload",
          protocol: currentSession.protocol,
          localPath: entry.path,
          remotePath: targetRemote,
          isDir: entry.isDir,
          totalBytes: entry.isDir ? 0 : entry.size,
          transferredBytes: 0,
          filesTotal: entry.isDir ? 0 : null,
          filesCompleted: entry.isDir ? 0 : null,
          currentFile: "Preparing transfer…",
          status: "preparing",
          error: null,
        })),
        ...prev,
      ]);

      const results = await Promise.allSettled(
        jobs.map(({ id, entry, targetRemote }) =>
          transferFile({
            id,
            direction: "upload",
            localPath: entry.path,
            remotePath: targetRemote,
            isDir: entry.isDir,
          }).finally(() => {
            if ((remotePathRef.current || "/") === baseRemote) {
              void refreshRemoteSilent();
            }
          }),
        ),
      );

      const firstFailure = results.find(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );
      if (firstFailure) {
        setConnError(String(firstFailure.reason));
      }

      if ((remotePathRef.current || "/") === baseRemote) {
        await loadRemote(baseRemote);
      }
      const updated = await listTransfers();
      setTransfers(updated);
    },
    [loadRemote, refreshRemoteSilent],
  );

  const handleDownload = useCallback(
    async (entries: FileEntry[], targetLocalDir?: string) => {
      const currentSession = sessionRef.current;
      if (!currentSession || entries.length === 0) return;
      const baseLocal = targetLocalDir || localPathRef.current || "/";
      const jobs = entries.map((entry) => ({
        id: crypto.randomUUID(),
        entry,
        targetLocal: joinPath(baseLocal, entry.name, "local"),
      }));

      // Immediately show "Preparing transfer…" placeholders before the IPC call returns.
      setTransfers((prev) => [
        ...jobs.map<TransferRecord>(({ id, entry, targetLocal }) => ({
          id,
          direction: "download",
          protocol: currentSession.protocol,
          localPath: targetLocal,
          remotePath: entry.path,
          isDir: entry.isDir,
          totalBytes: entry.isDir ? 0 : entry.size,
          transferredBytes: 0,
          filesTotal: entry.isDir ? 0 : null,
          filesCompleted: entry.isDir ? 0 : null,
          currentFile: "Preparing transfer…",
          status: "preparing",
          error: null,
        })),
        ...prev,
      ]);

      const results = await Promise.allSettled(
        jobs.map(({ id, entry, targetLocal }) =>
          transferFile({
            id,
            direction: "download",
            localPath: targetLocal,
            remotePath: entry.path,
            isDir: entry.isDir,
          }),
        ),
      );

      const firstFailure = results.find(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );
      if (firstFailure) {
        setConnError(String(firstFailure.reason));
      }

      if ((localPathRef.current || "/") === baseLocal) {
        await loadLocal(baseLocal);
      }
      const updated = await listTransfers();
      setTransfers(updated);
    },
    [loadLocal],
  );

  const handleMoveEntries = useCallback(
    async (
      side: "local" | "remote",
      entries: FileEntry[],
      targetFolderPath: string,
    ) => {
      const movable = entries.filter(
        (entry) =>
          entry.path !== targetFolderPath &&
          getParentPath(entry.path, side) !== targetFolderPath,
      );
      if (movable.length === 0) return;

      setConnError(null);
      const errors: string[] = [];
      for (const entry of movable) {
        const dest = joinPath(targetFolderPath, entry.name, side);
        try {
          if (side === "local") {
            await renameLocalEntry(entry.path, dest);
          } else {
            await renameRemoteEntry(entry.path, dest);
          }
        } catch (err) {
          errors.push(String(err));
        }
      }

      if (errors.length > 0) {
        setConnError(errors[0]);
      }

      if (side === "local") {
        await loadLocal(localPathRef.current || "/");
      } else {
        await loadRemote(remotePathRef.current || "/");
      }
    },
    [loadLocal, loadRemote],
  );

  const handleDropEntries = useCallback(
    (
      targetSide: "local" | "remote",
      payload: InternalDragPayload,
      targetFolderPath: string | null,
    ) => {
      setActiveDrag(null);
      if (payload.side === "local" && targetSide === "remote") {
        void handleUpload(payload.entries, targetFolderPath ?? undefined);
      } else if (payload.side === "remote" && targetSide === "local") {
        void handleDownload(payload.entries, targetFolderPath ?? undefined);
      } else if (payload.side === targetSide && targetFolderPath) {
        void handleMoveEntries(targetSide, payload.entries, targetFolderPath);
      }
    },
    [handleDownload, handleMoveEntries, handleUpload],
  );

  const handleClearActiveDrag = useCallback(() => {
    setActiveDrag(null);
  }, []);

  const handleLocalDrop = useCallback(
    (payload: InternalDragPayload, folder: string | null) => {
      handleDropEntries("local", payload, folder);
    },
    [handleDropEntries],
  );

  const handleRemoteDrop = useCallback(
    (payload: InternalDragPayload, folder: string | null) => {
      handleDropEntries("remote", payload, folder);
    },
    [handleDropEntries],
  );

  const handleLocalRefresh = useCallback(() => {
    const path = localPathRef.current;
    if (path) void loadLocal(path);
  }, [loadLocal]);

  const handleRemoteRefresh = useCallback(() => {
    const path = remotePathRef.current;
    if (path) void loadRemote(path);
  }, [loadRemote]);

  // Subscribe to OS-level file manager drag-and-drop events.
  useEffect(() => {
    const hitTest = (position: { x: number; y: number }) => {
      const dpr = window.devicePixelRatio || 1;
      const el = document.elementFromPoint(position.x / dpr, position.y / dpr);
      const paneEl = el?.closest<HTMLElement>("[data-pane]");
      const side = paneEl?.dataset.pane;
      if (side !== "local" && side !== "remote") return null;
      const folderEl = el?.closest<HTMLElement>("[data-drop-folder-path]");
      const folderPath = folderEl?.dataset.dropFolderPath ?? null;
      return { side: side as "local" | "remote", folderPath };
    };

    const unlistenPromise = onNativeDragDrop((payload) => {
      if (payload.type === "leave") {
        setExternalDropTarget((prev) => (prev === null ? prev : null));
        return;
      }

      const target = hitTest(payload.position);
      if (payload.type === "enter" || payload.type === "over") {
        if (!target || (target.side === "remote" && !sessionRef.current)) {
          setExternalDropTarget((prev) => (prev === null ? prev : null));
          return;
        }
        setExternalDropTarget((prev) =>
          prev?.side === target.side && prev?.folderPath === target.folderPath
            ? prev
            : target,
        );
        return;
      }

      if (payload.type === "drop") {
        setExternalDropTarget((prev) => (prev === null ? prev : null));
        if (!target || payload.paths.length === 0) return;

        void (async () => {
          try {
            const inspected = await inspectLocalPaths(payload.paths);
            if (inspected.length === 0) return;

            if (target.side === "remote") {
              if (!sessionRef.current) return;
              await handleUpload(inspected, target.folderPath ?? undefined);
            } else {
              const first = inspected[0];
              const destDir = first.isDir
                ? first.path
                : getParentPath(first.path, "local");
              await loadLocal(destDir);
            }
          } catch (err) {
            setConnError(String(err));
          }
        })();
      }
    });

    return () => {
      unlistenPromise.then((unlisten) => unlisten());
    };
  }, [handleUpload, loadLocal]);

  const handleEditRemoteFile = useCallback(async (entry: FileEntry) => {
    if (!sessionRef.current || entry.isDir) return;
    setConnError(null);
    try {
      const editSession = await openRemoteFileForEdit(entry.path);
      setRemoteEdits((prev) => [...prev, editSession]);
    } catch (err) {
      setConnError(String(err));
    }
  }, []);

  async function handleSaveRemoteEditById(editId: string, remoteFilePath: string) {
    setSavingEditId(editId);
    setConnError(null);
    try {
      await saveRemoteEdit(editId);
      setPendingEditPrompts((prev) => prev.filter((p) => p.editId !== editId));
      const parent = getParentPath(remoteFilePath, "remote");
      if (remotePath && (remotePath === parent || remotePath === parent + "/")) {
        await loadRemote(remotePath);
      }
    } catch (err) {
      setConnError(String(err));
    } finally {
      setSavingEditId(null);
    }
  }

  async function handleCloseRemoteEditById(editId: string) {
    try {
      await closeRemoteEdit(editId);
    } finally {
      setRemoteEdits((prev) => prev.filter((e) => e.editId !== editId));
      setPendingEditPrompts((prev) => prev.filter((p) => p.editId !== editId));
    }
  }

  function handleIgnoreEditPrompt(editId: string) {
    setPendingEditPrompts((prev) => prev.filter((p) => p.editId !== editId));
  }

  const requestNewFolder = useCallback(
    (side: "local" | "remote") => {
      const baseDir = side === "local" ? localPathRef.current : remotePathRef.current;
      setDialog({
        mode: "input",
        title: side === "local" ? "New Local Folder" : "New Remote Folder",
        label: "Folder name",
        initialValue: "",
        placeholder: "New Folder",
        confirmLabel: "Create",
        onConfirm: async (rawName) => {
          const name = validateEntryName(rawName);
          const target = joinPath(baseDir || "/", name, side);
          if (side === "local") {
            await createLocalDir(target);
            await loadLocal(baseDir || "/");
          } else {
            await createRemoteDir(target);
            await loadRemote(baseDir || "/");
          }
        },
      });
    },
    [loadLocal, loadRemote],
  );

  const requestRename = useCallback(
    (side: "local" | "remote", entry: FileEntry) => {
      setDialog({
        mode: "input",
        title: entry.isDir ? "Rename Folder" : "Rename File",
        label: "New name",
        initialValue: entry.name,
        confirmLabel: "Rename",
        onConfirm: async (rawName) => {
          const newName = validateEntryName(rawName);
          if (newName === entry.name) return;
          const parent = getParentPath(entry.path, side);
          const target = joinPath(parent, newName, side);
          if (side === "local") {
            await renameLocalEntry(entry.path, target);
            await loadLocal(localPathRef.current || parent);
          } else {
            await renameRemoteEntry(entry.path, target);
            await loadRemote(remotePathRef.current || parent);
          }
        },
      });
    },
    [loadLocal, loadRemote],
  );

  const requestDelete = useCallback(
    (side: "local" | "remote", entries: FileEntry[]) => {
      if (entries.length === 0) return;
      const isSingle = entries.length === 1;
      const hasDirs = entries.some((e) => e.isDir);
      const targets = entries.map((e) => ({ path: e.path, isDir: e.isDir }));

      let title: string;
      let message: string;
      let confirmLabel: string;

      if (isSingle) {
        const entry = entries[0];
        const kind = entry.isDir ? "folder" : "file";
        title = `Delete ${entry.isDir ? "Folder" : "File"}`;
        message = `Are you sure you want to delete the ${side} ${kind} "${entry.name}"?${
          entry.isDir ? " This will remove its contents if supported." : ""
        } This action cannot be undone.`;
        confirmLabel = "Delete";
      } else {
        const preview = entries
          .slice(0, 3)
          .map((e) => `"${e.name}"`)
          .join(", ");
        const extra =
          entries.length > 3 ? ` and ${entries.length - 3} more` : "";
        title = `Delete ${entries.length} Items`;
        message = `Are you sure you want to delete ${entries.length} ${side} items (${preview}${extra})?${
          hasDirs ? " Selected folders and their contents will be removed." : ""
        } This action cannot be undone.`;
        confirmLabel = `Delete ${entries.length} Items`;
      }

      setDialog({
        mode: "confirm",
        title,
        message,
        confirmLabel,
        danger: true,
        onConfirm: () => {
          const deletedSet = new Set(entries.map((e) => e.path));
          // Run asynchronously so the dialog closes immediately and the progress bar is visible.
          const runDelete = async () => {
            try {
              if (side === "local") {
                await deleteLocalEntries(targets);
                setLocalSelected((prev) => prev.filter((p) => !deletedSet.has(p)));
                await loadLocal(localPathRef.current || "/");
              } else {
                await deleteRemoteEntries(targets);
                setRemoteSelected((prev) => prev.filter((p) => !deletedSet.has(p)));
                await loadRemote(remotePathRef.current || "/");
              }
            } catch (err) {
              setConnError(String(err));
            }
          };
          void runDelete();
        },
      });
    },
    [loadLocal, loadRemote],
  );

  const handleRequestLocalNewFolder = useCallback(
    () => requestNewFolder("local"),
    [requestNewFolder],
  );
  const handleRequestRemoteNewFolder = useCallback(
    () => requestNewFolder("remote"),
    [requestNewFolder],
  );
  const handleRequestLocalRename = useCallback(
    (entry: FileEntry) => requestRename("local", entry),
    [requestRename],
  );
  const handleRequestRemoteRename = useCallback(
    (entry: FileEntry) => requestRename("remote", entry),
    [requestRename],
  );
  const handleRequestLocalDelete = useCallback(
    (entries: FileEntry[]) => requestDelete("local", entries),
    [requestDelete],
  );
  const handleRequestRemoteDelete = useCallback(
    (entries: FileEntry[]) => requestDelete("remote", entries),
    [requestDelete],
  );

  const handleClearCompletedTransfers = useCallback(async () => {
    try {
      const remaining = await clearCompletedTransfers();
      setTransfers(remaining);
    } catch (err) {
      setConnError(String(err));
    }
  }, []);

  const handleDismissDeletion = useCallback((id: string) => {
    setDeletions((prev) => prev.filter((d) => d.id !== id));
  }, []);

  const handleVerticalSplitMouseDown = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      const container = mainSplitRef.current;
      if (!container) return;
      e.preventDefault();

      if (splitCleanupRef.current) {
        splitCleanupRef.current();
      }

      const prevCursor = document.body.style.cursor;
      const prevUserSelect = document.body.style.userSelect;
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
      setDraggingSplit("vertical");

      let latestPct = leftPanePct;

      const handleMove = (ev: MouseEvent) => {
        const rect = container.getBoundingClientRect();
        if (rect.width <= 0) return;
        const pct = clampNumber(
          ((ev.clientX - rect.left) / rect.width) * 100,
          MIN_LEFT_PANE_PCT,
          MAX_LEFT_PANE_PCT,
        );
        latestPct = Math.round(pct * 10) / 10;
        container.style.gridTemplateColumns = `minmax(180px, ${latestPct}%) 5px minmax(180px, 1fr)`;
      };

      const cleanup = () => {
        window.removeEventListener("mousemove", handleMove);
        window.removeEventListener("mouseup", handleUp);
        document.body.style.cursor = prevCursor;
        document.body.style.userSelect = prevUserSelect;
        if (splitCleanupRef.current === cleanup) {
          splitCleanupRef.current = null;
        }
      };

      const handleUp = () => {
        cleanup();
        setDraggingSplit(null);
        setLeftPanePct(latestPct);
        saveNumberToStorage(LEFT_PANE_STORAGE_KEY, latestPct);
      };

      splitCleanupRef.current = cleanup;
      window.addEventListener("mousemove", handleMove);
      window.addEventListener("mouseup", handleUp);
    },
    [leftPanePct],
  );

  const handleResetVerticalSplit = useCallback(() => {
    setLeftPanePct(DEFAULT_LEFT_PANE_PCT);
    saveNumberToStorage(LEFT_PANE_STORAGE_KEY, DEFAULT_LEFT_PANE_PCT);
  }, []);

  const handleVerticalSplitKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      let next: number | null = null;
      if (e.key === "ArrowLeft") {
        next = clampNumber(leftPanePct - 2, MIN_LEFT_PANE_PCT, MAX_LEFT_PANE_PCT);
      } else if (e.key === "ArrowRight") {
        next = clampNumber(leftPanePct + 2, MIN_LEFT_PANE_PCT, MAX_LEFT_PANE_PCT);
      }
      if (next !== null) {
        e.preventDefault();
        setLeftPanePct(next);
        saveNumberToStorage(LEFT_PANE_STORAGE_KEY, next);
      }
    },
    [leftPanePct],
  );

  const handleHorizontalSplitMouseDown = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      const wrap = queueWrapRef.current;
      if (!wrap) return;
      e.preventDefault();

      if (splitCleanupRef.current) {
        splitCleanupRef.current();
      }

      const startY = e.clientY;
      const startHeight = wrap.getBoundingClientRect().height;
      const maxHeight = Math.min(
        MAX_QUEUE_HEIGHT_PX,
        Math.max(160, Math.floor(window.innerHeight * 0.65)),
      );
      const prevCursor = document.body.style.cursor;
      const prevUserSelect = document.body.style.userSelect;
      document.body.style.cursor = "row-resize";
      document.body.style.userSelect = "none";
      setDraggingSplit("horizontal");

      let latestHeight = Math.round(startHeight);

      const handleMove = (ev: MouseEvent) => {
        const nextHeight = Math.round(
          clampNumber(startHeight + (startY - ev.clientY), MIN_QUEUE_HEIGHT_PX, maxHeight),
        );
        latestHeight = nextHeight;
        wrap.style.height = `${nextHeight}px`;
      };

      const cleanup = () => {
        window.removeEventListener("mousemove", handleMove);
        window.removeEventListener("mouseup", handleUp);
        document.body.style.cursor = prevCursor;
        document.body.style.userSelect = prevUserSelect;
        if (splitCleanupRef.current === cleanup) {
          splitCleanupRef.current = null;
        }
      };

      const handleUp = () => {
        cleanup();
        setDraggingSplit(null);
        setQueueHeight(latestHeight);
        saveNumberToStorage(QUEUE_HEIGHT_STORAGE_KEY, latestHeight);
      };

      splitCleanupRef.current = cleanup;
      window.addEventListener("mousemove", handleMove);
      window.addEventListener("mouseup", handleUp);
    },
    [],
  );

  const handleResetHorizontalSplit = useCallback(() => {
    setQueueHeight(DEFAULT_QUEUE_HEIGHT_PX);
    saveNumberToStorage(QUEUE_HEIGHT_STORAGE_KEY, DEFAULT_QUEUE_HEIGHT_PX);
  }, []);

  const handleHorizontalSplitKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      const maxHeight = Math.min(
        MAX_QUEUE_HEIGHT_PX,
        Math.max(160, Math.floor(window.innerHeight * 0.65)),
      );
      let next: number | null = null;
      if (e.key === "ArrowUp") {
        next = clampNumber(queueHeight + 20, MIN_QUEUE_HEIGHT_PX, maxHeight);
      } else if (e.key === "ArrowDown") {
        next = clampNumber(queueHeight - 20, MIN_QUEUE_HEIGHT_PX, maxHeight);
      }
      if (next !== null) {
        e.preventDefault();
        setQueueHeight(next);
        saveNumberToStorage(QUEUE_HEIGHT_STORAGE_KEY, next);
      }
    },
    [queueHeight],
  );

  const activeProfileName =
    profiles.find((p) => p.id === activeProfileId)?.name ?? null;
  const activeEditPrompt = pendingEditPrompts[0] ?? null;

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-zinc-50 text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100">
      <ConnectionBar
        session={session}
        connecting={connecting}
        error={connError}
        theme={theme}
        profileCount={profiles.length}
        activeProfileName={activeProfileName}
        selectedDraft={quickConnectDraft}
        onThemeChange={setTheme}
        onOpenManager={handleOpenManager}
        onOpenSettings={handleOpenSettings}
        onSaveCurrentAsProfile={handleSaveCurrentAsProfile}
        onDismissError={handleDismissError}
        onConnect={handleConnect}
        onDisconnect={handleDisconnect}
      />

      <main
        ref={mainSplitRef}
        style={{
          gridTemplateColumns: `minmax(180px, ${leftPanePct}%) 5px minmax(180px, 1fr)`,
        }}
        className="grid min-h-0 flex-1 overflow-hidden"
      >
        <FilePane
          title="Local"
          side="local"
          currentPath={localPath}
          entries={localEntries}
          selectedPaths={localSelected}
          loading={localLoading}
          connected
          error={localError}
          transferDisabled={session === null}
          activeDrag={activeDrag}
          externalDropOver={externalDropTarget?.side === "local"}
          externalDropFolderPath={
            externalDropTarget?.side === "local" ? externalDropTarget.folderPath : null
          }
          onDragStartEntries={setActiveDrag}
          onDragEndEntries={handleClearActiveDrag}
          onDropEntries={handleLocalDrop}
          onNavigate={loadLocal}
          onRefresh={handleLocalRefresh}
          onSelectPaths={setLocalSelected}
          onTransfer={handleUpload}
          onOpenContextMenu={openContextMenu}
          onRequestNewFolder={handleRequestLocalNewFolder}
          onRequestRename={handleRequestLocalRename}
          onRequestDelete={handleRequestLocalDelete}
          onCopyText={copyText}
        />

        <div
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="Resize local and remote panes"
          title="Drag to resize panes (double-click to reset)"
          onMouseDown={handleVerticalSplitMouseDown}
          onDoubleClick={handleResetVerticalSplit}
          onKeyDown={handleVerticalSplitKeyDown}
          className={`group relative flex cursor-col-resize items-center justify-center bg-zinc-200 transition-colors focus:outline-none dark:bg-zinc-800 ${
            draggingSplit === "vertical"
              ? "bg-blue-500 dark:bg-blue-500"
              : "hover:bg-blue-500/70 focus-visible:bg-blue-500 dark:hover:bg-blue-500/70"
          }`}
        >
          <div className="h-8 w-[3px] rounded-full bg-zinc-400/70 transition-colors group-hover:bg-white/90 dark:bg-zinc-600 dark:group-hover:bg-white/90" />
        </div>

        <FilePane
          title="Remote"
          side="remote"
          currentPath={remotePath}
          entries={remoteEntries}
          selectedPaths={remoteSelected}
          loading={remoteLoading}
          connected={session !== null}
          error={remoteError}
          transferDisabled={session === null}
          activeDrag={activeDrag}
          externalDropOver={externalDropTarget?.side === "remote"}
          externalDropFolderPath={
            externalDropTarget?.side === "remote" ? externalDropTarget.folderPath : null
          }
          onDragStartEntries={setActiveDrag}
          onDragEndEntries={handleClearActiveDrag}
          onDropEntries={handleRemoteDrop}
          onNavigate={loadRemote}
          onRefresh={handleRemoteRefresh}
          onSelectPaths={setRemoteSelected}
          onTransfer={handleDownload}
          onEditRemoteFile={handleEditRemoteFile}
          onOpenContextMenu={openContextMenu}
          onRequestNewFolder={handleRequestRemoteNewFolder}
          onRequestRename={handleRequestRemoteRename}
          onRequestDelete={handleRequestRemoteDelete}
          onCopyText={copyText}
          liveSync={remoteLiveSync}
          onToggleLiveSync={handleToggleRemoteLiveSync}
        />
      </main>

      {remoteEdits.length > 0 && (
        <div className="flex items-center gap-2 overflow-x-auto border-t border-blue-200 bg-blue-50/80 px-3 py-1.5 text-xs select-none dark:border-blue-900/50 dark:bg-blue-950/30">
          <span className="flex shrink-0 items-center gap-1.5 text-[11px] font-semibold text-blue-700 dark:text-blue-300">
            <FilePenLine className="h-3.5 w-3.5" />
            Editing:
          </span>
          {remoteEdits.map((edit) => (
            <div
              key={edit.editId}
              className="flex shrink-0 items-center gap-1.5 rounded-md border border-blue-200 bg-white px-2 py-0.5 text-[11px] text-zinc-800 dark:border-blue-800/60 dark:bg-zinc-900 dark:text-zinc-200"
            >
              <span className="font-medium" title={edit.remotePath}>
                {edit.fileName}
              </span>
              <button
                type="button"
                disabled={savingEditId === edit.editId}
                onClick={() => handleSaveRemoteEditById(edit.editId, edit.remotePath)}
                title="Upload changes to server now"
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium text-blue-700 hover:bg-blue-100 disabled:opacity-50 dark:text-blue-300 dark:hover:bg-blue-900/50"
              >
                {savingEditId === edit.editId ? (
                  <Loader2 className="h-2.5 w-2.5 animate-spin" />
                ) : (
                  <Upload className="h-2.5 w-2.5" />
                )}
                Save
              </button>
              <button
                type="button"
                onClick={() => handleCloseRemoteEditById(edit.editId)}
                title="Stop watching and remove temp file"
                aria-label={`Stop editing ${edit.fileName}`}
                className="rounded p-0.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ))}
        </div>
      )}

      <DeleteProgressBar
        deletions={deletions}
        onDismiss={handleDismissDeletion}
      />

      <div
        role="separator"
        tabIndex={0}
        aria-orientation="horizontal"
        aria-label="Resize transfer queue pane"
        title="Drag to resize transfer queue (double-click to reset)"
        onMouseDown={handleHorizontalSplitMouseDown}
        onDoubleClick={handleResetHorizontalSplit}
        onKeyDown={handleHorizontalSplitKeyDown}
        className={`group relative flex h-[5px] shrink-0 cursor-row-resize items-center justify-center bg-zinc-200 transition-colors focus:outline-none dark:bg-zinc-800 ${
          draggingSplit === "horizontal"
            ? "bg-blue-500 dark:bg-blue-500"
            : "hover:bg-blue-500/70 focus-visible:bg-blue-500 dark:hover:bg-blue-500/70"
        }`}
      >
        <div className="h-[3px] w-10 rounded-full bg-zinc-400/70 transition-colors group-hover:bg-white/90 dark:bg-zinc-600 dark:group-hover:bg-white/90" />
      </div>

      <div
        ref={queueWrapRef}
        style={{ height: `${queueHeight}px`, maxHeight: "65vh" }}
        className="flex shrink-0 flex-col overflow-hidden"
      >
        <TransferQueue
          transfers={transfers}
          maxConcurrentTransfers={settings.maxConcurrentTransfers}
          onOpenSettings={handleOpenSettings}
          onOpenContextMenu={openContextMenu}
          onClearCompleted={handleClearCompletedTransfers}
          onCopyText={copyText}
        />
      </div>

      <ConnectionManager
        isOpen={managerOpen}
        profiles={profiles}
        activeProfileId={activeProfileId}
        initialDraft={managerDraft}
        connecting={connecting}
        onClose={() => {
          setManagerOpen(false);
          setManagerDraft(null);
        }}
        onSave={handleSaveProfile}
        onDelete={handleDeleteProfile}
        onConnectProfile={handleConnectFromProfile}
      />

      <SettingsModal
        isOpen={settingsOpen}
        settings={settings}
        onClose={() => setSettingsOpen(false)}
        onSave={handleSaveSettings}
      />

      {activeEditPrompt && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]">
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Save Remote File Changes"
            className="w-full max-w-md overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-zinc-900"
          >
            <div className="flex items-center gap-2 border-b border-zinc-200 px-4 py-3 select-none dark:border-zinc-800">
              <FilePenLine className="h-4 w-4 text-blue-600 dark:text-blue-400" />
              <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                File Changed Locally
              </h3>
            </div>
            <div className="space-y-2 p-4 text-xs text-zinc-700 dark:text-zinc-300">
              <p>
                <span className="font-semibold">{activeEditPrompt.fileName}</span> has been
                modified ({formatBytes(activeEditPrompt.size)}). Do you want to save these
                changes back to the server?
              </p>
              <div className="truncate rounded-md border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 font-mono text-[11px] text-zinc-600 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-400">
                {activeEditPrompt.remotePath}
              </div>
            </div>
            <div className="flex items-center justify-between border-t border-zinc-200 bg-zinc-50/70 px-4 py-2.5 select-none dark:border-zinc-800 dark:bg-zinc-950/60">
              <button
                type="button"
                disabled={savingEditId === activeEditPrompt.editId}
                onClick={() => handleCloseRemoteEditById(activeEditPrompt.editId)}
                className="h-8 rounded-md px-2.5 text-xs font-medium text-rose-600 hover:bg-rose-50 disabled:opacity-50 dark:text-rose-400 dark:hover:bg-rose-950/50"
              >
                Stop Editing
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={savingEditId === activeEditPrompt.editId}
                  onClick={() => handleIgnoreEditPrompt(activeEditPrompt.editId)}
                  className="h-8 rounded-md border border-zinc-300 bg-white px-3 text-xs font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
                >
                  Ignore
                </button>
                <button
                  type="button"
                  disabled={savingEditId === activeEditPrompt.editId}
                  onClick={() =>
                    handleSaveRemoteEditById(
                      activeEditPrompt.editId,
                      activeEditPrompt.remotePath,
                    )
                  }
                  className="flex h-8 items-center gap-1.5 rounded-md bg-blue-600 px-3.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-60"
                >
                  {savingEditId === activeEditPrompt.editId ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Upload className="h-3.5 w-3.5" />
                  )}
                  Save to Server
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <ContextMenu menu={contextMenu} onClose={closeContextMenu} />
      <PromptDialog dialog={dialog} onClose={() => setDialog(null)} />
    </div>
  );
}

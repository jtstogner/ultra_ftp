import {
  useCallback,
  useEffect,
  useMemo,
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
  cancelTransfer,
  chmodRemoteEntry,
  clearCompletedTransfers,
  closeRemoteEdit,
  closeTerminal,
  compressRemoteEntries,
  connect,
  connectProfile,
  createLocalDir,
  createRemoteDir,
  deleteLocalEntries,
  deleteProfile,
  deleteRemoteEntries,
  disconnect,
  extractRemoteArchive,
  getLocalHome,
  getSettings,
  getTerminalSnapshot,
  inspectLocalPaths,
  listLocalDir,
  listProfiles,
  listRemoteDir,
  listTransfers,
  onDeleteProgress,
  onLinuxOsFileDrop,
  onNativeDragDrop,
  onRemoteEditChanged,
  onTerminalClosed,
  onTerminalData,
  onTransferProgress,
  openRemoteFileForEdit,
  openTerminal,
  previewLocalFile,
  previewRemoteFile,
  readClipboardText,
  renameLocalEntry,
  renameRemoteEntry,
  resizeTerminal,
  retryTransfer,
  saveProfile,
  saveRemoteEdit,
  saveSettings,
  setActiveSession,
  statLocalEntry,
  statRemoteEntry,
  transferFile,
  trustHostKey,
  writeClipboardText,
  writeTerminal,
} from "./api/tauri";
import { checkForUpdate, type UpdateInfo } from "./api/updater";
import {
  ConflictDialog,
  type ConflictAction,
  type ConflictInfo,
} from "./components/ConflictDialog";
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
  type ArchiveFormat,
  type InternalDragPayload,
} from "./components/FilePane";
import { HostKeyDialog } from "./components/HostKeyDialog";
import { PermissionsDialog } from "./components/PermissionsDialog";
import { PromptDialog, type PromptDialogConfig } from "./components/PromptDialog";
import { QuickPreviewModal } from "./components/QuickPreviewModal";
import {
  SessionTabBar,
  type SessionTab,
  type SessionTabStatus,
} from "./components/SessionTabBar";
import { SettingsModal } from "./components/SettingsModal";
import { SyncModal, type SyncActionItem } from "./components/SyncModal";
import { TerminalDrawer } from "./components/TerminalDrawer";
import { TransferQueue } from "./components/TransferQueue";
import { UpdateBanner } from "./components/UpdateBanner";
import { useTheme } from "./hooks/useTheme";
import { compareDirectories } from "./utils/dirCompare";
import { pruneSelectedPaths, reconcileFileEntries } from "./utils/fileEntries";
import { getBaseName, getParentPath, isMacOS, isWindows, joinPath } from "./utils/paths";
import { playSound, setSoundsEnabled } from "./utils/sounds";
import type {
  AppSettings,
  ConflictPolicy,
  ConnectionConfig,
  ConnectionProfile,
  DeleteProgressEvent,
  FileEntry,
  FilePreview,
  HostKeyPromptInfo,
  Protocol,
  QuickConnectDraft,
  RemoteEditChangedEvent,
  RemoteEditSession,
  SaveProfileInput,
  SessionInfo,
  TransferDirection,
  TransferProgressEvent,
  TransferRecord,
} from "./types/transfer";

interface SessionTabEntry {
  id: string;
  session: SessionInfo | null;
  status: SessionTabStatus;
  protocol: Protocol;
  host: string;
  port: number;
  username: string;
  profileId: string | null;
  profileName: string | null;
  remotePath: string;
  remoteEntries: FileEntry[];
  remoteSelected: string[];
  remoteLoading: boolean;
  remoteError: string | null;
  terminalId: string | null;
  terminalOpen: boolean;
  terminalClosed: boolean;
  terminalMaximized: boolean;
}

interface PendingHostKeyPrompt {
  info: HostKeyPromptInfo;
  retry: () => Promise<void>;
}

interface PreviewState {
  fileName: string;
  filePath: string;
  side: "local" | "remote";
  entry: FileEntry;
  preview: FilePreview | null;
  loading: boolean;
  error: string | null;
}

function createEmptyTab(): SessionTabEntry {
  return {
    id: crypto.randomUUID(),
    session: null,
    status: "disconnected",
    protocol: "sftp",
    host: "",
    port: 22,
    username: "",
    profileId: null,
    profileName: null,
    remotePath: "",
    remoteEntries: [],
    remoteSelected: [],
    remoteLoading: false,
    remoteError: null,
    terminalId: null,
    terminalOpen: false,
    terminalClosed: false,
    terminalMaximized: false,
  };
}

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

function conflictActionToPolicy(action: ConflictAction): ConflictPolicy {
  if (action === "overwriteNewer") return "overwriteNewerOrDifferent";
  return action;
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

function shellQuotePosix(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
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

  // Multi-tab session state
  const [tabs, setTabs] = useState<SessionTabEntry[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [connError, setConnError] = useState<string | null>(null);

  const [settings, setSettings] = useState<AppSettings>({
    defaultEditor: null,
    maxConcurrentTransfers: 4,
    defaultConflictPolicy: "ask",
    soundEnabled: true,
  });
  const [settingsOpen, setSettingsOpen] = useState(false);

  useEffect(() => {
    setSoundsEnabled(settings.soundEnabled ?? true);
  }, [settings.soundEnabled]);

  useEffect(() => {
    if (connError) {
      playSound("error");
    }
  }, [connError]);

  const [profiles, setProfiles] = useState<ConnectionProfile[]>([]);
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

  // Wave 1 modal/feature states
  const [hostKeyPrompt, setHostKeyPrompt] = useState<PendingHostKeyPrompt | null>(null);
  const [hostKeySaving, setHostKeySaving] = useState(false);
  const [hostKeyError, setHostKeyError] = useState<string | null>(null);

  const [conflictInfo, setConflictInfo] = useState<ConflictInfo | null>(null);
  const conflictResolverRef = useRef<
    ((result: { action: ConflictAction; applyToAll: boolean } | null) => void) | null
  >(null);

  const [syncModalOpen, setSyncModalOpen] = useState(false);
  const [compareActive, setCompareActive] = useState(false);
  const [permissionsTarget, setPermissionsTarget] = useState<FileEntry | null>(null);
  const [previewState, setPreviewState] = useState<PreviewState | null>(null);
  const [availableUpdate, setAvailableUpdate] = useState<UpdateInfo | null>(null);
  const [autoInstallUpdate, setAutoInstallUpdate] = useState(false);

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? null,
    [tabs, activeTabId],
  );
  const session = activeTab?.session ?? null;
  const activeProfileId = activeTab?.profileId ?? null;
  const remotePath = activeTab?.remotePath ?? "";
  const remoteEntries = activeTab?.remoteEntries ?? [];
  const remoteSelected = activeTab?.remoteSelected ?? [];
  const remoteLoading = activeTab?.remoteLoading ?? false;
  const remoteError = activeTab?.remoteError ?? null;

  const tabsRef = useRef<SessionTabEntry[]>(tabs);
  const activeTabIdRef = useRef<string | null>(activeTabId);
  const sessionRef = useRef<SessionInfo | null>(session);
  const remotePathRef = useRef(remotePath);
  const localPathRef = useRef(localPath);
  const settingsRef = useRef(settings);
  const activeDragRef = useRef<InternalDragPayload | null>(null);
  const remoteLoadGenRef = useRef(new Map<string, number>());
  const remoteSyncInFlightRef = useRef(false);
  const remotePollErrorsRef = useRef(0);
  const hasActiveRemoteMutationRef = useRef(false);

  tabsRef.current = tabs;
  activeTabIdRef.current = activeTabId;
  sessionRef.current = session;
  remotePathRef.current = remotePath;
  localPathRef.current = localPath;
  settingsRef.current = settings;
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

  const updateTab = useCallback(
    (tabId: string, updater: (tab: SessionTabEntry) => SessionTabEntry) => {
      setTabs((prev) => prev.map((t) => (t.id === tabId ? updater(t) : t)));
    },
    [],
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

  const loadRemoteForTab = useCallback(
    async (tabId: string, sessionId: string, path: string) => {
      const gen = (remoteLoadGenRef.current.get(tabId) ?? 0) + 1;
      remoteLoadGenRef.current.set(tabId, gen);
      remotePollErrorsRef.current = 0;

      const existingTab = tabsRef.current.find((t) => t.id === tabId);
      const isSamePath = existingTab?.remotePath === path;

      updateTab(tabId, (t) => ({ ...t, remoteLoading: true, remoteError: null }));
      try {
        const entries = await listRemoteDir(path, sessionId);
        if (remoteLoadGenRef.current.get(tabId) !== gen) return;
        updateTab(tabId, (t) => {
          if (t.session?.sessionId !== sessionId) return t;
          if (isSamePath) {
            const reconciled = reconcileFileEntries(t.remoteEntries, entries);
            return {
              ...t,
              remotePath: path,
              remoteEntries: reconciled.changed ? reconciled.entries : t.remoteEntries,
              remoteSelected: pruneSelectedPaths(t.remoteSelected, entries),
              remoteLoading: false,
              remoteError: null,
            };
          }
          return {
            ...t,
            remotePath: path,
            remoteEntries: entries,
            remoteSelected: [],
            remoteLoading: false,
            remoteError: null,
          };
        });
      } catch (err) {
        if (remoteLoadGenRef.current.get(tabId) !== gen) return;
        updateTab(tabId, (t) => ({
          ...t,
          remoteLoading: false,
          remoteError: String(err),
        }));
      }
    },
    [updateTab],
  );

  const loadRemote = useCallback(
    async (path: string) => {
      const tabId = activeTabIdRef.current;
      const currentSession = sessionRef.current;
      if (!tabId || !currentSession) return;
      await loadRemoteForTab(tabId, currentSession.sessionId, path);
    },
    [loadRemoteForTab],
  );

  const setRemoteSelected = useCallback(
    (paths: string[]) => {
      const tabId = activeTabIdRef.current;
      if (!tabId) return;
      updateTab(tabId, (t) => ({ ...t, remoteSelected: paths }));
    },
    [updateTab],
  );

  const refreshRemoteSilent = useCallback(async () => {
    const tabId = activeTabIdRef.current;
    const currentSession = sessionRef.current;
    const targetPath = remotePathRef.current;
    if (
      !tabId ||
      !currentSession ||
      !targetPath ||
      remoteSyncInFlightRef.current ||
      activeDragRef.current !== null ||
      document.hidden
    ) {
      return;
    }

    const gen = remoteLoadGenRef.current.get(tabId) ?? 0;
    const sessionId = currentSession.sessionId;
    remoteSyncInFlightRef.current = true;
    try {
      const entries = await listRemoteDir(targetPath, sessionId);
      remotePollErrorsRef.current = 0;
      if (
        (remoteLoadGenRef.current.get(tabId) ?? 0) !== gen ||
        activeTabIdRef.current !== tabId ||
        remotePathRef.current !== targetPath ||
        sessionRef.current?.sessionId !== sessionId
      ) {
        return;
      }
      updateTab(tabId, (t) => {
        if (t.session?.sessionId !== sessionId || t.remotePath !== targetPath) return t;
        const reconciled = reconcileFileEntries(t.remoteEntries, entries);
        return {
          ...t,
          remoteEntries: reconciled.changed ? reconciled.entries : t.remoteEntries,
          remoteSelected: reconciled.changed
            ? pruneSelectedPaths(t.remoteSelected, entries)
            : t.remoteSelected,
          remoteError: null,
        };
      });
    } catch {
      remotePollErrorsRef.current += 1;
    } finally {
      remoteSyncInFlightRef.current = false;
    }
  }, [updateTab]);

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
        const start = wasFocused
          ? (el.selectionStart ?? el.value.length)
          : el.value.length;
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

      // Silent startup update check
      checkForUpdate()
        .then((update) => {
          if (active && update) {
            setAvailableUpdate(update);
          }
        })
        .catch(() => {});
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
            sessionId: evt.sessionId ?? item.sessionId,
            isDir: evt.isDir,
            transferredBytes: evt.transferredBytes,
            totalBytes: evt.totalBytes || item.totalBytes,
            speedBytesPerSec: evt.speedBytesPerSec,
            etaSecs: evt.etaSecs,
            canResume: evt.canResume,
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
      if (evt.status === "completed") {
        playSound("transferComplete");
      } else if (evt.status === "failed") {
        playSound("error");
      }
      if (
        evt.status === "completed" ||
        evt.status === "failed" ||
        evt.status === "cancelled" ||
        evt.status === "skipped"
      ) {
        flushTransfers();
      } else if (transferFlushTimer === null) {
        transferFlushTimer = window.setTimeout(flushTransfers, 60);
      }
    });

    const unlistenEditPromise = onRemoteEditChanged((evt) => {
      playSound("alert");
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
      if (evt.phase === "failed") {
        playSound("error");
      }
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

  const ensureTargetTab = useCallback(
    (initMeta: {
      protocol: Protocol;
      host: string;
      port: number;
      username: string;
      profileId: string | null;
      profileName: string | null;
    }): string => {
      const currentActive = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
      if (currentActive && !currentActive.session) {
        updateTab(currentActive.id, (t) => ({
          ...t,
          ...initMeta,
          status: "connecting",
          remoteError: null,
        }));
        return currentActive.id;
      }
      const newTab: SessionTabEntry = {
        ...createEmptyTab(),
        ...initMeta,
        status: "connecting",
      };
      setTabs((prev) => [...prev, newTab]);
      setActiveTabId(newTab.id);
      return newTab.id;
    },
    [updateTab],
  );

  const spawnTerminalForTab = useCallback(
    async (
      tabId: string,
      sessionId: string,
      initialDir: string | null,
      maximized?: boolean,
    ) => {
      const prevTab = tabsRef.current.find((t) => t.id === tabId);
      const oldTermId = prevTab?.terminalId ?? null;
      if (oldTermId) {
        closeTerminal(oldTermId).catch(() => {});
      }

      updateTab(tabId, (t) => ({
        ...t,
        terminalId: null,
        terminalOpen: true,
        terminalClosed: false,
        terminalMaximized: maximized ?? t.terminalMaximized,
      }));

      try {
        const termId = await openTerminal(80, 24, initialDir, sessionId);
        const stillSameSession = tabsRef.current.some(
          (t) => t.id === tabId && t.session?.sessionId === sessionId,
        );
        if (!stillSameSession) {
          closeTerminal(termId).catch(() => {});
          return;
        }
        updateTab(tabId, (t) => ({
          ...t,
          terminalId: termId,
          terminalClosed: false,
        }));
      } catch (err) {
        updateTab(tabId, (t) => ({ ...t, terminalClosed: true }));
        setConnError(String(err));
      }
    },
    [updateTab],
  );

  const handleConnect = useCallback(
    async (config: ConnectionConfig) => {
      const tabId = ensureTargetTab({
        protocol: config.protocol,
        host: config.host,
        port: config.port,
        username: config.username,
        profileId: null,
        profileName: null,
      });
      setConnecting(true);
      setConnError(null);
      try {
        const outcome = await connect(config);
        if (outcome.status === "hostKeyPrompt") {
          playSound("alert");
          updateTab(tabId, (t) => ({ ...t, status: "disconnected" }));
          setHostKeyError(null);
          setHostKeyPrompt({
            info: outcome.prompt,
            retry: () => handleConnect(config),
          });
          return;
        }
        const info = outcome.session;
        playSound("connect");
        updateTab(tabId, (t) => ({
          ...t,
          session: info,
          status: "connected",
          protocol: info.protocol,
          host: info.host,
          port: info.port,
          username: info.username,
          profileId: null,
          profileName: null,
          remoteError: null,
        }));
        await setActiveSession(info.sessionId).catch(() => {});
        if (info.protocol === "ssh") {
          void spawnTerminalForTab(tabId, info.sessionId, null, true);
          void loadRemoteForTab(tabId, info.sessionId, info.initialRemotePath);
        } else {
          await loadRemoteForTab(tabId, info.sessionId, info.initialRemotePath);
        }
      } catch (err) {
        const msg = String(err);
        updateTab(tabId, (t) => ({ ...t, status: "error", remoteError: msg }));
        setConnError(msg);
      } finally {
        setConnecting(false);
      }
    },
    [ensureTargetTab, loadRemoteForTab, spawnTerminalForTab, updateTab],
  );

  const handleConnectFromProfile = useCallback(
    async (profile: ConnectionProfile, secretOverride: string | null): Promise<void> => {
      const tabId = ensureTargetTab({
        protocol: profile.protocol,
        host: profile.host,
        port: profile.port,
        username: profile.username,
        profileId: profile.id,
        profileName: profile.name,
      });
      setConnecting(true);
      setConnError(null);
      try {
        const outcome = await connectProfile(profile.id, secretOverride);
        if (outcome.status === "hostKeyPrompt") {
          playSound("alert");
          updateTab(tabId, (t) => ({ ...t, status: "disconnected" }));
          setManagerOpen(false);
          setManagerDraft(null);
          setHostKeyError(null);
          setHostKeyPrompt({
            info: outcome.prompt,
            retry: () => handleConnectFromProfile(profile, secretOverride),
          });
          return;
        }

        const info = outcome.session;
        playSound("connect");
        updateTab(tabId, (t) => ({
          ...t,
          session: info,
          status: "connected",
          protocol: info.protocol,
          host: info.host,
          port: info.port,
          username: info.username,
          profileId: profile.id,
          profileName: profile.name,
          remoteError: null,
        }));
        await setActiveSession(info.sessionId).catch(() => {});

        setQuickConnectDraft({
          protocol: profile.protocol,
          host: profile.host,
          port: profile.port,
          username: profile.username,
          authType: profile.authType,
          keyPath: profile.keyPath ?? "",
          proxyJump: profile.proxyJump ?? "",
          strictHostKeyChecking: profile.strictHostKeyChecking,
        });
        setManagerOpen(false);
        setManagerDraft(null);

        if (profile.defaultLocalPath) {
          await loadLocal(profile.defaultLocalPath);
        }
        const targetRemotePath = profile.defaultRemotePath || info.initialRemotePath;
        if (info.protocol === "ssh") {
          void spawnTerminalForTab(tabId, info.sessionId, null, true);
          void loadRemoteForTab(tabId, info.sessionId, targetRemotePath);
        } else {
          await loadRemoteForTab(tabId, info.sessionId, targetRemotePath);
        }

        try {
          await refreshProfiles();
        } catch {
          // Non-fatal refresh failure
        }
      } catch (err) {
        const msg = String(err);
        playSound("error");
        updateTab(tabId, (t) => ({ ...t, status: "error", remoteError: msg }));
        throw err;
      } finally {
        setConnecting(false);
      }
    },
    [ensureTargetTab, loadLocal, loadRemoteForTab, refreshProfiles, spawnTerminalForTab, updateTab],
  );

  const handleTrustHostKey = useCallback(async (info: HostKeyPromptInfo) => {
    const retry = hostKeyPrompt?.retry;
    setHostKeySaving(true);
    setHostKeyError(null);
    try {
      await trustHostKey(info.host, info.port, info.keyBase64, info.algorithm);
      setHostKeyPrompt(null);
      if (retry) {
        await retry();
      }
    } catch (err) {
      playSound("error");
      setHostKeyError(String(err));
    } finally {
      setHostKeySaving(false);
    }
  }, [hostKeyPrompt]);

  const handleRejectHostKey = useCallback(() => {
    setHostKeyPrompt(null);
    setHostKeyError(null);
  }, []);

  const handleDisconnect = useCallback(async () => {
    const tabId = activeTabIdRef.current;
    const currentSession = sessionRef.current;
    if (!tabId) return;

    const gen = (remoteLoadGenRef.current.get(tabId) ?? 0) + 1;
    remoteLoadGenRef.current.set(tabId, gen);
    remotePollErrorsRef.current = 0;

    try {
      if (currentSession) {
        await disconnect(currentSession.sessionId);
      }
    } finally {
      if (currentSession) {
        const sid = currentSession.sessionId;
        playSound("disconnect");
        setRemoteEdits((prev) => prev.filter((e) => e.sessionId !== sid));
        setPendingEditPrompts((prev) => prev.filter((p) => p.sessionId !== sid));
      }
      updateTab(tabId, (t) => ({
        ...t,
        session: null,
        status: "disconnected",
        remotePath: "",
        remoteEntries: [],
        remoteSelected: [],
        remoteError: null,
        terminalId: null,
        terminalOpen: false,
        terminalClosed: false,
        terminalMaximized: false,
      }));
      setCompareActive(false);
    }
  }, [updateTab]);

  const handleSelectTab = useCallback((tabId: string) => {
    setActiveTabId(tabId);
    const target = tabsRef.current.find((t) => t.id === tabId);
    if (target?.session) {
      setActiveSession(target.session.sessionId).catch(() => {});
    }
  }, []);

  const handleCloseTab = useCallback((tabId: string) => {
    const target = tabsRef.current.find((t) => t.id === tabId);
    if (!target) return;

    if (target.session) {
      const sid = target.session.sessionId;
      playSound("disconnect");
      disconnect(sid).catch(() => {});
      setRemoteEdits((prev) => prev.filter((e) => e.sessionId !== sid));
      setPendingEditPrompts((prev) => prev.filter((p) => p.sessionId !== sid));
    }

    setTabs((prev) => {
      const idx = prev.findIndex((t) => t.id === tabId);
      const next = prev.filter((t) => t.id !== tabId);
      if (activeTabIdRef.current === tabId) {
        const replacement = next[Math.min(idx, next.length - 1)] ?? null;
        setActiveTabId(replacement?.id ?? null);
        if (replacement?.session) {
          setActiveSession(replacement.session.sessionId).catch(() => {});
        }
      }
      return next;
    });
  }, []);

  const handleNewTab = useCallback(() => {
    const tab = createEmptyTab();
    setTabs((prev) => [...prev, tab]);
    setActiveTabId(tab.id);
    setConnError(null);
  }, []);

  // Adaptive background live view for the active remote pane.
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
    setTabs((prev) =>
      prev.map((t) =>
        t.profileId === id ? { ...t, profileId: null, profileName: null } : t,
      ),
    );
    await refreshProfiles();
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

  const promptConflict = useCallback((info: ConflictInfo) => {
    playSound("alert");
    return new Promise<{ action: ConflictAction; applyToAll: boolean } | null>(
      (resolve) => {
        conflictResolverRef.current = resolve;
        setConflictInfo(info);
      },
    );
  }, []);

  const handleConflictResolve = useCallback(
    (action: ConflictAction, applyToAll: boolean) => {
      const resolver = conflictResolverRef.current;
      conflictResolverRef.current = null;
      setConflictInfo(null);
      resolver?.({ action, applyToAll });
    },
    [],
  );

  const handleConflictCancel = useCallback(() => {
    const resolver = conflictResolverRef.current;
    conflictResolverRef.current = null;
    setConflictInfo(null);
    resolver?.(null);
  }, []);

  const resolveBatchConflicts = useCallback(
    async (
      direction: TransferDirection,
      currentSession: SessionInfo,
      items: Array<{
        entry: FileEntry;
        localPath: string;
        remotePath: string;
      }>,
      overridePolicy?: ConflictPolicy,
    ): Promise<
      Array<{
        entry: FileEntry;
        localPath: string;
        remotePath: string;
        conflictPolicy: ConflictPolicy;
        offset: number | null;
      }>
    > => {
      const policy = overridePolicy ?? settingsRef.current.defaultConflictPolicy ?? "ask";
      if (policy !== "ask") {
        return items.map((item) => ({
          ...item,
          conflictPolicy: policy,
          offset: null,
        }));
      }

      const resolved: Array<{
        entry: FileEntry;
        localPath: string;
        remotePath: string;
        conflictPolicy: ConflictPolicy;
        offset: number | null;
      }> = [];
      let applyAllAction: ConflictAction | null = null;

      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item.entry.isDir) {
          resolved.push({
            ...item,
            conflictPolicy: "overwrite",
            offset: null,
          });
          continue;
        }

        let destEntry: FileEntry | null = null;
        try {
          destEntry =
            direction === "upload"
              ? await statRemoteEntry(item.remotePath, currentSession.sessionId)
              : await statLocalEntry(item.localPath);
        } catch {
          destEntry = null;
        }

        if (!destEntry || destEntry.isDir) {
          resolved.push({
            ...item,
            conflictPolicy: "overwrite",
            offset: null,
          });
          continue;
        }

        let chosen: ConflictAction;
        if (applyAllAction) {
          chosen = applyAllAction;
        } else {
          const supportsResume =
            (currentSession.protocol === "sftp" ||
              currentSession.protocol === "ftp" ||
              currentSession.protocol === "ftps") &&
            destEntry.size > 0 &&
            destEntry.size < item.entry.size;
          const answer = await promptConflict({
            fileName: item.entry.name,
            direction,
            localPath: item.localPath,
            remotePath: item.remotePath,
            localSize: direction === "upload" ? item.entry.size : destEntry.size,
            localModifiedMs:
              direction === "upload" ? item.entry.modifiedMs : destEntry.modifiedMs,
            remoteSize: direction === "upload" ? destEntry.size : item.entry.size,
            remoteModifiedMs:
              direction === "upload" ? destEntry.modifiedMs : item.entry.modifiedMs,
            supportsResume,
            remainingCount: items.length - i - 1,
          });
          if (!answer) {
            break;
          }
          chosen = answer.action;
          if (answer.applyToAll) {
            applyAllAction = answer.action;
          }
        }

        if (chosen === "skip") {
          continue;
        }
        const canResumeThis =
          chosen === "resume" &&
          (currentSession.protocol === "sftp" ||
            currentSession.protocol === "ftp" ||
            currentSession.protocol === "ftps") &&
          destEntry.size > 0 &&
          destEntry.size < item.entry.size;
        resolved.push({
          ...item,
          conflictPolicy: canResumeThis ? "resume" : conflictActionToPolicy(chosen),
          offset: canResumeThis ? destEntry.size : null,
        });
      }

      return resolved;
    },
    [promptConflict],
  );

  const handleUpload = useCallback(
    async (
      entries: FileEntry[],
      targetRemoteDir?: string,
      overridePolicy?: ConflictPolicy,
    ) => {
      const currentSession = sessionRef.current;
      const tabId = activeTabIdRef.current;
      if (!currentSession || !tabId || entries.length === 0) return;
      const baseRemote = targetRemoteDir || remotePathRef.current || "/";

      const planned = entries.map((entry) => ({
        entry,
        localPath: entry.path,
        remotePath: joinPath(baseRemote, entry.name, "remote"),
      }));

      const approved = await resolveBatchConflicts(
        "upload",
        currentSession,
        planned,
        overridePolicy,
      );
      if (approved.length === 0) return;

      const jobs = approved.map((item) => ({
        id: crypto.randomUUID(),
        ...item,
      }));

      // Immediately show "Preparing transfer…" placeholders before the IPC call returns.
      setTransfers((prev) => [
        ...jobs.map<TransferRecord>(({ id, entry, localPath: lp, remotePath: rp }) => ({
          id,
          direction: "upload",
          protocol: currentSession.protocol,
          localPath: lp,
          remotePath: rp,
          isDir: entry.isDir,
          sessionId: currentSession.sessionId,
          totalBytes: entry.isDir ? 0 : entry.size,
          transferredBytes: 0,
          speedBytesPerSec: 0,
          etaSecs: null,
          canResume:
            (currentSession.protocol === "sftp" ||
              currentSession.protocol === "ftp" ||
              currentSession.protocol === "ftps") &&
            !entry.isDir,
          filesTotal: entry.isDir ? 0 : null,
          filesCompleted: entry.isDir ? 0 : null,
          currentFile: "Preparing transfer…",
          status: "preparing",
          error: null,
        })),
        ...prev,
      ]);

      const results = await Promise.allSettled(
        jobs.map(({ id, entry, localPath: lp, remotePath: rp, conflictPolicy, offset }) =>
          transferFile({
            id,
            direction: "upload",
            localPath: lp,
            remotePath: rp,
            isDir: entry.isDir,
            sessionId: currentSession.sessionId,
            conflictPolicy,
            offset,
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

      if (activeTabIdRef.current === tabId && (remotePathRef.current || "/") === baseRemote) {
        await loadRemoteForTab(tabId, currentSession.sessionId, baseRemote);
      }
      const updated = await listTransfers();
      setTransfers(updated);
    },
    [loadRemoteForTab, refreshRemoteSilent, resolveBatchConflicts],
  );

  const handleDownload = useCallback(
    async (
      entries: FileEntry[],
      targetLocalDir?: string,
      overridePolicy?: ConflictPolicy,
    ) => {
      const currentSession = sessionRef.current;
      if (!currentSession || entries.length === 0) return;
      const baseLocal = targetLocalDir || localPathRef.current || "/";

      const planned = entries.map((entry) => ({
        entry,
        localPath: joinPath(baseLocal, entry.name, "local"),
        remotePath: entry.path,
      }));

      const approved = await resolveBatchConflicts(
        "download",
        currentSession,
        planned,
        overridePolicy,
      );
      if (approved.length === 0) return;

      const jobs = approved.map((item) => ({
        id: crypto.randomUUID(),
        ...item,
      }));

      // Immediately show "Preparing transfer…" placeholders before the IPC call returns.
      setTransfers((prev) => [
        ...jobs.map<TransferRecord>(({ id, entry, localPath: lp, remotePath: rp }) => ({
          id,
          direction: "download",
          protocol: currentSession.protocol,
          localPath: lp,
          remotePath: rp,
          isDir: entry.isDir,
          sessionId: currentSession.sessionId,
          totalBytes: entry.isDir ? 0 : entry.size,
          transferredBytes: 0,
          speedBytesPerSec: 0,
          etaSecs: null,
          canResume:
            (currentSession.protocol === "sftp" ||
              currentSession.protocol === "ftp" ||
              currentSession.protocol === "ftps") &&
            !entry.isDir,
          filesTotal: entry.isDir ? 0 : null,
          filesCompleted: entry.isDir ? 0 : null,
          currentFile: "Preparing transfer…",
          status: "preparing",
          error: null,
        })),
        ...prev,
      ]);

      const results = await Promise.allSettled(
        jobs.map(({ id, entry, localPath: lp, remotePath: rp, conflictPolicy, offset }) =>
          transferFile({
            id,
            direction: "download",
            localPath: lp,
            remotePath: rp,
            isDir: entry.isDir,
            sessionId: currentSession.sessionId,
            conflictPolicy,
            offset,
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
    [loadLocal, resolveBatchConflicts],
  );

  const handleCancelTransfer = useCallback(async (id: string) => {
    try {
      await cancelTransfer(id);
    } catch (err) {
      setConnError(String(err));
    }
  }, []);

  const handleRetryTransfer = useCallback(
    async (item: TransferRecord, resume: boolean) => {
      setConnError(null);
      setTransfers((prev) =>
        prev.map((t) =>
          t.id === item.id ? { ...t, status: "preparing", error: null } : t,
        ),
      );
      try {
        await retryTransfer(item.id, resume ? item.transferredBytes : 0);
      } catch (err) {
        setConnError(String(err));
      } finally {
        const updated = await listTransfers().catch(() => null);
        if (updated) setTransfers(updated);
        if (item.direction === "upload") {
          void refreshRemoteSilent();
        } else if (localPathRef.current) {
          void loadLocal(localPathRef.current);
        }
      }
    },
    [loadLocal, refreshRemoteSilent],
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

      const currentSession = sessionRef.current;
      setConnError(null);
      const errors: string[] = [];
      for (const entry of movable) {
        const dest = joinPath(targetFolderPath, entry.name, side);
        try {
          if (side === "local") {
            await renameLocalEntry(entry.path, dest);
          } else {
            await renameRemoteEntry(entry.path, dest, currentSession?.sessionId);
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

  // Subscribe to OS-level file manager drag-and-drop events (with Linux Wayland fallback).
  useEffect(() => {
    type DropTarget = { side: "local" | "remote"; folderPath: string | null };
    let lastHover: { target: DropTarget; time: number } | null = null;
    let lastDrop: { key: string; time: number } | null = null;

    const toCssCoords = (position: { x: number; y: number }) => {
      const dpr = window.devicePixelRatio || 1;
      if (isWindows()) {
        return { x: position.x / dpr, y: position.y / dpr };
      }
      if (
        dpr > 1 &&
        (position.x > window.innerWidth || position.y > window.innerHeight)
      ) {
        return { x: position.x / dpr, y: position.y / dpr };
      }
      return { x: position.x, y: position.y };
    };

    const hitTest = (position: { x: number; y: number }): DropTarget | null => {
      const { x, y } = toCssCoords(position);
      const el = document.elementFromPoint(x, y);
      const paneEl = el?.closest<HTMLElement>("[data-pane]");
      const side = paneEl?.dataset.pane;
      if (side === "local" || side === "remote") {
        const folderEl = el?.closest<HTMLElement>("[data-drop-folder-path]");
        const folderPath = folderEl?.dataset.dropFolderPath ?? null;
        return { side, folderPath };
      }

      // Fallback to pane bounding rects when elementFromPoint misses (borders/headers/overlays).
      for (const candidate of ["remote", "local"] as const) {
        const rect = document
          .querySelector<HTMLElement>(`[data-pane="${candidate}"]`)
          ?.getBoundingClientRect();
        if (
          rect &&
          x >= rect.left &&
          x <= rect.right &&
          y >= rect.top &&
          y <= rect.bottom
        ) {
          return { side: candidate, folderPath: null };
        }
      }
      return null;
    };

    const handleOsEvent = (payload: {
      type: string;
      position?: { x: number; y: number };
      paths?: string[];
    }) => {
      if (payload.type === "leave") {
        setExternalDropTarget((prev) => (prev === null ? prev : null));
        return;
      }

      const pos = payload.position ?? { x: 0, y: 0 };
      const rawTarget = hitTest(pos);

      if (payload.type === "enter" || payload.type === "over") {
        if (!rawTarget) {
          setExternalDropTarget((prev) => (prev === null ? prev : null));
          return;
        }
        lastHover = { target: rawTarget, time: Date.now() };
        setExternalDropTarget((prev) =>
          prev?.side === rawTarget.side && prev?.folderPath === rawTarget.folderPath
            ? prev
            : rawTarget,
        );
        return;
      }

      if (payload.type === "drop") {
        setExternalDropTarget((prev) => (prev === null ? prev : null));
        const paths = payload.paths ?? [];
        if (paths.length === 0) return;

        let target = rawTarget;
        if (
          (!target || (pos.x === 0 && pos.y === 0)) &&
          lastHover &&
          Date.now() - lastHover.time < 1500
        ) {
          target = lastHover.target;
        }
        if (!target) return;

        const dropKey = `${target.side}|${target.folderPath ?? ""}|${paths.join("\n")}`;
        const now = Date.now();
        if (lastDrop && lastDrop.key === dropKey && now - lastDrop.time < 500) {
          return;
        }
        lastDrop = { key: dropKey, time: now };

        void (async () => {
          try {
            const inspected = await inspectLocalPaths(paths);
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
    };

    const preventFileNav = (e: DragEvent) => {
      if (e.dataTransfer?.types?.includes("Files")) {
        e.preventDefault();
      }
    };

    window.addEventListener("dragover", preventFileNav);
    window.addEventListener("drop", preventFileNav);

    const unlistenNativePromise = onNativeDragDrop(handleOsEvent);
    const unlistenLinuxPromise = onLinuxOsFileDrop(handleOsEvent);

    return () => {
      window.removeEventListener("dragover", preventFileNav);
      window.removeEventListener("drop", preventFileNav);
      unlistenNativePromise.then((unlisten) => unlisten());
      unlistenLinuxPromise.then((unlisten) => unlisten());
    };
  }, [handleUpload, loadLocal]);

  const handleEditRemoteFile = useCallback(async (entry: FileEntry) => {
    const currentSession = sessionRef.current;
    if (!currentSession || entry.isDir) return;
    setConnError(null);
    try {
      const editSession = await openRemoteFileForEdit(
        entry.path,
        currentSession.sessionId,
      );
      setRemoteEdits((prev) => [...prev, editSession]);
    } catch (err) {
      setConnError(String(err));
    }
  }, []);

  async function handleSaveRemoteEditById(
    editId: string,
    remoteFilePath: string,
    sessionId: string,
  ) {
    setSavingEditId(editId);
    setConnError(null);
    try {
      await saveRemoteEdit(editId, sessionId);
      setPendingEditPrompts((prev) => prev.filter((p) => p.editId !== editId));
      const parent = getParentPath(remoteFilePath, "remote");
      if (
        sessionRef.current?.sessionId === sessionId &&
        remotePath &&
        (remotePath === parent || remotePath === parent + "/")
      ) {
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

  // Quick Preview (local & remote)
  const handleQuickPreview = useCallback(
    async (side: "local" | "remote", entry: FileEntry) => {
      if (entry.isDir) return;
      const currentSession = sessionRef.current;
      if (side === "remote" && !currentSession) return;

      setPreviewState({
        fileName: entry.name,
        filePath: entry.path,
        side,
        entry,
        preview: null,
        loading: true,
        error: null,
      });

      try {
        const preview =
          side === "local"
            ? await previewLocalFile(entry.path)
            : await previewRemoteFile(entry.path, currentSession?.sessionId);
        setPreviewState((prev) =>
          prev && prev.filePath === entry.path
            ? { ...prev, preview, loading: false }
            : prev,
        );
      } catch (err) {
        setPreviewState((prev) =>
          prev && prev.filePath === entry.path
            ? { ...prev, loading: false, error: String(err) }
            : prev,
        );
      }
    },
    [],
  );

  const handleLocalQuickPreview = useCallback(
    (entry: FileEntry) => void handleQuickPreview("local", entry),
    [handleQuickPreview],
  );
  const handleRemoteQuickPreview = useCallback(
    (entry: FileEntry) => void handleQuickPreview("remote", entry),
    [handleQuickPreview],
  );

  // Remote Permissions (chmod)
  const handleRequestPermissions = useCallback((entry: FileEntry) => {
    setPermissionsTarget(entry);
  }, []);

  const handleApplyPermissions = useCallback(
    async (modeOctal: string, recursive: boolean) => {
      const target = permissionsTarget;
      const currentSession = sessionRef.current;
      if (!target || !currentSession) return;
      await chmodRemoteEntry(
        target.path,
        modeOctal,
        recursive,
        currentSession.sessionId,
      );
      await loadRemote(remotePathRef.current || "/");
    },
    [loadRemote, permissionsTarget],
  );

  // Remote Compress & Extract
  const handleRequestCompress = useCallback(
    (entries: FileEntry[], format: ArchiveFormat) => {
      const currentSession = sessionRef.current;
      const baseDir = remotePathRef.current || "/";
      if (!currentSession || entries.length === 0) return;

      const defaultBase =
        entries.length === 1 ? entries[0].name : getBaseName(baseDir) || "archive";
      const defaultName = `${defaultBase}.${format}`;

      setDialog({
        mode: "input",
        title: `Compress to .${format}`,
        label: "Archive file name",
        initialValue: defaultName,
        placeholder: defaultName,
        confirmLabel: "Compress",
        onConfirm: async (rawName) => {
          const archiveName = validateEntryName(rawName);
          await compressRemoteEntries(
            baseDir,
            entries.map((e) => e.name),
            archiveName,
            format,
            currentSession.sessionId,
          );
          await loadRemote(baseDir);
        },
      });
    },
    [loadRemote],
  );

  const handleRequestExtract = useCallback(
    async (entry: FileEntry) => {
      const currentSession = sessionRef.current;
      const destDir = remotePathRef.current || "/";
      if (!currentSession || entry.isDir) return;
      setConnError(null);
      try {
        await extractRemoteArchive(entry.path, destDir, currentSession.sessionId);
        await loadRemote(destDir);
      } catch (err) {
        setConnError(String(err));
      }
    },
    [loadRemote],
  );

  // Compare & Sync
  const handleOpenSync = useCallback(() => {
    setCompareActive(true);
    setSyncModalOpen(true);
  }, []);

  const handleRunSync = useCallback(
    async (actions: SyncActionItem[]) => {
      const currentSession = sessionRef.current;
      if (!currentSession || actions.length === 0) return;

      const toUpload: FileEntry[] = [];
      const toDownload: FileEntry[] = [];

      for (const action of actions) {
        if (action.direction === "upload") {
          const existing = localEntries.find((e) => e.path === action.localPath);
          if (existing) toUpload.push(existing);
        } else {
          const existing = remoteEntries.find((e) => e.path === action.remotePath);
          if (existing) toDownload.push(existing);
        }
      }

      if (toUpload.length > 0) {
        await handleUpload(toUpload, remotePathRef.current || "/", "overwrite");
      }
      if (toDownload.length > 0) {
        await handleDownload(toDownload, localPathRef.current || "/", "overwrite");
      }
      setSyncModalOpen(false);
    },
    [handleDownload, handleUpload, localEntries, remoteEntries],
  );

  // Terminal drawer
  const handleToggleTerminal = useCallback(async () => {
    const tabId = activeTabIdRef.current;
    const currentTab = tabsRef.current.find((t) => t.id === tabId);
    if (!tabId || !currentTab || !currentTab.session) return;

    if (currentTab.terminalOpen) {
      updateTab(tabId, (t) => ({
        ...t,
        terminalOpen: false,
        terminalMaximized: false,
      }));
      return;
    }

    if (currentTab.terminalId && !currentTab.terminalClosed) {
      updateTab(tabId, (t) => ({ ...t, terminalOpen: true }));
      return;
    }

    const initialDir =
      currentTab.protocol === "ssh" ? null : currentTab.remotePath || null;
    await spawnTerminalForTab(tabId, currentTab.session.sessionId, initialDir);
  }, [spawnTerminalForTab, updateTab]);

  const handleOpenTerminalHere = useCallback(
    async (dirPath: string) => {
      const tabId = activeTabIdRef.current;
      const currentTab = tabsRef.current.find((t) => t.id === tabId);
      if (!tabId || !currentTab || !currentTab.session) return;

      const targetDir = dirPath || currentTab.remotePath || "/";
      if (currentTab.terminalId && !currentTab.terminalClosed) {
        updateTab(tabId, (t) => ({
          ...t,
          terminalOpen: true,
          terminalMaximized: false,
        }));
        void writeTerminal(
          currentTab.terminalId,
          `cd -- ${shellQuotePosix(targetDir)}\r`,
        ).catch(() => {});
        return;
      }

      await spawnTerminalForTab(
        tabId,
        currentTab.session.sessionId,
        targetDir,
        false,
      );
    },
    [spawnTerminalForTab, updateTab],
  );

  const handleReconnectTerminal = useCallback(async () => {
    const tabId = activeTabIdRef.current;
    const currentTab = tabsRef.current.find((t) => t.id === tabId);
    if (!tabId || !currentTab || !currentTab.session) return;
    const initialDir =
      currentTab.protocol === "ssh" ? null : currentTab.remotePath || null;
    await spawnTerminalForTab(tabId, currentTab.session.sessionId, initialDir);
  }, [spawnTerminalForTab]);

  const handleToggleTerminalMaximize = useCallback(() => {
    const tabId = activeTabIdRef.current;
    if (!tabId) return;
    updateTab(tabId, (t) => ({
      ...t,
      terminalMaximized: !t.terminalMaximized,
    }));
  }, [updateTab]);

  const handleCloseTerminalDrawer = useCallback(() => {
    const tabId = activeTabIdRef.current;
    if (!tabId) return;
    updateTab(tabId, (t) => ({
      ...t,
      terminalOpen: false,
      terminalMaximized: false,
    }));
  }, [updateTab]);

  const handleSendTerminalInput = useCallback((termId: string, data: string) => {
    void writeTerminal(termId, data);
  }, []);

  const handleResizeTerminal = useCallback(
    (termId: string, cols: number, rows: number) => {
      void resizeTerminal(termId, cols, rows);
    },
    [],
  );

  const handleSyncTerminalDir = useCallback((dir: string) => {
    const currentTab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
    if (!currentTab?.terminalId || currentTab.terminalClosed || !dir) return;
    void writeTerminal(currentTab.terminalId, `cd -- ${shellQuotePosix(dir)}\r`);
  }, []);

  const handleSubscribeTerminalClosed = useCallback(
    (handler: (payload: { terminalId: string }) => void) => {
      return onTerminalClosed((payload) => {
        setTabs((prev) =>
          prev.map((t) =>
            t.terminalId === payload.terminalId ? { ...t, terminalClosed: true } : t,
          ),
        );
        handler(payload);
      });
    },
    [],
  );

  // Global Ctrl+` / Cmd+` shortcut to toggle SSH terminal when connected.
  useEffect(() => {
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      if (e.key !== "`" && e.code !== "Backquote") return;

      if (
        managerOpen ||
        settingsOpen ||
        syncModalOpen ||
        dialog ||
        hostKeyPrompt ||
        conflictInfo ||
        permissionsTarget ||
        previewState
      ) {
        return;
      }

      const target = e.target as HTMLElement | null;
      const inXterm = Boolean(target?.classList?.contains("xterm-helper-textarea"));
      if (!inXterm && isEditableElement(target)) return;
      if (
        !sessionRef.current ||
        sessionRef.current.protocol === "ftp" ||
        sessionRef.current.protocol === "ftps"
      )
        return;

      e.preventDefault();
      void handleToggleTerminal();
    };

    window.addEventListener("keydown", onGlobalKeyDown);
    return () => window.removeEventListener("keydown", onGlobalKeyDown);
  }, [
    managerOpen,
    settingsOpen,
    syncModalOpen,
    dialog,
    hostKeyPrompt,
    conflictInfo,
    permissionsTarget,
    previewState,
    handleToggleTerminal,
  ]);

  const requestNewFolder = useCallback(
    (side: "local" | "remote") => {
      const baseDir = side === "local" ? localPathRef.current : remotePathRef.current;
      const currentSession = sessionRef.current;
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
            await createRemoteDir(target, currentSession?.sessionId);
            await loadRemote(baseDir || "/");
          }
        },
      });
    },
    [loadLocal, loadRemote],
  );

  const requestRename = useCallback(
    (side: "local" | "remote", entry: FileEntry) => {
      const currentSession = sessionRef.current;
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
            await renameRemoteEntry(entry.path, target, currentSession?.sessionId);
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
      const currentSession = sessionRef.current;
      const tabId = activeTabIdRef.current;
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
          const runDelete = async () => {
            try {
              if (side === "local") {
                await deleteLocalEntries(targets);
                setLocalSelected((prev) => prev.filter((p) => !deletedSet.has(p)));
                await loadLocal(localPathRef.current || "/");
              } else if (currentSession && tabId) {
                await deleteRemoteEntries(targets, currentSession.sessionId);
                updateTab(tabId, (t) => ({
                  ...t,
                  remoteSelected: t.remoteSelected.filter((p) => !deletedSet.has(p)),
                }));
                await loadRemoteForTab(
                  tabId,
                  currentSession.sessionId,
                  remotePathRef.current || "/",
                );
              }
            } catch (err) {
              setConnError(String(err));
            }
          };
          void runDelete();
        },
      });
    },
    [loadLocal, loadRemoteForTab, updateTab],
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

  const sessionTabs: SessionTab[] = useMemo(
    () =>
      tabs.map((t) => ({
        id: t.id,
        protocol: t.protocol,
        status: t.status,
        username: t.username,
        host: t.host,
        port: t.port,
        profileName: t.profileName,
        error: t.remoteError,
      })),
    [tabs],
  );

  const compareMap = useMemo(() => {
    if (!compareActive || !session) return undefined;
    return compareDirectories(localEntries, remoteEntries).byName;
  }, [compareActive, session, localEntries, remoteEntries]);

  const activeProfileName = activeTab?.profileName ?? null;
  const activeEditPrompt = pendingEditPrompts[0] ?? null;
  const isTerminalMaximized = Boolean(
    activeTab?.terminalOpen && activeTab?.terminalMaximized && session,
  );
  const terminalLabel = session
    ? activeProfileName || `${session.username}@${session.host}`
    : "Disconnected";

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
        terminalOpen={Boolean(activeTab?.terminalOpen)}
        compareActive={compareActive}
        onThemeChange={setTheme}
        onOpenManager={handleOpenManager}
        onOpenSettings={handleOpenSettings}
        onOpenSync={handleOpenSync}
        onToggleTerminal={handleToggleTerminal}
        onSaveCurrentAsProfile={handleSaveCurrentAsProfile}
        onDismissError={handleDismissError}
        onConnect={handleConnect}
        onDisconnect={handleDisconnect}
      />

      {availableUpdate && (
        <UpdateBanner
          update={availableUpdate}
          autoStartInstall={autoInstallUpdate}
          onDismiss={() => {
            setAutoInstallUpdate(false);
            setAvailableUpdate(null);
          }}
        />
      )}

      <SessionTabBar
        tabs={sessionTabs}
        activeTabId={activeTabId}
        onSelectTab={handleSelectTab}
        onCloseTab={handleCloseTab}
        onNewTab={handleNewTab}
      />

      <main
        ref={mainSplitRef}
        style={{
          gridTemplateColumns: `minmax(180px, ${leftPanePct}%) 5px minmax(180px, 1fr)`,
        }}
        className={`grid min-h-0 flex-1 overflow-hidden ${isTerminalMaximized ? "hidden" : ""}`}
      >
        <FilePane
          title="Local"
          side="local"
          currentPath={localPath}
          sessionKey="local"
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
          compareMap={compareMap}
          onDragStartEntries={setActiveDrag}
          onDragEndEntries={handleClearActiveDrag}
          onDropEntries={handleLocalDrop}
          onNavigate={loadLocal}
          onRefresh={handleLocalRefresh}
          onSelectPaths={setLocalSelected}
          onTransfer={handleUpload}
          onQuickPreview={handleLocalQuickPreview}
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
          sessionKey={activeTabId ?? "none"}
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
          compareMap={compareMap}
          onDragStartEntries={setActiveDrag}
          onDragEndEntries={handleClearActiveDrag}
          onDropEntries={handleRemoteDrop}
          onNavigate={loadRemote}
          onRefresh={handleRemoteRefresh}
          onSelectPaths={setRemoteSelected}
          onTransfer={handleDownload}
          onEditRemoteFile={handleEditRemoteFile}
          onQuickPreview={handleRemoteQuickPreview}
          onRequestPermissions={handleRequestPermissions}
          onRequestCompress={
            session?.protocol === "ftp" || session?.protocol === "ftps"
              ? undefined
              : handleRequestCompress
          }
          onRequestExtract={
            session?.protocol === "ftp" || session?.protocol === "ftps"
              ? undefined
              : handleRequestExtract
          }
          onOpenTerminalHere={
            session?.protocol === "ftp" || session?.protocol === "ftps"
              ? undefined
              : handleOpenTerminalHere
          }
          terminalOpen={Boolean(activeTab?.terminalOpen)}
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
                onClick={() =>
                  handleSaveRemoteEditById(
                    edit.editId,
                    edit.remotePath,
                    edit.sessionId,
                  )
                }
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

      <TerminalDrawer
        isOpen={Boolean(activeTab?.terminalOpen && session)}
        terminalId={activeTab?.terminalId ?? null}
        protocol={session?.protocol}
        sessionLabel={terminalLabel}
        remotePath={remotePath}
        connected={session !== null}
        maximized={isTerminalMaximized}
        onToggleMaximize={handleToggleTerminalMaximize}
        onReconnect={handleReconnectTerminal}
        onGetSnapshot={getTerminalSnapshot}
        onSendInput={handleSendTerminalInput}
        onResize={handleResizeTerminal}
        onClose={handleCloseTerminalDrawer}
        onSyncDir={handleSyncTerminalDir}
        onOpenContextMenu={openContextMenu}
        onSubscribeData={onTerminalData}
        onSubscribeClosed={handleSubscribeTerminalClosed}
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
          isTerminalMaximized ? "hidden " : ""
        }${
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
        className={`flex shrink-0 flex-col overflow-hidden ${isTerminalMaximized ? "hidden" : ""}`}
      >
        <TransferQueue
          transfers={transfers}
          maxConcurrentTransfers={settings.maxConcurrentTransfers}
          onOpenSettings={handleOpenSettings}
          onOpenContextMenu={openContextMenu}
          onClearCompleted={handleClearCompletedTransfers}
          onCancelTransfer={handleCancelTransfer}
          onRetryTransfer={handleRetryTransfer}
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
        onUpdateFound={(update) => {
          setAutoInstallUpdate(false);
          setAvailableUpdate(update);
        }}
        onInstallUpdate={(update) => {
          setAvailableUpdate(update);
          setAutoInstallUpdate(true);
          setSettingsOpen(false);
        }}
      />

      <HostKeyDialog
        info={hostKeyPrompt?.info ?? null}
        saving={hostKeySaving}
        error={hostKeyError}
        onTrust={handleTrustHostKey}
        onReject={handleRejectHostKey}
      />

      <ConflictDialog
        conflict={conflictInfo}
        onResolve={handleConflictResolve}
        onCancel={handleConflictCancel}
      />

      <SyncModal
        isOpen={syncModalOpen}
        localPath={localPath}
        remotePath={remotePath}
        localEntries={localEntries}
        remoteEntries={remoteEntries}
        onClose={() => setSyncModalOpen(false)}
        onSync={handleRunSync}
      />

      <PermissionsDialog
        isOpen={permissionsTarget !== null}
        targetName={permissionsTarget?.name ?? ""}
        targetPath={permissionsTarget?.path ?? ""}
        isDir={Boolean(permissionsTarget?.isDir)}
        initialMode={permissionsTarget?.permissions}
        onApply={handleApplyPermissions}
        onClose={() => setPermissionsTarget(null)}
      />

      <QuickPreviewModal
        isOpen={previewState !== null}
        fileName={previewState?.fileName ?? ""}
        filePath={previewState?.filePath ?? ""}
        side={previewState?.side ?? "local"}
        preview={previewState?.preview ?? null}
        loading={Boolean(previewState?.loading)}
        error={previewState?.error ?? null}
        onClose={() => setPreviewState(null)}
        onEditInEditor={
          previewState?.side === "remote"
            ? () => {
                const entry = previewState.entry;
                setPreviewState(null);
                void handleEditRemoteFile(entry);
              }
            : undefined
        }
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
                      activeEditPrompt.sessionId,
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

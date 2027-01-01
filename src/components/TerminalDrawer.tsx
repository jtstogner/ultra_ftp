import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import {
  Clipboard,
  Copy,
  Eraser,
  FolderSync,
  Maximize2,
  Minimize2,
  RotateCw,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import { readClipboardText, writeClipboardText } from "../api/tauri";
import type { Protocol, TerminalSnapshot } from "../types/transfer";
import { isMacOS } from "../utils/paths";
import type { ContextMenuItem } from "./ContextMenu";

export interface TerminalDataPayload {
  terminalId: string;
  seq: number;
  data: string;
}

export interface TerminalClosedPayload {
  terminalId: string;
}

export interface TerminalDrawerProps {
  isOpen: boolean;
  terminalId: string | null;
  protocol?: Protocol;
  sessionLabel: string;
  remotePath: string;
  connected: boolean;
  maximized?: boolean;
  onToggleMaximize?: () => void;
  onReconnect: () => void | Promise<void>;
  onGetSnapshot: (terminalId: string) => Promise<TerminalSnapshot>;
  onSendInput: (terminalId: string, data: string) => void | Promise<void>;
  onResize: (terminalId: string, cols: number, rows: number) => void | Promise<void>;
  onClose: () => void;
  onSyncDir: (remotePath: string) => void | Promise<void>;
  onOpenContextMenu?: (x: number, y: number, items: ContextMenuItem[]) => void;
  onSubscribeData: (
    handler: (payload: TerminalDataPayload) => void,
  ) => Promise<() => void> | (() => void);
  onSubscribeClosed: (
    handler: (payload: TerminalClosedPayload) => void,
  ) => Promise<() => void> | (() => void);
}

const DARK_THEME: ITheme = {
  background: "#09090b",
  foreground: "#e4e4e7",
  cursor: "#60a5fa",
  cursorAccent: "#09090b",
  selectionBackground: "rgba(59, 130, 246, 0.35)",
  black: "#18181b",
  red: "#f87171",
  green: "#4ade80",
  yellow: "#facc15",
  blue: "#60a5fa",
  magenta: "#c084fc",
  cyan: "#22d3ee",
  white: "#e4e4e7",
  brightBlack: "#52525b",
  brightRed: "#fca5a5",
  brightGreen: "#86efac",
  brightYellow: "#fde047",
  brightBlue: "#93c5fd",
  brightMagenta: "#d8b4fe",
  brightCyan: "#67e8f9",
  brightWhite: "#fafafa",
};

const LIGHT_THEME: ITheme = {
  background: "#ffffff",
  foreground: "#18181b",
  cursor: "#2563eb",
  cursorAccent: "#ffffff",
  selectionBackground: "rgba(37, 99, 235, 0.22)",
  black: "#18181b",
  red: "#dc2626",
  green: "#16a34a",
  yellow: "#ca8a04",
  blue: "#2563eb",
  magenta: "#9333ea",
  cyan: "#0891b2",
  white: "#e4e4e7",
  brightBlack: "#71717a",
  brightRed: "#ef4444",
  brightGreen: "#22c55e",
  brightYellow: "#eab308",
  brightBlue: "#3b82f6",
  brightMagenta: "#a855f7",
  brightCyan: "#06b6d4",
  brightWhite: "#fafafa",
};

const PROTOCOL_BADGE_CLASSES: Record<Protocol, string> = {
  sftp: "border-blue-500/25 bg-blue-500/10 text-blue-700 dark:border-blue-400/25 dark:bg-blue-500/15 dark:text-blue-300",
  scp: "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:border-amber-400/25 dark:bg-amber-500/15 dark:text-amber-300",
  ssh: "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/25 dark:bg-emerald-500/15 dark:text-emerald-300",
  ftp: "border-violet-500/25 bg-violet-500/10 text-violet-700 dark:border-violet-400/25 dark:bg-violet-500/15 dark:text-violet-300",
  ftps: "border-teal-500/25 bg-teal-500/10 text-teal-700 dark:border-teal-400/25 dark:bg-teal-500/15 dark:text-teal-300",
};

function isDocumentDark(): boolean {
  if (typeof document === "undefined") return true;
  return document.documentElement.classList.contains("dark");
}

const MIN_DRAWER_HEIGHT = 140;
const DEFAULT_DRAWER_HEIGHT = 260;

export function TerminalDrawer({
  isOpen,
  terminalId,
  protocol,
  sessionLabel,
  remotePath,
  connected,
  maximized = false,
  onToggleMaximize,
  onReconnect,
  onGetSnapshot,
  onSendInput,
  onResize,
  onClose,
  onSyncDir,
  onOpenContextMenu,
  onSubscribeData,
  onSubscribeClosed,
}: TerminalDrawerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);

  const terminalIdRef = useRef(terminalId);
  const shellClosedRef = useRef(false);
  const closedNoticeWrittenRef = useRef<string | null>(null);
  const lastSeqRef = useRef<number>(0);
  const syncReadyRef = useRef<boolean>(false);
  const bufferedEventsRef = useRef<TerminalDataPayload[]>([]);

  const onGetSnapshotRef = useRef(onGetSnapshot);
  const onSendInputRef = useRef(onSendInput);
  const onResizeRef = useRef(onResize);
  const onSubscribeDataRef = useRef(onSubscribeData);
  const onSubscribeClosedRef = useRef(onSubscribeClosed);

  terminalIdRef.current = terminalId;
  onGetSnapshotRef.current = onGetSnapshot;
  onSendInputRef.current = onSendInput;
  onResizeRef.current = onResize;
  onSubscribeDataRef.current = onSubscribeData;
  onSubscribeClosedRef.current = onSubscribeClosed;

  const [height, setHeight] = useState<number>(DEFAULT_DRAWER_HEIGHT);
  const [dark, setDark] = useState<boolean>(isDocumentDark);
  const [shellClosed, setShellClosed] = useState(false);

  shellClosedRef.current = shellClosed;

  // Sync xterm theme with the document's .dark class.
  useEffect(() => {
    const update = () => setDark(isDocumentDark());
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = dark ? DARK_THEME : LIGHT_THEME;
    }
  }, [dark]);

  // Mount xterm instance while drawer is open.
  useEffect(() => {
    if (!isOpen) return;
    const container = containerRef.current;
    if (!container) return;

    const term = new Terminal({
      cursorBlink: true,
      fontFamily:
        'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
      fontSize: 12.5,
      lineHeight: 1.25,
      scrollback: 5000,
      theme: isDocumentDark() ? DARK_THEME : LIGHT_THEME,
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(container);

    // Custom clipboard shortcuts (leave plain Ctrl+C for remote SIGINT).
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown") return true;
      const lower = ev.key.toLowerCase();
      const mac = isMacOS();

      // Let global terminal toggle shortcut bubble without typing backtick.
      if ((ev.ctrlKey || ev.metaKey) && (ev.key === "`" || ev.code === "Backquote")) {
        return false;
      }

      const isCopy =
        (ev.ctrlKey && ev.shiftKey && !ev.altKey && lower === "c") ||
        (mac && ev.metaKey && !ev.ctrlKey && !ev.altKey && lower === "c" && term.hasSelection());
      if (isCopy) {
        if (term.hasSelection()) {
          void writeClipboardText(term.getSelection()).catch(() => {});
        }
        return false;
      }

      const isPaste =
        (ev.ctrlKey && ev.shiftKey && !ev.altKey && lower === "v") ||
        (mac && ev.metaKey && !ev.ctrlKey && !ev.altKey && lower === "v");
      if (isPaste) {
        const tid = terminalIdRef.current;
        if (tid && !shellClosedRef.current) {
          readClipboardText()
            .then((text) => {
              if (text.length > 0 && terminalIdRef.current === tid && !shellClosedRef.current) {
                void onSendInputRef.current(tid, text);
              }
            })
            .catch(() => {});
        }
        return false;
      }

      return true;
    });

    termRef.current = term;
    fitRef.current = fitAddon;

    const fitAndNotify = () => {
      if (!container.clientWidth || !container.clientHeight) return;
      try {
        fitAddon.fit();
        const tid = terminalIdRef.current;
        if (tid && !shellClosedRef.current && term.cols > 0 && term.rows > 0) {
          void onResizeRef.current(tid, term.cols, term.rows);
        }
      } catch {
        // Ignore transient layout errors while hidden/animating
      }
    };

    const rafId = requestAnimationFrame(() => {
      fitAndNotify();
      term.focus();
    });

    const dataDisposable = term.onData((data) => {
      const tid = terminalIdRef.current;
      if (tid && !shellClosedRef.current) {
        void onSendInputRef.current(tid, data);
      }
    });

    let fitRaf: number | null = null;
    const resizeObserver = new ResizeObserver(() => {
      if (fitRaf !== null) cancelAnimationFrame(fitRaf);
      fitRaf = requestAnimationFrame(() => {
        fitRaf = null;
        fitAndNotify();
      });
    });
    resizeObserver.observe(container);

    let disposed = false;
    let unlistenData: (() => void) | null = null;
    let unlistenClosed: (() => void) | null = null;

    const writeClosedNoticeOnce = (tid: string) => {
      if (closedNoticeWrittenRef.current === tid) return;
      closedNoticeWrittenRef.current = tid;
      term.writeln("\r\n\x1b[90m[Terminal session closed]\x1b[0m");
    };

    const subData = onSubscribeDataRef.current((payload) => {
      if (payload.terminalId !== terminalIdRef.current) return;
      if (!syncReadyRef.current) {
        bufferedEventsRef.current.push(payload);
        return;
      }
      if (payload.seq > lastSeqRef.current) {
        lastSeqRef.current = payload.seq;
        term.write(payload.data);
      }
    });
    Promise.resolve(subData)
      .then((fn) => {
        if (disposed) fn();
        else unlistenData = fn;
      })
      .catch(() => {});

    const subClosed = onSubscribeClosedRef.current((payload) => {
      if (payload.terminalId === terminalIdRef.current) {
        setShellClosed(true);
        writeClosedNoticeOnce(payload.terminalId);
      }
    });
    Promise.resolve(subClosed)
      .then((fn) => {
        if (disposed) fn();
        else unlistenClosed = fn;
      })
      .catch(() => {});

    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
      if (fitRaf !== null) cancelAnimationFrame(fitRaf);
      resizeObserver.disconnect();
      dataDisposable.dispose();
      unlistenData?.();
      unlistenClosed?.();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      syncReadyRef.current = false;
      bufferedEventsRef.current = [];
    };
  }, [isOpen]);

  // Zero-gap snapshot replay when opening or switching between session tabs.
  useEffect(() => {
    if (!isOpen) return;
    const term = termRef.current;
    const fitAddon = fitRef.current;
    if (!term || !fitAddon) return;

    syncReadyRef.current = false;
    bufferedEventsRef.current = [];
    lastSeqRef.current = 0;
    closedNoticeWrittenRef.current = null;
    setShellClosed(false);
    term.reset();

    if (!terminalId) {
      return;
    }

    let cancelled = false;

    const flushBuffered = () => {
      const buffered = bufferedEventsRef.current;
      bufferedEventsRef.current = [];
      buffered.sort((a, b) => a.seq - b.seq);
      for (const ev of buffered) {
        if (ev.terminalId === terminalId && ev.seq > lastSeqRef.current) {
          lastSeqRef.current = ev.seq;
          term.write(ev.data);
        }
      }
    };

    const refit = (notifyResize: boolean) => {
      requestAnimationFrame(() => {
        if (cancelled) return;
        try {
          fitAddon.fit();
          if (notifyResize && term.cols > 0 && term.rows > 0) {
            void onResizeRef.current(terminalId, term.cols, term.rows);
          }
          term.focus();
        } catch {
          // Ignore transient fit error during teardown
        }
      });
    };

    onGetSnapshotRef
      .current(terminalId)
      .then((snapshot) => {
        if (cancelled || terminalIdRef.current !== terminalId) return;
        if (snapshot.data.length > 0) {
          term.write(snapshot.data);
        }
        lastSeqRef.current = snapshot.lastSeq;
        flushBuffered();
        syncReadyRef.current = true;
        if (snapshot.closed) {
          setShellClosed(true);
          if (closedNoticeWrittenRef.current !== terminalId) {
            closedNoticeWrittenRef.current = terminalId;
            term.writeln("\r\n\x1b[90m[Terminal session closed]\x1b[0m");
          }
          refit(false);
        } else {
          refit(true);
        }
      })
      .catch(() => {
        if (cancelled || terminalIdRef.current !== terminalId) return;
        flushBuffered();
        syncReadyRef.current = true;
        refit(true);
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen, terminalId]);

  // Refit immediately when toggling between docked drawer and full-height SSH view.
  useEffect(() => {
    if (!isOpen) return;
    const term = termRef.current;
    const fitAddon = fitRef.current;
    if (!term || !fitAddon) return;
    const rafId = requestAnimationFrame(() => {
      try {
        fitAddon.fit();
        const tid = terminalIdRef.current;
        if (tid && !shellClosedRef.current && term.cols > 0 && term.rows > 0) {
          void onResizeRef.current(tid, term.cols, term.rows);
        }
        term.focus();
      } catch {
        // Ignore fit error
      }
    });
    return () => cancelAnimationFrame(rafId);
  }, [isOpen, maximized]);

  if (!isOpen) return null;

  function handleDragStart(e: ReactMouseEvent<HTMLDivElement>) {
    e.preventDefault();
    const startY = e.clientY;
    const startHeight = height;
    const maxHeight = Math.max(MIN_DRAWER_HEIGHT + 80, Math.floor(window.innerHeight * 0.65));

    const onMouseMove = (moveEvent: MouseEvent) => {
      const delta = startY - moveEvent.clientY;
      setHeight(Math.min(maxHeight, Math.max(MIN_DRAWER_HEIGHT, startHeight + delta)));
    };
    const onMouseUp = () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  }

  function handleTerminalContextMenu(e: ReactMouseEvent<HTMLDivElement>) {
    e.preventDefault();
    e.stopPropagation();
    if (!onOpenContextMenu) return;

    const term = termRef.current;
    const hasSelection = Boolean(term?.hasSelection());
    const canInteract = connected && !!terminalId && !shellClosed;
    const mac = isMacOS();

    const items: ContextMenuItem[] = [
      {
        id: "term-copy",
        label: "Copy",
        icon: Copy,
        shortcut: mac ? "⌘C" : "Ctrl+Shift+C",
        disabled: !hasSelection,
        onSelect: () => {
          const text = term?.getSelection() ?? "";
          if (text) void writeClipboardText(text).catch(() => {});
          term?.focus();
        },
      },
      {
        id: "term-paste",
        label: "Paste",
        icon: Clipboard,
        shortcut: mac ? "⌘V" : "Ctrl+Shift+V",
        disabled: !canInteract,
        onSelect: () => {
          const tid = terminalIdRef.current;
          if (!tid || shellClosedRef.current) return;
          readClipboardText()
            .then((text) => {
              if (text.length > 0 && terminalIdRef.current === tid && !shellClosedRef.current) {
                void onSendInputRef.current(tid, text);
              }
              termRef.current?.focus();
            })
            .catch(() => {});
        },
      },
      { type: "separator", id: "term-sep-1" },
      {
        id: "term-sync-dir",
        label: "Sync to Remote Folder",
        icon: FolderSync,
        disabled: !canInteract || !remotePath,
        onSelect: () => {
          void onSyncDir(remotePath);
          term?.focus();
        },
      },
      {
        id: "term-clear",
        label: "Clear Terminal",
        icon: Eraser,
        onSelect: () => {
          term?.clear();
          term?.focus();
        },
      },
    ];

    if (connected && (shellClosed || !terminalId)) {
      items.push(
        { type: "separator", id: "term-sep-2" },
        {
          id: "term-reconnect",
          label: "Reconnect Shell",
          icon: RotateCw,
          onSelect: () => {
            void onReconnect();
          },
        },
      );
    }

    onOpenContextMenu(e.clientX, e.clientY, items);
  }

  const isLive = connected && !!terminalId && !shellClosed;
  const dotClass = isLive
    ? "bg-emerald-500"
    : connected && !shellClosed
      ? "bg-amber-400 animate-pulse"
      : "bg-zinc-400 dark:bg-zinc-600";

  return (
    <section
      aria-label="SSH Terminal"
      style={maximized ? undefined : { height }}
      className={
        maximized
          ? "flex min-h-0 flex-1 flex-col bg-white dark:bg-zinc-950"
          : "flex shrink-0 flex-col border-t border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-950"
      }
    >
      {/* Top resize handle (docked mode only) */}
      {!maximized && (
        <div
          onMouseDown={handleDragStart}
          title="Drag to resize terminal"
          className="h-1 shrink-0 cursor-row-resize bg-transparent transition-colors hover:bg-blue-500/40 active:bg-blue-500/60"
        />
      )}

      {/* Toolbar */}
      <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-zinc-200 bg-zinc-50 px-3 select-none dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex min-w-0 items-center gap-2">
          <TerminalIcon className="h-3.5 w-3.5 shrink-0 text-zinc-500 dark:text-zinc-400" />
          <span className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} />
          {protocol && (
            <span
              className={`shrink-0 rounded border px-1 py-px text-[9px] font-semibold uppercase leading-none tracking-wide ${PROTOCOL_BADGE_CLASSES[protocol]}`}
            >
              {protocol}
            </span>
          )}
          <span className="truncate text-xs font-medium text-zinc-800 dark:text-zinc-200">
            {sessionLabel || "SSH Terminal"}
          </span>
          {remotePath && !maximized && (
            <span
              className="hidden truncate font-mono text-[11px] text-zinc-500 sm:inline dark:text-zinc-400"
              title={remotePath}
            >
              {remotePath}
            </span>
          )}
          {shellClosed && (
            <span className="shrink-0 rounded bg-zinc-200 px-1.5 py-0.5 text-[10px] font-medium text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400">
              Closed
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {connected && (shellClosed || !terminalId) && (
            <button
              type="button"
              onClick={() => void onReconnect()}
              title="Open a fresh shell session"
              className="flex h-6 items-center gap-1 rounded bg-blue-600/10 px-2 text-[11px] font-medium text-blue-700 hover:bg-blue-600/20 dark:bg-blue-500/15 dark:text-blue-300 dark:hover:bg-blue-500/25"
            >
              <RotateCw className="h-3.5 w-3.5" />
              <span>Reconnect</span>
            </button>
          )}
          <button
            type="button"
            disabled={!isLive || !remotePath}
            onClick={() => void onSyncDir(remotePath)}
            title="Change terminal directory to match remote file pane"
            className="flex h-6 items-center gap-1 rounded px-2 text-[11px] font-medium text-zinc-600 hover:bg-zinc-200/70 hover:text-zinc-900 disabled:opacity-40 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <FolderSync className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Sync Dir</span>
          </button>
          <button
            type="button"
            onClick={() => termRef.current?.clear()}
            title="Clear terminal buffer"
            className="flex h-6 items-center gap-1 rounded px-2 text-[11px] font-medium text-zinc-600 hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <Eraser className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Clear</span>
          </button>
          {onToggleMaximize && (
            <button
              type="button"
              onClick={onToggleMaximize}
              title={
                maximized
                  ? "Show file panes alongside terminal"
                  : "Expand terminal to full view"
              }
              aria-label={maximized ? "Show file panes" : "Expand terminal"}
              className="flex h-6 items-center gap-1 rounded px-2 text-[11px] font-medium text-zinc-600 hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
            >
              {maximized ? (
                <>
                  <Minimize2 className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">Split / Files</span>
                </>
              ) : (
                <Maximize2 className="h-3.5 w-3.5" />
              )}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            title="Hide terminal drawer (session stays active)"
            aria-label="Close terminal drawer"
            className="flex h-6 w-6 items-center justify-center rounded text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Terminal viewport */}
      <div
        onContextMenu={handleTerminalContextMenu}
        className={`relative min-h-0 flex-1 overflow-hidden px-2 py-1.5 ${
          dark ? "bg-zinc-950" : "bg-white"
        }`}
      >
        <div ref={containerRef} className="h-full w-full" />
      </div>
    </section>
  );
}

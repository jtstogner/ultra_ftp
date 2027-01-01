import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  ClipboardCopy,
  Copy,
  Eye,
  File,
  FilePenLine,
  Filter,
  Folder,
  FolderOpen,
  FolderPlus,
  Link2,
  Loader2,
  Pencil,
  RefreshCw,
  ServerOff,
  Shield,
  Terminal as TerminalIcon,
  Trash2,
  X,
} from "lucide-react";
import type { FileEntry } from "../types/transfer";
import type { DirCompareStatus } from "../utils/dirCompare";
import {
  createNavHistory,
  filterEntries,
  sortEntries,
  type NavHistory,
  type SortDir,
  type SortField,
} from "../utils/paneHelpers";
import { getBaseName, getParentPath, isRootPath } from "../utils/paths";
import type { ContextMenuItem } from "./ContextMenu";
import { PathBreadcrumbs } from "./PathBreadcrumbs";

export interface InternalDragPayload {
  side: "local" | "remote";
  entries: FileEntry[];
}

export type ArchiveFormat = "tar.gz" | "zip";

interface FilePaneProps {
  title: string;
  side: "local" | "remote";
  currentPath: string;
  sessionKey?: string | null;
  entries: FileEntry[];
  selectedPaths: string[];
  loading: boolean;
  connected?: boolean;
  error?: string | null;
  transferDisabled: boolean;
  activeDrag: InternalDragPayload | null;
  externalDropOver: boolean;
  externalDropFolderPath: string | null;
  compareMap?: Map<string, DirCompareStatus>;
  onDragStartEntries: (payload: InternalDragPayload) => void;
  onDragEndEntries: () => void;
  onDropEntries: (payload: InternalDragPayload, targetFolderPath: string | null) => void;
  onNavigate: (path: string) => void;
  onRefresh: () => void;
  onSelectPaths: (paths: string[]) => void;
  onTransfer: (entries: FileEntry[]) => void;
  onEditRemoteFile?: (entry: FileEntry) => void;
  onQuickPreview?: (entry: FileEntry) => void;
  onRequestPermissions?: (entry: FileEntry) => void;
  onRequestCompress?: (entries: FileEntry[], format: ArchiveFormat) => void;
  onRequestExtract?: (entry: FileEntry) => void;
  onOpenTerminalHere?: (dirPath: string) => void;
  terminalOpen?: boolean;
  onOpenContextMenu: (x: number, y: number, items: ContextMenuItem[]) => void;
  onRequestNewFolder: () => void;
  onRequestRename: (entry: FileEntry) => void;
  onRequestDelete: (entries: FileEntry[]) => void;
  onCopyText: (text: string) => void;
  liveSync?: boolean;
  onToggleLiveSync?: () => void;
}

const ARCHIVE_EXT_RE = /\.(tar\.gz|tgz|tar|zip)$/i;

export function isArchiveName(name: string): boolean {
  return ARCHIVE_EXT_RE.test(name);
}

const COMPARE_BADGE_META: Record<
  Exclude<DirCompareStatus, "same">,
  { dotClass: string; badgeClass: string; shortLabel: string; title: string }
> = {
  localOnly: {
    dotClass: "bg-blue-500 dark:bg-blue-400",
    badgeClass: "bg-blue-600/10 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300",
    shortLabel: "Local",
    title: "Exists only in local folder",
  },
  remoteOnly: {
    dotClass: "bg-purple-500 dark:bg-purple-400",
    badgeClass: "bg-purple-600/10 text-purple-700 dark:bg-purple-500/15 dark:text-purple-300",
    shortLabel: "Remote",
    title: "Exists only in remote folder",
  },
  localNewer: {
    dotClass: "bg-emerald-500 dark:bg-emerald-400",
    badgeClass: "bg-emerald-600/10 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300",
    shortLabel: "Newer",
    title: "Local file is newer",
  },
  remoteNewer: {
    dotClass: "bg-amber-500 dark:bg-amber-400",
    badgeClass: "bg-amber-500/15 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300",
    shortLabel: "Newer",
    title: "Remote file is newer",
  },
  sizeDiff: {
    dotClass: "bg-rose-500 dark:bg-rose-400",
    badgeClass: "bg-rose-600/10 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300",
    shortLabel: "Diff",
    title: "File size differs",
  },
};

export function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, i);
  return `${value >= 10 || i === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[i]}`;
}

const modifiedDateFormatter = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

function formatModified(ms: number | null): string {
  if (!ms) return "—";
  return modifiedDateFormatter.format(ms);
}

function createDragIconSvg(entry: FileEntry, isDark: boolean): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "15");
  svg.setAttribute("height", "15");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.style.flexShrink = "0";

  const addPath = (d: string) => {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  };

  if (entry.isDir) {
    svg.setAttribute("stroke", isDark ? "#fbbf24" : "#f59e0b");
    addPath(
      "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
    );
  } else if (entry.isSymlink) {
    svg.setAttribute("stroke", isDark ? "#22d3ee" : "#0891b2");
    addPath("M9 17H7A5 5 0 0 1 7 7h2");
    addPath("M15 7h2a5 5 0 1 1 0 10h-2");
    const line = document.createElementNS(ns, "line");
    line.setAttribute("x1", "8");
    line.setAttribute("x2", "16");
    line.setAttribute("y1", "12");
    line.setAttribute("y2", "12");
    svg.appendChild(line);
  } else {
    svg.setAttribute("stroke", isDark ? "#a1a1aa" : "#71717a");
    addPath("M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z");
    addPath("M14 2v4a2 2 0 0 0 2 2h4");
  }

  return svg;
}

function createDragPreviewElement(dragged: FileEntry[], isDark: boolean): HTMLDivElement {
  const chip = document.createElement("div");
  chip.style.position = "fixed";
  chip.style.top = "-1000px";
  chip.style.left = "-1000px";
  chip.style.pointerEvents = "none";
  chip.style.zIndex = "99999";
  chip.style.display = "inline-flex";
  chip.style.alignItems = "center";
  chip.style.gap = "8px";
  chip.style.maxWidth = "260px";
  chip.style.padding = "6px 10px";
  chip.style.borderRadius = "8px";
  chip.style.fontSize = "12px";
  chip.style.fontWeight = "500";
  chip.style.lineHeight = "1.2";
  chip.style.fontFamily =
    'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  chip.style.backgroundColor = isDark ? "#18181b" : "#ffffff";
  chip.style.color = isDark ? "#f4f4f5" : "#18181b";
  chip.style.border = isDark ? "1px solid #3f3f46" : "1px solid #d4d4d8";
  chip.style.boxShadow = isDark
    ? "0 8px 24px rgba(0, 0, 0, 0.55)"
    : "0 8px 24px rgba(0, 0, 0, 0.16)";

  chip.appendChild(createDragIconSvg(dragged[0], isDark));

  const label = document.createElement("span");
  label.textContent = dragged[0].name;
  label.style.overflow = "hidden";
  label.style.textOverflow = "ellipsis";
  label.style.whiteSpace = "nowrap";
  chip.appendChild(label);

  if (dragged.length > 1) {
    const badge = document.createElement("span");
    badge.textContent = String(dragged.length);
    badge.style.flexShrink = "0";
    badge.style.borderRadius = "9999px";
    badge.style.backgroundColor = "#2563eb";
    badge.style.color = "#ffffff";
    badge.style.fontSize = "10px";
    badge.style.fontWeight = "600";
    badge.style.padding = "2px 6px";
    badge.style.lineHeight = "1";
    chip.appendChild(badge);
  }

  return chip;
}

interface FileRowProps {
  entry: FileEntry;
  isSelected: boolean;
  isDropTarget: boolean;
  connected: boolean;
  compareStatus?: DirCompareStatus;
  onRowClick: (e: MouseEvent<HTMLTableRowElement>, entry: FileEntry) => void;
  onRowDoubleClick: (entry: FileEntry) => void;
  onRowContextMenu: (e: MouseEvent<HTMLTableRowElement>, entry: FileEntry) => void;
  onRowDragStart: (e: DragEvent<HTMLElement>, entry: FileEntry) => void;
  onRowDragEnd: () => void;
  onFolderDragOver: (e: DragEvent<HTMLTableRowElement>, entry: FileEntry) => void;
  onFolderDragLeave: (e: DragEvent<HTMLTableRowElement>, entry: FileEntry) => void;
  onFolderDrop: (e: DragEvent<HTMLTableRowElement>, entry: FileEntry) => void;
}

const FileRow = memo(function FileRow({
  entry,
  isSelected,
  isDropTarget,
  connected,
  compareStatus,
  onRowClick,
  onRowDoubleClick,
  onRowContextMenu,
  onRowDragStart,
  onRowDragEnd,
  onFolderDragOver,
  onFolderDragLeave,
  onFolderDrop,
}: FileRowProps) {
  const diffMeta =
    compareStatus && compareStatus !== "same"
      ? COMPARE_BADGE_META[compareStatus]
      : null;

  return (
    <tr
      data-entry-path={entry.path}
      data-drop-folder-path={entry.isDir ? entry.path : undefined}
      draggable={connected && isSelected}
      onDragStart={isSelected ? (e) => onRowDragStart(e, entry) : undefined}
      onDragEnd={isSelected ? onRowDragEnd : undefined}
      onDragOver={(e) => onFolderDragOver(e, entry)}
      onDragLeave={(e) => onFolderDragLeave(e, entry)}
      onDrop={(e) => onFolderDrop(e, entry)}
      onClick={(e) => onRowClick(e, entry)}
      onContextMenu={(e) => onRowContextMenu(e, entry)}
      onDoubleClick={() => onRowDoubleClick(entry)}
      className={`cursor-pointer select-none ${
        isDropTarget
          ? "bg-blue-600/20 text-zinc-900 ring-1 ring-inset ring-blue-500 dark:bg-blue-500/25 dark:text-zinc-100"
          : isSelected
            ? "bg-blue-600/15 text-zinc-900 dark:bg-blue-600/25 dark:text-zinc-100"
            : "text-zinc-700 hover:bg-zinc-100/80 dark:text-zinc-300 dark:hover:bg-zinc-900"
      }`}
    >
      <td className="max-w-0 px-3 py-1.5">
        <div
          draggable={connected && !isSelected}
          onDragStart={!isSelected ? (e) => onRowDragStart(e, entry) : undefined}
          onDragEnd={!isSelected ? onRowDragEnd : undefined}
          className="inline-flex max-w-full items-center gap-2 truncate"
        >
          {entry.isDir ? (
            <Folder className="h-3.5 w-3.5 shrink-0 text-amber-500 dark:text-amber-400" />
          ) : entry.isSymlink ? (
            <Link2 className="h-3.5 w-3.5 shrink-0 text-cyan-600 dark:text-cyan-400" />
          ) : (
            <File className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
          )}
          <span className="truncate font-medium">{entry.name}</span>
          {diffMeta && (
            <span
              title={diffMeta.title}
              className={`inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[9px] font-medium leading-none ${diffMeta.badgeClass}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${diffMeta.dotClass}`} />
              {diffMeta.shortLabel}
            </span>
          )}
        </div>
      </td>
      <td className="px-3 py-1.5 text-right font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
        {entry.isDir ? "—" : formatBytes(entry.size)}
      </td>
      <td className="px-3 py-1.5 font-mono text-[11px] text-zinc-400 dark:text-zinc-500">
        {entry.permissions ?? "—"}
      </td>
      <td className="px-3 py-1.5 text-[11px] text-zinc-500 dark:text-zinc-400">
        {formatModified(entry.modifiedMs)}
      </td>
    </tr>
  );
});

export const FilePane = memo(function FilePane({
  title,
  side,
  currentPath,
  sessionKey = null,
  entries,
  selectedPaths,
  loading,
  connected = true,
  error,
  transferDisabled,
  activeDrag,
  externalDropOver,
  externalDropFolderPath,
  compareMap,
  onDragStartEntries,
  onDragEndEntries,
  onDropEntries,
  onNavigate,
  onRefresh,
  onSelectPaths,
  onTransfer,
  onEditRemoteFile,
  onQuickPreview,
  onRequestPermissions,
  onRequestCompress,
  onRequestExtract,
  onOpenTerminalHere,
  terminalOpen = false,
  onOpenContextMenu,
  onRequestNewFolder,
  onRequestRename,
  onRequestDelete,
  onCopyText,
  liveSync,
  onToggleLiveSync,
}: FilePaneProps) {
  const [sortBy, setSortBy] = useState<SortField>("name");
  const [sortDir, setSortDir] = useState<SortDir>("asc");
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");
  const [showHidden, setShowHidden] = useState(true);
  const [navState, setNavState] = useState({ canBack: false, canForward: false });

  const [paneDragOver, setPaneDragOver] = useState(false);
  const [hoverFolderPath, setHoverFolderPath] = useState<string | null>(null);
  const anchorPathRef = useRef<string | null>(null);
  const focusPathRef = useRef<string | null>(null);
  const dragGhostRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const marqueeRef = useRef<HTMLDivElement | null>(null);
  const suppressNextClickRef = useRef(false);
  const marqueeCleanupRef = useRef<(() => void) | null>(null);

  const historyRef = useRef<NavHistory>(createNavHistory());
  const skipHistoryPushRef = useRef(false);
  const prevSessionKeyRef = useRef<string | null>(sessionKey);

  useEffect(() => {
    if (prevSessionKeyRef.current !== sessionKey) {
      prevSessionKeyRef.current = sessionKey;
      historyRef.current.reset(currentPath || undefined);
      setNavState({
        canBack: historyRef.current.canBack(),
        canForward: historyRef.current.canForward(),
      });
      setFilterQuery("");
      setFilterOpen(false);
      anchorPathRef.current = null;
      focusPathRef.current = null;
    }
  }, [sessionKey, currentPath]);

  useEffect(() => {
    const history = historyRef.current;
    if (!connected || !currentPath) {
      if (!connected) {
        history.reset();
        setNavState({ canBack: false, canForward: false });
      }
      return;
    }
    if (skipHistoryPushRef.current) {
      skipHistoryPushRef.current = false;
    } else {
      history.push(currentPath);
    }
    setNavState({
      canBack: history.canBack(),
      canForward: history.canForward(),
    });
  }, [currentPath, connected]);

  useEffect(() => {
    if (!activeDrag) {
      setPaneDragOver(false);
      setHoverFolderPath(null);
    }
  }, [activeDrag]);

  useEffect(() => {
    return () => {
      if (dragGhostRef.current) {
        dragGhostRef.current.remove();
        dragGhostRef.current = null;
      }
      if (marqueeCleanupRef.current) {
        marqueeCleanupRef.current();
        marqueeCleanupRef.current = null;
      }
    };
  }, []);

  const displayedEntries = useMemo(() => {
    const filtered = filterEntries(entries, filterQuery, showHidden);
    return sortEntries(filtered, sortBy, sortDir);
  }, [entries, filterQuery, showHidden, sortBy, sortDir]);

  const selectedSet = useMemo(() => new Set(selectedPaths), [selectedPaths]);
  const selectedEntries = useMemo(
    () => displayedEntries.filter((e) => selectedSet.has(e.path)),
    [displayedEntries, selectedSet],
  );
  const singleSelected = selectedEntries.length === 1 ? selectedEntries[0] : null;
  const canTransfer = connected && !transferDisabled && selectedEntries.length > 0;
  const canEdit =
    side === "remote" &&
    connected &&
    !transferDisabled &&
    singleSelected !== null &&
    !singleSelected.isDir &&
    Boolean(onEditRemoteFile);

  // Refs keep memoized FileRow handlers stable while always reading the latest state.
  const entriesRef = useRef(displayedEntries);
  const selectedPathsRef = useRef(selectedPaths);
  const selectedSetRef = useRef(selectedSet);
  const selectedEntriesRef = useRef(selectedEntries);
  const activeDragRef = useRef(activeDrag);
  const connectedRef = useRef(connected);
  const transferDisabledRef = useRef(transferDisabled);
  const hoverFolderPathRef = useRef(hoverFolderPath);
  const paneDragOverRef = useRef(paneDragOver);
  const callbacksRef = useRef({
    onDragStartEntries,
    onDragEndEntries,
    onDropEntries,
    onNavigate,
    onRefresh,
    onSelectPaths,
    onTransfer,
    onEditRemoteFile,
    onQuickPreview,
    onRequestPermissions,
    onRequestCompress,
    onRequestExtract,
    onOpenTerminalHere,
    onOpenContextMenu,
    onRequestNewFolder,
    onRequestRename,
    onRequestDelete,
    onCopyText,
  });

  entriesRef.current = displayedEntries;
  selectedPathsRef.current = selectedPaths;
  selectedSetRef.current = selectedSet;
  selectedEntriesRef.current = selectedEntries;
  activeDragRef.current = activeDrag;
  connectedRef.current = connected;
  transferDisabledRef.current = transferDisabled;
  hoverFolderPathRef.current = hoverFolderPath;
  paneDragOverRef.current = paneDragOver;
  callbacksRef.current = {
    onDragStartEntries,
    onDragEndEntries,
    onDropEntries,
    onNavigate,
    onRefresh,
    onSelectPaths,
    onTransfer,
    onEditRemoteFile,
    onQuickPreview,
    onRequestPermissions,
    onRequestCompress,
    onRequestExtract,
    onOpenTerminalHere,
    onOpenContextMenu,
    onRequestNewFolder,
    onRequestRename,
    onRequestDelete,
    onCopyText,
  };

  const handleSort = useCallback((field: SortField) => {
    setSortBy((prevField) => {
      if (prevField === field) {
        setSortDir((prevDir) => (prevDir === "asc" ? "desc" : "asc"));
        return prevField;
      }
      setSortDir(field === "name" ? "asc" : "desc");
      return field;
    });
  }, []);

  const handleBack = useCallback(() => {
    if (!connectedRef.current) return;
    const target = historyRef.current.back();
    if (target) {
      skipHistoryPushRef.current = true;
      setNavState({
        canBack: historyRef.current.canBack(),
        canForward: historyRef.current.canForward(),
      });
      callbacksRef.current.onNavigate(target);
    }
  }, []);

  const handleForward = useCallback(() => {
    if (!connectedRef.current) return;
    const target = historyRef.current.forward();
    if (target) {
      skipHistoryPushRef.current = true;
      setNavState({
        canBack: historyRef.current.canBack(),
        canForward: historyRef.current.canForward(),
      });
      callbacksRef.current.onNavigate(target);
    }
  }, []);

  const toggleFilterBar = useCallback(() => {
    setFilterOpen((prev) => {
      const next = !prev;
      if (next) {
        requestAnimationFrame(() => filterInputRef.current?.focus());
      } else {
        setFilterQuery("");
      }
      return next;
    });
  }, []);

  const scrollRowIntoView = useCallback((path: string) => {
    const container = bodyRef.current;
    if (!container) return;
    const escaped = CSS.escape ? CSS.escape(path) : path.replace(/"/g, '\\"');
    const row = container.querySelector<HTMLTableRowElement>(
      `tr[data-entry-path="${escaped}"]`,
    );
    row?.scrollIntoView({ block: "nearest" });
  }, []);

  const handleRowClick = useCallback(
    (e: MouseEvent<HTMLTableRowElement>, entry: FileEntry) => {
      if (suppressNextClickRef.current) {
        suppressNextClickRef.current = false;
        return;
      }
      const currentEntries = entriesRef.current;
      if (e.shiftKey && anchorPathRef.current) {
        const anchorIdx = currentEntries.findIndex(
          (item) => item.path === anchorPathRef.current,
        );
        const clickIdx = currentEntries.findIndex((item) => item.path === entry.path);
        if (anchorIdx >= 0 && clickIdx >= 0) {
          const [start, end] =
            anchorIdx <= clickIdx ? [anchorIdx, clickIdx] : [clickIdx, anchorIdx];
          callbacksRef.current.onSelectPaths(
            currentEntries.slice(start, end + 1).map((item) => item.path),
          );
          return;
        }
      }

      if (e.metaKey || e.ctrlKey) {
        const next = new Set(selectedPathsRef.current);
        if (next.has(entry.path)) {
          next.delete(entry.path);
        } else {
          next.add(entry.path);
        }
        anchorPathRef.current = entry.path;
        focusPathRef.current = entry.path;
        callbacksRef.current.onSelectPaths(Array.from(next));
        return;
      }

      anchorPathRef.current = entry.path;
      focusPathRef.current = entry.path;
      callbacksRef.current.onSelectPaths([entry.path]);
    },
    [],
  );

  const handleRowDoubleClick = useCallback((entry: FileEntry) => {
    if (entry.isDir) {
      callbacksRef.current.onNavigate(entry.path);
    } else if (connectedRef.current && !transferDisabledRef.current) {
      callbacksRef.current.onTransfer([entry]);
    }
  }, []);

  const handleRowDragStart = useCallback(
    (e: DragEvent<HTMLElement>, entry: FileEntry) => {
      if (!connectedRef.current) {
        e.preventDefault();
        return;
      }
      const isMulti =
        selectedSetRef.current.has(entry.path) &&
        selectedEntriesRef.current.length > 1;
      const dragged = isMulti ? selectedEntriesRef.current : [entry];

      if (!selectedSetRef.current.has(entry.path)) {
        anchorPathRef.current = entry.path;
        callbacksRef.current.onSelectPaths([entry.path]);
      }

      if (dragGhostRef.current) {
        dragGhostRef.current.remove();
        dragGhostRef.current = null;
      }

      const isDark = document.documentElement.classList.contains("dark");
      const ghost = createDragPreviewElement(dragged, isDark);
      document.body.appendChild(ghost);
      dragGhostRef.current = ghost;

      e.dataTransfer.setData("text/plain", dragged.map((x) => x.path).join("\n"));
      e.dataTransfer.effectAllowed = "copyMove";
      e.dataTransfer.setDragImage(ghost, 14, 14);

      requestAnimationFrame(() => {
        ghost.remove();
        if (dragGhostRef.current === ghost) {
          dragGhostRef.current = null;
        }
      });

      callbacksRef.current.onDragStartEntries({ side, entries: dragged });
    },
    [side],
  );

  const handleRowDragEnd = useCallback(() => {
    if (dragGhostRef.current) {
      dragGhostRef.current.remove();
      dragGhostRef.current = null;
    }
    if (paneDragOverRef.current) setPaneDragOver(false);
    if (hoverFolderPathRef.current !== null) setHoverFolderPath(null);
    callbacksRef.current.onDragEndEntries();
  }, []);

  const handleFolderDragOver = useCallback(
    (e: DragEvent<HTMLTableRowElement>, entry: FileEntry) => {
      const currentDrag = activeDragRef.current;
      if (!entry.isDir || !currentDrag) return;
      const isCrossPane = currentDrag.side !== side;
      const canDropCross =
        isCrossPane && connectedRef.current && !transferDisabledRef.current;
      const canDropSame =
        !isCrossPane && !currentDrag.entries.some((item) => item.path === entry.path);

      if (!canDropCross && !canDropSame) return;

      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = isCrossPane ? "copy" : "move";
      if (paneDragOverRef.current) setPaneDragOver(false);
      if (hoverFolderPathRef.current !== entry.path) setHoverFolderPath(entry.path);
    },
    [side],
  );

  const handleFolderDragLeave = useCallback(
    (e: DragEvent<HTMLTableRowElement>, entry: FileEntry) => {
      if (
        hoverFolderPathRef.current === entry.path &&
        !e.currentTarget.contains(e.relatedTarget as Node | null)
      ) {
        setHoverFolderPath(null);
      }
    },
    [],
  );

  const handleFolderDrop = useCallback(
    (e: DragEvent<HTMLTableRowElement>, entry: FileEntry) => {
      const currentDrag = activeDragRef.current;
      if (!entry.isDir || !currentDrag) return;
      const isCrossPane = currentDrag.side !== side;
      const canDropCross =
        isCrossPane && connectedRef.current && !transferDisabledRef.current;
      const canDropSame =
        !isCrossPane && !currentDrag.entries.some((item) => item.path === entry.path);

      if (!canDropCross && !canDropSame) return;

      e.preventDefault();
      e.stopPropagation();
      if (paneDragOverRef.current) setPaneDragOver(false);
      if (hoverFolderPathRef.current !== null) setHoverFolderPath(null);
      callbacksRef.current.onDropEntries(currentDrag, entry.path);
    },
    [side],
  );

  function handlePaneDragOver(e: DragEvent<HTMLDivElement>) {
    if (!activeDrag || activeDrag.side === side || !connected || transferDisabled) {
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (!paneDragOverRef.current) setPaneDragOver(true);
  }

  function handlePaneDragLeave(e: DragEvent<HTMLDivElement>) {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      if (paneDragOverRef.current) setPaneDragOver(false);
      if (hoverFolderPathRef.current !== null) setHoverFolderPath(null);
    }
  }

  function handlePaneDrop(e: DragEvent<HTMLDivElement>) {
    if (!activeDrag || activeDrag.side === side || !connected || transferDisabled) {
      return;
    }
    e.preventDefault();
    const payload = activeDrag;
    if (paneDragOverRef.current) setPaneDragOver(false);
    if (hoverFolderPathRef.current !== null) setHoverFolderPath(null);
    onDropEntries(payload, null);
  }

  const handleRowContextMenu = useCallback(
    (e: MouseEvent<HTMLTableRowElement>, entry: FileEntry) => {
      e.preventDefault();
      e.stopPropagation();

      const cbs = callbacksRef.current;
      const isConnected = connectedRef.current;
      const isTransferDisabled = transferDisabledRef.current;
      const currentSelected = selectedEntriesRef.current;

      // Keep multi-selection if right-clicking one of the already selected rows.
      const isBulk = selectedSetRef.current.has(entry.path) && currentSelected.length > 1;
      if (!isBulk) {
        anchorPathRef.current = entry.path;
        cbs.onSelectPaths([entry.path]);
      }

      if (isBulk) {
        const bulkItems: ContextMenuItem[] = [
          {
            id: "bulk-transfer",
            label:
              side === "local"
                ? `Upload ${currentSelected.length} Items to Remote`
                : `Download ${currentSelected.length} Items to Local`,
            icon: side === "local" ? ArrowRight : ArrowLeft,
            disabled: !isConnected || isTransferDisabled,
            onSelect: () => cbs.onTransfer(currentSelected),
          },
        ];

        if (side === "remote" && cbs.onRequestCompress) {
          const compressFn = cbs.onRequestCompress;
          bulkItems.push(
            { type: "separator", id: "sep-bulk-compress" },
            {
              id: "bulk-compress-targz",
              label: `Compress ${currentSelected.length} Items (.tar.gz)…`,
              icon: Archive,
              disabled: !isConnected,
              onSelect: () => compressFn(currentSelected, "tar.gz"),
            },
            {
              id: "bulk-compress-zip",
              label: `Compress ${currentSelected.length} Items (.zip)…`,
              icon: Archive,
              disabled: !isConnected,
              onSelect: () => compressFn(currentSelected, "zip"),
            },
          );
        }

        bulkItems.push(
          { type: "separator", id: "sep-bulk-1" },
          {
            id: "bulk-delete",
            label: `Delete ${currentSelected.length} Items`,
            icon: Trash2,
            danger: true,
            onSelect: () => cbs.onRequestDelete(currentSelected),
          },
          { type: "separator", id: "sep-bulk-2" },
          {
            id: "copy-paths",
            label: `Copy ${currentSelected.length} Paths`,
            icon: ClipboardCopy,
            onSelect: () =>
              cbs.onCopyText(currentSelected.map((item) => item.path).join("\n")),
          },
          {
            id: "refresh",
            label: "Refresh",
            icon: RefreshCw,
            onSelect: cbs.onRefresh,
          },
        );
        cbs.onOpenContextMenu(e.clientX, e.clientY, bulkItems);
        return;
      }

      const items: ContextMenuItem[] = [];

      if (entry.isDir) {
        items.push(
          {
            id: "open-folder",
            label: "Open Folder",
            icon: FolderOpen,
            onSelect: () => cbs.onNavigate(entry.path),
          },
          {
            id: "transfer-folder",
            label:
              side === "local"
                ? "Upload Folder to Remote"
                : "Download Folder to Local",
            icon: side === "local" ? ArrowRight : ArrowLeft,
            disabled: !isConnected || isTransferDisabled,
            onSelect: () => cbs.onTransfer([entry]),
          },
        );
        if (side === "remote" && cbs.onOpenTerminalHere) {
          const termFn = cbs.onOpenTerminalHere;
          items.push({
            id: "open-terminal-folder",
            label: "Open Terminal Here",
            icon: TerminalIcon,
            disabled: !isConnected,
            onSelect: () => termFn(entry.path),
          });
        }
      } else {
        if (cbs.onQuickPreview) {
          const previewFn = cbs.onQuickPreview;
          items.push({
            id: "quick-preview",
            label: "Quick Preview",
            icon: Eye,
            shortcut: "Space",
            onSelect: () => previewFn(entry),
          });
        }
        if (side === "remote" && cbs.onEditRemoteFile) {
          const editFn = cbs.onEditRemoteFile;
          items.push({
            id: "edit-remote",
            label: "Edit in Editor",
            icon: FilePenLine,
            disabled: !isConnected || isTransferDisabled,
            onSelect: () => editFn(entry),
          });
        }
        items.push({
          id: "transfer",
          label: side === "local" ? "Upload to Remote" : "Download to Local",
          icon: side === "local" ? ArrowRight : ArrowLeft,
          disabled: !isConnected || isTransferDisabled,
          onSelect: () => cbs.onTransfer([entry]),
        });
      }

      if (side === "remote" && (cbs.onRequestPermissions || cbs.onRequestCompress || cbs.onRequestExtract)) {
        items.push({ type: "separator", id: "sep-remote-tools" });
        if (cbs.onRequestPermissions) {
          const permFn = cbs.onRequestPermissions;
          items.push({
            id: "permissions",
            label: "Permissions…",
            icon: Shield,
            disabled: !isConnected,
            onSelect: () => permFn(entry),
          });
        }
        if (cbs.onRequestCompress) {
          const compressFn = cbs.onRequestCompress;
          items.push(
            {
              id: "compress-targz",
              label: "Compress (.tar.gz)…",
              icon: Archive,
              disabled: !isConnected,
              onSelect: () => compressFn([entry], "tar.gz"),
            },
            {
              id: "compress-zip",
              label: "Compress (.zip)…",
              icon: Archive,
              disabled: !isConnected,
              onSelect: () => compressFn([entry], "zip"),
            },
          );
        }
        if (!entry.isDir && isArchiveName(entry.name) && cbs.onRequestExtract) {
          const extractFn = cbs.onRequestExtract;
          items.push({
            id: "extract-archive",
            label: "Extract Archive",
            icon: ArchiveRestore,
            disabled: !isConnected,
            onSelect: () => extractFn(entry),
          });
        }
      }

      items.push(
        { type: "separator", id: "sep-1" },
        {
          id: "new-folder",
          label: "New Folder…",
          icon: FolderPlus,
          onSelect: cbs.onRequestNewFolder,
        },
        {
          id: "rename",
          label: "Rename…",
          icon: Pencil,
          shortcut: "F2",
          onSelect: () => cbs.onRequestRename(entry),
        },
        {
          id: "delete",
          label: "Delete",
          icon: Trash2,
          danger: true,
          onSelect: () => cbs.onRequestDelete([entry]),
        },
        { type: "separator", id: "sep-2" },
        {
          id: "copy-path",
          label: "Copy Path",
          icon: ClipboardCopy,
          onSelect: () => cbs.onCopyText(entry.path),
        },
        {
          id: "copy-name",
          label: "Copy Name",
          icon: Copy,
          onSelect: () => cbs.onCopyText(entry.name),
        },
        {
          id: "refresh",
          label: "Refresh",
          icon: RefreshCw,
          shortcut: "F5",
          onSelect: cbs.onRefresh,
        },
      );

      cbs.onOpenContextMenu(e.clientX, e.clientY, items);
    },
    [side],
  );

  function handlePaneContextMenu(e: MouseEvent<HTMLDivElement>) {
    e.preventDefault();
    e.stopPropagation();
    if (!connected) return;

    const atRoot = isRootPath(currentPath, side);
    const items: ContextMenuItem[] = [
      {
        id: "new-folder",
        label: "New Folder…",
        icon: FolderPlus,
        onSelect: onRequestNewFolder,
      },
      {
        id: "parent-dir",
        label: "Parent Directory",
        icon: ArrowUp,
        disabled: atRoot,
        onSelect: () => onNavigate(getParentPath(currentPath, side)),
      },
    ];
    if (side === "remote" && onOpenTerminalHere) {
      items.push({
        id: "open-terminal-here",
        label: "Open Terminal Here",
        icon: TerminalIcon,
        disabled: !currentPath,
        onSelect: () => onOpenTerminalHere(currentPath),
      });
    }
    items.push(
      { type: "separator", id: "sep-1" },
      {
        id: "copy-cwd",
        label: "Copy Current Path",
        icon: ClipboardCopy,
        disabled: !currentPath,
        onSelect: () => onCopyText(currentPath),
      },
      {
        id: "refresh",
        label: "Refresh",
        icon: RefreshCw,
        onSelect: onRefresh,
      },
    );

    onOpenContextMenu(e.clientX, e.clientY, items);
  }

  function handleBodyMouseDown(e: MouseEvent<HTMLDivElement>) {
    if (e.button !== 0 || !connected) return;
    const container = bodyRef.current;
    if (!container) return;

    const target = e.target as HTMLElement | null;
    if (
      target?.closest("button, input, textarea, select, thead, [draggable='true']")
    ) {
      return;
    }

    container.focus({ preventScroll: true });

    const startedOnRow = Boolean(target?.closest("tr[data-entry-path]"));
    const isToggle = e.ctrlKey || e.metaKey;
    const isUnion = !isToggle && e.shiftKey;
    const startClientX = e.clientX;
    const startClientY = e.clientY;

    const rect0 = container.getBoundingClientRect();
    const startX = Math.max(
      0,
      Math.min(container.scrollWidth, startClientX - rect0.left + container.scrollLeft),
    );
    const startY = Math.max(
      0,
      Math.min(container.scrollHeight, startClientY - rect0.top + container.scrollTop),
    );

    const initialSelection = new Set(selectedPathsRef.current);
    let lastClientX = startClientX;
    let lastClientY = startClientY;
    let active = false;
    let rafId: number | null = null;
    let cachedRows: Array<{ path: string; top: number; bottom: number }> = [];
    let lastSelection: string[] = selectedPathsRef.current;

    const arraysEqual = (a: string[], b: string[]) => {
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i += 1) {
        if (a[i] !== b[i]) return false;
      }
      return true;
    };

    const updateMarquee = () => {
      const marquee = marqueeRef.current;
      if (!marquee) return;
      const rect = container.getBoundingClientRect();
      const currX = Math.max(
        0,
        Math.min(container.scrollWidth, lastClientX - rect.left + container.scrollLeft),
      );
      const currY = Math.max(
        0,
        Math.min(container.scrollHeight, lastClientY - rect.top + container.scrollTop),
      );

      const left = Math.min(startX, currX);
      const top = Math.min(startY, currY);
      const width = Math.abs(currX - startX);
      const height = Math.abs(currY - startY);

      marquee.style.display = "block";
      marquee.style.left = `${left}px`;
      marquee.style.top = `${top}px`;
      marquee.style.width = `${width}px`;
      marquee.style.height = `${height}px`;

      const bottom = top + height;
      const hitSet = new Set<string>();
      const hitPaths: string[] = [];
      for (const row of cachedRows) {
        if (row.bottom >= top && row.top <= bottom) {
          hitSet.add(row.path);
          hitPaths.push(row.path);
        }
      }

      let nextSelection: string[];
      if (isToggle) {
        const nextSet = new Set(initialSelection);
        for (const p of hitSet) {
          if (nextSet.has(p)) {
            nextSet.delete(p);
          } else {
            nextSet.add(p);
          }
        }
        nextSelection = Array.from(nextSet);
      } else if (isUnion) {
        const nextSet = new Set(initialSelection);
        for (const p of hitPaths) {
          nextSet.add(p);
        }
        nextSelection = Array.from(nextSet);
      } else {
        nextSelection = hitPaths;
      }

      if (!arraysEqual(nextSelection, lastSelection)) {
        lastSelection = nextSelection;
        callbacksRef.current.onSelectPaths(nextSelection);
      }
    };

    const stopAutoScroll = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const tickAutoScroll = () => {
      rafId = null;
      if (!active) return;
      const rect = container.getBoundingClientRect();
      const edge = 24;
      let delta = 0;
      if (lastClientY < rect.top + edge) {
        delta = -Math.max(4, Math.min(18, Math.round((rect.top + edge - lastClientY) * 0.6)));
      } else if (lastClientY > rect.bottom - edge) {
        delta = Math.max(4, Math.min(18, Math.round((lastClientY - (rect.bottom - edge)) * 0.6)));
      }
      if (delta !== 0) {
        const prevScroll = container.scrollTop;
        container.scrollTop += delta;
        if (container.scrollTop !== prevScroll) {
          updateMarquee();
          rafId = requestAnimationFrame(tickAutoScroll);
        }
      }
    };

    const handleMouseMove = (moveEvent: globalThis.MouseEvent) => {
      lastClientX = moveEvent.clientX;
      lastClientY = moveEvent.clientY;

      if (!active) {
        const dx = Math.abs(lastClientX - startClientX);
        const dy = Math.abs(lastClientY - startClientY);
        if (dx < 4 && dy < 4) return;
        active = true;
        const rect = container.getBoundingClientRect();
        const rows = Array.from(
          container.querySelectorAll<HTMLTableRowElement>("tr[data-entry-path]"),
        );
        cachedRows = rows.map((row) => {
          const r = row.getBoundingClientRect();
          return {
            path: row.dataset.entryPath!,
            top: r.top - rect.top + container.scrollTop,
            bottom: r.bottom - rect.top + container.scrollTop,
          };
        });
      }

      moveEvent.preventDefault();
      updateMarquee();
      if (rafId === null) {
        const rect = container.getBoundingClientRect();
        if (lastClientY < rect.top + 24 || lastClientY > rect.bottom - 24) {
          rafId = requestAnimationFrame(tickAutoScroll);
        }
      }
    };

    const cleanup = () => {
      stopAutoScroll();
      window.removeEventListener("mousemove", handleMouseMove);
      window.removeEventListener("mouseup", handleMouseUp);
      if (marqueeRef.current) {
        marqueeRef.current.style.display = "none";
      }
      if (marqueeCleanupRef.current === cleanup) {
        marqueeCleanupRef.current = null;
      }
    };

    const handleMouseUp = () => {
      cleanup();
      if (active) {
        suppressNextClickRef.current = true;
        window.setTimeout(() => {
          suppressNextClickRef.current = false;
        }, 0);
      } else if (!startedOnRow && !isToggle && !isUnion) {
        if (selectedPathsRef.current.length > 0) {
          callbacksRef.current.onSelectPaths([]);
        }
      }
    };

    if (marqueeCleanupRef.current) {
      marqueeCleanupRef.current();
    }
    marqueeCleanupRef.current = cleanup;
    window.addEventListener("mousemove", handleMouseMove);
    window.addEventListener("mouseup", handleMouseUp);
  }

  function handleBodyKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (!connected) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("input, textarea, select")) return;

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      if (!filterOpen) {
        setFilterOpen(true);
      }
      requestAnimationFrame(() => filterInputRef.current?.focus());
      return;
    }

    if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const otherSide = side === "local" ? "remote" : "local";
      const otherBody = document.querySelector<HTMLElement>(
        `[data-pane="${otherSide}"] [data-pane-body="true"]`,
      );
      if (otherBody) {
        e.preventDefault();
        otherBody.focus();
      }
      return;
    }

    if (e.key === "F5") {
      e.preventDefault();
      onRefresh();
      return;
    }

    if (e.key === "F2" && singleSelected) {
      e.preventDefault();
      onRequestRename(singleSelected);
      return;
    }

    if (e.altKey && e.key === "ArrowUp") {
      e.preventDefault();
      if (!isRootPath(currentPath, side)) {
        onNavigate(getParentPath(currentPath, side));
      }
      return;
    }

    if (
      (e.key === "Delete" || (e.key === "Backspace" && e.metaKey)) &&
      selectedEntries.length > 0
    ) {
      e.preventDefault();
      onRequestDelete(selectedEntries);
      return;
    }

    if (e.key === "Backspace" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      if (!isRootPath(currentPath, side)) {
        onNavigate(getParentPath(currentPath, side));
      }
      return;
    }

    if (e.key === " " && singleSelected && !singleSelected.isDir && onQuickPreview) {
      e.preventDefault();
      onQuickPreview(singleSelected);
      return;
    }

    if (e.key === "Enter" && selectedEntries.length > 0) {
      e.preventDefault();
      if (singleSelected && singleSelected.isDir) {
        onNavigate(singleSelected.path);
      } else if (!transferDisabled) {
        onTransfer(selectedEntries);
      }
      return;
    }

    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.altKey && !e.ctrlKey && !e.metaKey) {
      if (displayedEntries.length === 0) return;
      e.preventDefault();
      const delta = e.key === "ArrowDown" ? 1 : -1;
      const currentFocus =
        focusPathRef.current ??
        anchorPathRef.current ??
        selectedPaths[selectedPaths.length - 1] ??
        null;
      let idx = currentFocus
        ? displayedEntries.findIndex((item) => item.path === currentFocus)
        : -1;
      if (idx < 0) {
        idx = delta > 0 ? 0 : displayedEntries.length - 1;
      } else {
        idx = Math.max(0, Math.min(displayedEntries.length - 1, idx + delta));
      }
      const nextEntry = displayedEntries[idx];
      focusPathRef.current = nextEntry.path;

      if (e.shiftKey && anchorPathRef.current) {
        const anchorIdx = displayedEntries.findIndex(
          (item) => item.path === anchorPathRef.current,
        );
        if (anchorIdx >= 0) {
          const [start, end] =
            anchorIdx <= idx ? [anchorIdx, idx] : [idx, anchorIdx];
          onSelectPaths(displayedEntries.slice(start, end + 1).map((item) => item.path));
          scrollRowIntoView(nextEntry.path);
          return;
        }
      }

      anchorPathRef.current = nextEntry.path;
      onSelectPaths([nextEntry.path]);
      scrollRowIntoView(nextEntry.path);
      return;
    }

    if (
      (e.ctrlKey || e.metaKey) &&
      e.key.toLowerCase() === "a" &&
      displayedEntries.length > 0
    ) {
      e.preventDefault();
      onSelectPaths(displayedEntries.map((item) => item.path));
    }
  }

  const activeFolderHighlight = hoverFolderPath ?? externalDropFolderPath;
  const showPaneDropOverlay =
    (paneDragOver || externalDropOver) && !activeFolderHighlight;
  const isDisconnectedRemoteDrop =
    externalDropOver && side === "remote" && !connected;
  const dropHintLabel = isDisconnectedRemoteDrop
    ? "Connect to a server to upload dropped files"
    : externalDropOver
      ? side === "remote"
        ? `Drop to upload to ${getBaseName(currentPath) || "/"}`
        : "Drop to open folder locally"
      : side === "remote"
        ? `Drop to upload to ${getBaseName(currentPath) || "/"}`
        : `Drop to download to ${getBaseName(currentPath) || "/"}`;

  return (
    <section
      data-pane={side}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-white dark:bg-zinc-950"
    >
      {/* Pane header */}
      <div className="flex items-center gap-2 border-b border-zinc-200 bg-zinc-50 px-3 py-2 select-none dark:border-zinc-800 dark:bg-zinc-900/60">
        <span className="w-16 text-xs font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
          {title}
        </span>

        <button
          type="button"
          onClick={() => onNavigate(getParentPath(currentPath, side))}
          disabled={!connected || loading || isRootPath(currentPath, side)}
          title="Parent directory"
          className="flex h-7 w-7 items-center justify-center rounded border border-zinc-300 bg-white text-zinc-600 hover:bg-zinc-100 disabled:opacity-40 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-300 dark:hover:bg-zinc-800"
        >
          <ArrowUp className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          onClick={onRefresh}
          disabled={!connected || loading}
          title="Refresh"
          className="flex h-7 w-7 items-center justify-center rounded border border-zinc-300 bg-white text-zinc-600 hover:bg-zinc-100 disabled:opacity-40 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-300 dark:hover:bg-zinc-800"
        >
          {loading ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <RefreshCw className="h-3.5 w-3.5" />
          )}
        </button>

        {onToggleLiveSync && connected && (
          <button
            type="button"
            onClick={onToggleLiveSync}
            title={
              liveSync
                ? "Live view active — click to pause auto-refresh"
                : "Live view paused — click to resume auto-refresh"
            }
            className={`flex h-7 items-center gap-1.5 rounded border px-2 text-[11px] font-medium transition ${
              liveSync
                ? "border-emerald-500/40 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300 dark:hover:bg-emerald-500/20"
                : "border-zinc-300 bg-white text-zinc-500 hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-400 dark:hover:bg-zinc-800"
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                liveSync
                  ? "animate-pulse bg-emerald-500 dark:bg-emerald-400"
                  : "bg-zinc-400 dark:bg-zinc-600"
              }`}
            />
            {liveSync ? "Live" : "Paused"}
          </button>
        )}

        <div className="min-w-0 flex-1">
          <PathBreadcrumbs
            path={currentPath}
            side={side}
            disabled={!connected}
            canBack={connected && navState.canBack}
            canForward={connected && navState.canForward}
            onBack={handleBack}
            onForward={handleForward}
            onNavigate={onNavigate}
            placeholder={
              connected ? (side === "remote" ? "/" : "Path...") : "Not connected"
            }
          />
        </div>

        <button
          type="button"
          onClick={() => setShowHidden((v) => !v)}
          disabled={!connected}
          title={showHidden ? "Hide dotfiles" : "Show dotfiles"}
          aria-label={showHidden ? "Hide dotfiles" : "Show dotfiles"}
          aria-pressed={showHidden}
          className={`flex h-7 w-7 items-center justify-center rounded border font-mono text-[11px] font-semibold transition disabled:opacity-40 ${
            showHidden
              ? "border-blue-500/40 bg-blue-50 text-blue-700 hover:bg-blue-100 dark:border-blue-400/40 dark:bg-blue-500/15 dark:text-blue-300 dark:hover:bg-blue-500/25"
              : "border-zinc-300 bg-white text-zinc-500 hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-400 dark:hover:bg-zinc-800"
          }`}
        >
          .*
        </button>

        <button
          type="button"
          onClick={toggleFilterBar}
          disabled={!connected}
          title="Filter files (Ctrl/Cmd+F)"
          aria-label="Filter files"
          aria-pressed={filterOpen}
          className={`flex h-7 w-7 items-center justify-center rounded border transition disabled:opacity-40 ${
            filterOpen || filterQuery
              ? "border-blue-500/40 bg-blue-50 text-blue-700 hover:bg-blue-100 dark:border-blue-400/40 dark:bg-blue-500/15 dark:text-blue-300 dark:hover:bg-blue-500/25"
              : "border-zinc-300 bg-white text-zinc-600 hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-300 dark:hover:bg-zinc-800"
          }`}
        >
          <Filter className="h-3.5 w-3.5" />
        </button>

        {side === "remote" && onOpenTerminalHere && (
          <button
            type="button"
            disabled={!connected}
            onClick={() => onOpenTerminalHere(currentPath || "/")}
            title="Open SSH terminal in current directory"
            aria-label="Open SSH terminal in current directory"
            className={`flex h-7 w-7 items-center justify-center rounded border transition disabled:cursor-not-allowed disabled:opacity-40 ${
              terminalOpen
                ? "border-blue-500/40 bg-blue-50 text-blue-700 hover:bg-blue-100 dark:border-blue-400/40 dark:bg-blue-500/15 dark:text-blue-300 dark:hover:bg-blue-500/25"
                : "border-zinc-300 bg-white text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"
            }`}
          >
            <TerminalIcon className="h-3.5 w-3.5" />
          </button>
        )}

        {side === "remote" && onEditRemoteFile && (
          <button
            type="button"
            disabled={!canEdit}
            onClick={() =>
              singleSelected && !singleSelected.isDir && onEditRemoteFile(singleSelected)
            }
            title="Edit selected file in default editor"
            className="flex h-7 items-center gap-1 rounded border border-zinc-300 bg-white px-2 text-xs font-medium text-zinc-700 transition hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
          >
            <FilePenLine className="h-3.5 w-3.5" />
            Edit
          </button>
        )}

        <button
          type="button"
          disabled={!connected || selectedEntries.length === 0}
          onClick={() => selectedEntries.length > 0 && onRequestDelete(selectedEntries)}
          title={
            selectedEntries.length > 1
              ? `Delete ${selectedEntries.length} selected items`
              : "Delete selected item"
          }
          aria-label={
            selectedEntries.length > 1
              ? `Delete ${selectedEntries.length} selected items`
              : "Delete selected item"
          }
          className="flex h-7 w-7 items-center justify-center rounded border border-zinc-300 bg-white text-zinc-600 transition hover:border-rose-300 hover:bg-rose-50 hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-40 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:border-rose-800 dark:hover:bg-rose-950/50 dark:hover:text-rose-400"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          disabled={!canTransfer}
          onClick={() => selectedEntries.length > 0 && onTransfer(selectedEntries)}
          className="flex h-7 items-center gap-1 rounded bg-blue-600 px-2.5 text-xs font-medium text-white transition hover:bg-blue-500 disabled:cursor-not-allowed disabled:bg-zinc-200 disabled:text-zinc-400 dark:disabled:bg-zinc-800 dark:disabled:text-zinc-500"
        >
          {side === "local" ? (
            <>
              {selectedEntries.length > 1
                ? `Upload (${selectedEntries.length})`
                : "Upload"}
              <ArrowRight className="h-3.5 w-3.5" />
            </>
          ) : (
            <>
              <ArrowLeft className="h-3.5 w-3.5" />
              {selectedEntries.length > 1
                ? `Download (${selectedEntries.length})`
                : "Download"}
            </>
          )}
        </button>
      </div>

      {/* Quick filter bar */}
      {connected && (filterOpen || filterQuery.length > 0) && (
        <div className="flex items-center gap-2 border-b border-zinc-200 bg-zinc-50/80 px-3 py-1.5 dark:border-zinc-800 dark:bg-zinc-900/50">
          <Filter className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
          <input
            ref={filterInputRef}
            type="text"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                setFilterQuery("");
                setFilterOpen(false);
                bodyRef.current?.focus();
              }
            }}
            placeholder="Filter by name…"
            className="h-6 min-w-0 flex-1 rounded border border-zinc-300 bg-white px-2 text-xs text-zinc-800 placeholder:text-zinc-400 focus:border-blue-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200 dark:placeholder:text-zinc-500"
          />
          <span className="shrink-0 font-mono text-[10px] text-zinc-500 dark:text-zinc-400">
            {displayedEntries.length}/{entries.length}
          </span>
          <button
            type="button"
            onClick={() => {
              setFilterQuery("");
              setFilterOpen(false);
              bodyRef.current?.focus();
            }}
            aria-label="Close filter"
            className="rounded p-0.5 text-zinc-400 hover:bg-zinc-200 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Inline error */}
      {error && (
        <div className="border-b border-rose-300 bg-rose-50 px-3 py-1.5 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-950/50 dark:text-rose-200">
          {error}
        </div>
      )}

      {/* Body */}
      <div
        ref={bodyRef}
        data-pane-body="true"
        tabIndex={0}
        className="relative min-h-0 flex-1 overflow-auto focus:outline-none"
        onMouseDown={handleBodyMouseDown}
        onKeyDown={handleBodyKeyDown}
        onContextMenu={handlePaneContextMenu}
        onDragOver={handlePaneDragOver}
        onDragLeave={handlePaneDragLeave}
        onDrop={handlePaneDrop}
      >
        <div
          ref={marqueeRef}
          style={{ display: "none" }}
          className="pointer-events-none absolute z-20 rounded-[2px] border border-blue-500 bg-blue-500/15 dark:border-blue-400 dark:bg-blue-400/20"
        />
        {showPaneDropOverlay && (
          <div
            className={`pointer-events-none absolute inset-1.5 z-20 flex items-end justify-center rounded-lg border-2 border-dashed pb-4 ${
              isDisconnectedRemoteDrop
                ? "border-amber-500/80 bg-amber-500/5 dark:border-amber-400/70 dark:bg-amber-500/10"
                : "border-blue-500/80 bg-blue-500/5 dark:border-blue-400/70 dark:bg-blue-500/10"
            }`}
          >
            <span
              className={`rounded-full px-3 py-1 text-xs font-medium text-white shadow-md ${
                isDisconnectedRemoteDrop ? "bg-amber-600" : "bg-blue-600"
              }`}
            >
              {dropHintLabel}
            </span>
          </div>
        )}

        {!connected ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-zinc-400 select-none dark:text-zinc-500">
            <ServerOff className="h-8 w-8 stroke-[1.5]" />
            <p className="text-sm font-medium text-zinc-600 dark:text-zinc-400">
              No active connection
            </p>
            <p className="text-xs text-zinc-500">
              Open Sites or enter host details above and click Connect.
            </p>
          </div>
        ) : (
          <table className="w-full border-collapse text-left text-xs">
            <thead className="sticky top-0 z-10 border-b border-zinc-200 bg-zinc-50/95 text-[11px] font-medium uppercase tracking-wide text-zinc-500 select-none dark:border-zinc-800 dark:bg-zinc-900/95">
              <tr>
                <th className="px-3 py-1.5">
                  <button
                    type="button"
                    onClick={() => handleSort("name")}
                    className="inline-flex items-center gap-1 uppercase tracking-wide hover:text-zinc-900 dark:hover:text-zinc-100"
                  >
                    Name
                    {sortBy === "name" &&
                      (sortDir === "asc" ? (
                        <ChevronUp className="h-3 w-3 text-blue-600 dark:text-blue-400" />
                      ) : (
                        <ChevronDown className="h-3 w-3 text-blue-600 dark:text-blue-400" />
                      ))}
                  </button>
                </th>
                <th className="w-24 px-3 py-1.5 text-right">
                  <button
                    type="button"
                    onClick={() => handleSort("size")}
                    className="inline-flex items-center justify-end gap-1 uppercase tracking-wide hover:text-zinc-900 dark:hover:text-zinc-100"
                  >
                    Size
                    {sortBy === "size" &&
                      (sortDir === "asc" ? (
                        <ChevronUp className="h-3 w-3 text-blue-600 dark:text-blue-400" />
                      ) : (
                        <ChevronDown className="h-3 w-3 text-blue-600 dark:text-blue-400" />
                      ))}
                  </button>
                </th>
                <th className="w-28 px-3 py-1.5 font-mono">Permissions</th>
                <th className="w-40 px-3 py-1.5">
                  <button
                    type="button"
                    onClick={() => handleSort("modified")}
                    className="inline-flex items-center gap-1 uppercase tracking-wide hover:text-zinc-900 dark:hover:text-zinc-100"
                  >
                    Modified
                    {sortBy === "modified" &&
                      (sortDir === "asc" ? (
                        <ChevronUp className="h-3 w-3 text-blue-600 dark:text-blue-400" />
                      ) : (
                        <ChevronDown className="h-3 w-3 text-blue-600 dark:text-blue-400" />
                      ))}
                  </button>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100 dark:divide-zinc-900/80">
              {displayedEntries.length === 0 && !loading ? (
                <tr>
                  <td
                    colSpan={4}
                    className="px-3 py-8 text-center text-xs text-zinc-500 select-none"
                  >
                    {entries.length === 0
                      ? "Directory is empty"
                      : "No items match the current filter"}
                  </td>
                </tr>
              ) : (
                displayedEntries.map((entry) => {
                  const isSelected = selectedSet.has(entry.path);
                  const isDropTarget =
                    entry.isDir && entry.path === activeFolderHighlight;
                  return (
                    <FileRow
                      key={entry.path}
                      entry={entry}
                      isSelected={isSelected}
                      isDropTarget={isDropTarget}
                      connected={connected}
                      compareStatus={compareMap?.get(entry.name)}
                      onRowClick={handleRowClick}
                      onRowDoubleClick={handleRowDoubleClick}
                      onRowContextMenu={handleRowContextMenu}
                      onRowDragStart={handleRowDragStart}
                      onRowDragEnd={handleRowDragEnd}
                      onFolderDragOver={handleFolderDragOver}
                      onFolderDragLeave={handleFolderDragLeave}
                      onFolderDrop={handleFolderDrop}
                    />
                  );
                })
              )}
            </tbody>
          </table>
        )}
      </div>

      {/* Footer summary */}
      <div className="flex items-center justify-between border-t border-zinc-200 bg-zinc-50 px-3 py-1 text-[11px] text-zinc-500 select-none dark:border-zinc-800/80 dark:bg-zinc-900/40">
        <span>
          {connected
            ? displayedEntries.length === entries.length
              ? `${entries.length} items`
              : `${displayedEntries.length} of ${entries.length} items`
            : "Offline"}
        </span>
        {selectedEntries.length > 1 ? (
          <span className="truncate pl-4 text-zinc-600 dark:text-zinc-400">
            Selected: {selectedEntries.length} items
          </span>
        ) : (
          singleSelected && (
            <span className="truncate pl-4 text-zinc-600 dark:text-zinc-400">
              Selected: {singleSelected.name}
            </span>
          )
        )}
      </div>
    </section>
  );
});

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview, type DragDropEvent } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import type {
  AppSettings,
  ConnectionConfig,
  ConnectionProfile,
  ConnectOutcome,
  DeleteProgressEvent,
  DeleteTarget,
  FileEntry,
  FilePreview,
  ImportedSshHost,
  RemoteEditChangedEvent,
  RemoteEditSession,
  SaveProfileInput,
  TerminalClosedEvent,
  TerminalDataEvent,
  TerminalSnapshot,
  ThemePreference,
  TransferProgressEvent,
  TransferRecord,
  TransferRequest,
} from "../types/transfer";

export function getLocalHome(): Promise<string> {
  return invoke<string>("get_local_home");
}

export function getSshDir(): Promise<string> {
  return invoke<string>("get_ssh_dir");
}

export function listLocalDir(path: string): Promise<FileEntry[]> {
  return invoke<FileEntry[]>("list_local_dir", { path });
}

export function inspectLocalPaths(paths: string[]): Promise<FileEntry[]> {
  return invoke<FileEntry[]>("inspect_local_paths", { paths });
}

export function connect(config: ConnectionConfig): Promise<ConnectOutcome> {
  return invoke<ConnectOutcome>("connect", { config });
}

export function disconnect(sessionId?: string | null): Promise<void> {
  return invoke<void>("disconnect", { sessionId: sessionId ?? null });
}

export function setActiveSession(sessionId: string): Promise<void> {
  return invoke<void>("set_active_session", { sessionId });
}

export function listRemoteDir(
  path: string,
  sessionId?: string | null,
): Promise<FileEntry[]> {
  return invoke<FileEntry[]>("list_remote_dir", {
    path,
    sessionId: sessionId ?? null,
  });
}

export function transferFile(request: TransferRequest): Promise<TransferRecord> {
  return invoke<TransferRecord>("transfer_file", { request });
}

export function cancelTransfer(transferId: string): Promise<boolean> {
  return invoke<boolean>("cancel_transfer", { transferId });
}

export function retryTransfer(
  transferId: string,
  offset?: number | null,
): Promise<TransferRecord> {
  return invoke<TransferRecord>("retry_transfer", {
    transferId,
    offset: offset ?? null,
  });
}

export function statLocalEntry(path: string): Promise<FileEntry | null> {
  return invoke<FileEntry | null>("stat_local_entry", { path });
}

export function statRemoteEntry(
  path: string,
  sessionId?: string | null,
): Promise<FileEntry | null> {
  return invoke<FileEntry | null>("stat_remote_entry", {
    path,
    sessionId: sessionId ?? null,
  });
}

export function importSshConfig(): Promise<ImportedSshHost[]> {
  return invoke<ImportedSshHost[]>("import_ssh_config");
}

export function trustHostKey(
  host: string,
  port: number,
  keyBase64: string,
  algorithm: string,
): Promise<void> {
  return invoke<void>("trust_host_key", {
    host,
    port,
    keyBase64,
    algorithm,
  });
}

export function chmodRemoteEntry(
  path: string,
  modeOctal: string,
  recursive: boolean,
  sessionId?: string | null,
): Promise<void> {
  return invoke<void>("chmod_remote_entry", {
    path,
    modeOctal,
    recursive,
    sessionId: sessionId ?? null,
  });
}

export function previewLocalFile(path: string): Promise<FilePreview> {
  return invoke<FilePreview>("preview_local_file", { path });
}

export function previewRemoteFile(
  path: string,
  sessionId?: string | null,
): Promise<FilePreview> {
  return invoke<FilePreview>("preview_remote_file", {
    path,
    sessionId: sessionId ?? null,
  });
}

export function compressRemoteEntries(
  baseDir: string,
  names: string[],
  archiveName: string,
  format: string,
  sessionId?: string | null,
): Promise<string> {
  return invoke<string>("compress_remote_entries", {
    baseDir,
    names,
    archiveName,
    format,
    sessionId: sessionId ?? null,
  });
}

export function extractRemoteArchive(
  archivePath: string,
  destDir: string,
  sessionId?: string | null,
): Promise<void> {
  return invoke<void>("extract_remote_archive", {
    archivePath,
    destDir,
    sessionId: sessionId ?? null,
  });
}

export function openTerminal(
  cols: number,
  rows: number,
  initialDir?: string | null,
  sessionId?: string | null,
): Promise<string> {
  return invoke<string>("open_terminal", {
    cols,
    rows,
    initialDir: initialDir ?? null,
    sessionId: sessionId ?? null,
  });
}

export function writeTerminal(terminalId: string, data: string): Promise<void> {
  return invoke<void>("write_terminal", { terminalId, data });
}

export function resizeTerminal(
  terminalId: string,
  cols: number,
  rows: number,
): Promise<void> {
  return invoke<void>("resize_terminal", { terminalId, cols, rows });
}

export function getTerminalSnapshot(terminalId: string): Promise<TerminalSnapshot> {
  return invoke<TerminalSnapshot>("get_terminal_snapshot", { terminalId });
}

export function closeTerminal(terminalId: string): Promise<void> {
  return invoke<void>("close_terminal", { terminalId });
}

export function onTerminalData(
  handler: (event: TerminalDataEvent) => void,
): Promise<UnlistenFn> {
  return listen<TerminalDataEvent>("terminal://data", (event) => {
    handler(event.payload);
  });
}

export function onTerminalClosed(
  handler: (event: TerminalClosedEvent) => void,
): Promise<UnlistenFn> {
  return listen<TerminalClosedEvent>("terminal://closed", (event) => {
    handler(event.payload);
  });
}

export function listTransfers(): Promise<TransferRecord[]> {
  return invoke<TransferRecord[]>("list_transfers");
}

export function onTransferProgress(
  handler: (event: TransferProgressEvent) => void,
): Promise<UnlistenFn> {
  return listen<TransferProgressEvent>("transfer://progress", (event) => {
    handler(event.payload);
  });
}

export async function pickKeyFile(): Promise<string | null> {
  const defaultPath = await getSshDir().catch(() => undefined);
  const result = await open({
    multiple: false,
    directory: false,
    title: "Select SSH Private Key",
    defaultPath,
  });
  return typeof result === "string" ? result : null;
}

export async function pickLocalFolder(): Promise<string | null> {
  const result = await open({
    multiple: false,
    directory: true,
    title: "Select Default Local Folder",
  });
  return typeof result === "string" ? result : null;
}

export function setWindowTheme(theme: ThemePreference): Promise<void> {
  return invoke<void>("set_window_theme", { theme });
}

export function listProfiles(): Promise<ConnectionProfile[]> {
  return invoke<ConnectionProfile[]>("list_profiles");
}

export function saveProfile(input: SaveProfileInput): Promise<ConnectionProfile> {
  return invoke<ConnectionProfile>("save_profile", { input });
}

export function connectProfile(
  profileId: string,
  secretOverride: string | null,
): Promise<ConnectOutcome> {
  return invoke<ConnectOutcome>("connect_profile", { profileId, secretOverride });
}

export function deleteProfile(id: string): Promise<void> {
  return invoke<void>("delete_profile", { id });
}

export function touchProfileLastConnected(id: string): Promise<ConnectionProfile> {
  return invoke<ConnectionProfile>("touch_profile_last_connected", { id });
}

export function createLocalDir(path: string): Promise<void> {
  return invoke<void>("create_local_dir", { path });
}

export function renameLocalEntry(from: string, to: string): Promise<void> {
  return invoke<void>("rename_local_entry", { from, to });
}

export function deleteLocalEntry(path: string, isDir: boolean): Promise<void> {
  return invoke<void>("delete_local_entry", { path, isDir });
}

export function deleteLocalEntries(targets: DeleteTarget[]): Promise<void> {
  return invoke<void>("delete_local_entries", { targets });
}

export function createRemoteDir(
  path: string,
  sessionId?: string | null,
): Promise<void> {
  return invoke<void>("create_remote_dir", {
    path,
    sessionId: sessionId ?? null,
  });
}

export function renameRemoteEntry(
  from: string,
  to: string,
  sessionId?: string | null,
): Promise<void> {
  return invoke<void>("rename_remote_entry", {
    from,
    to,
    sessionId: sessionId ?? null,
  });
}

export function deleteRemoteEntry(
  path: string,
  isDir: boolean,
  sessionId?: string | null,
): Promise<void> {
  return invoke<void>("delete_remote_entry", {
    path,
    isDir,
    sessionId: sessionId ?? null,
  });
}

export function deleteRemoteEntries(
  targets: DeleteTarget[],
  sessionId?: string | null,
): Promise<void> {
  return invoke<void>("delete_remote_entries", {
    targets,
    sessionId: sessionId ?? null,
  });
}

export function clearCompletedTransfers(): Promise<TransferRecord[]> {
  return invoke<TransferRecord[]>("clear_completed_transfers");
}

export function getSettings(): Promise<AppSettings> {
  return invoke<AppSettings>("get_settings");
}

export function saveSettings(newSettings: AppSettings): Promise<AppSettings> {
  return invoke<AppSettings>("save_settings", { newSettings });
}

export async function pickEditorExecutable(): Promise<string | null> {
  const result = await open({
    multiple: false,
    directory: false,
    title: "Select Default Editor Executable",
  });
  return typeof result === "string" ? result : null;
}

export function openRemoteFileForEdit(
  remotePath: string,
  sessionId?: string | null,
): Promise<RemoteEditSession> {
  return invoke<RemoteEditSession>("open_remote_file_for_edit", {
    remotePath,
    sessionId: sessionId ?? null,
  });
}

export function saveRemoteEdit(
  editId: string,
  sessionId?: string | null,
): Promise<number> {
  return invoke<number>("save_remote_edit", {
    editId,
    sessionId: sessionId ?? null,
  });
}

export function closeRemoteEdit(editId: string): Promise<void> {
  return invoke<void>("close_remote_edit", { editId });
}

export function listRemoteEdits(): Promise<RemoteEditSession[]> {
  return invoke<RemoteEditSession[]>("list_remote_edits");
}

export function onRemoteEditChanged(
  handler: (event: RemoteEditChangedEvent) => void,
): Promise<UnlistenFn> {
  return listen<RemoteEditChangedEvent>("remote-edit://changed", (event) => {
    handler(event.payload);
  });
}

export function onDeleteProgress(
  handler: (event: DeleteProgressEvent) => void,
): Promise<UnlistenFn> {
  return listen<DeleteProgressEvent>("delete://progress", (event) => {
    handler(event.payload);
  });
}

export function onNativeDragDrop(
  handler: (payload: DragDropEvent) => void,
): Promise<UnlistenFn> {
  return getCurrentWebview().onDragDropEvent((event) => {
    handler(event.payload);
  });
}

export async function onLinuxOsFileDrop(
  handler: (payload: DragDropEvent) => void,
): Promise<UnlistenFn> {
  const unlistenOver = await listen<{ position: { x: number; y: number } }>(
    "os-file-drop://over",
    (event) => {
      handler({
        type: "over",
        position: event.payload.position as DragDropEvent extends { position: infer P }
          ? P
          : never,
      });
    },
  );
  const unlistenDrop = await listen<{
    paths: string[];
    position: { x: number; y: number };
  }>("os-file-drop://drop", (event) => {
    handler({
      type: "drop",
      paths: event.payload.paths,
      position: event.payload.position as DragDropEvent extends { position: infer P }
        ? P
        : never,
    });
  });
  const unlistenLeave = await listen("os-file-drop://leave", () => {
    handler({ type: "leave" });
  });

  return () => {
    unlistenOver();
    unlistenDrop();
    unlistenLeave();
  };
}

export async function readClipboardText(): Promise<string> {
  try {
    return await invoke<string>("read_clipboard_text");
  } catch {
    if (navigator.clipboard?.readText) {
      return await navigator.clipboard.readText();
    }
    return "";
  }
}

export async function writeClipboardText(text: string): Promise<void> {
  try {
    await invoke<void>("write_clipboard_text", { text });
  } catch {
    await navigator.clipboard?.writeText(text);
  }
}

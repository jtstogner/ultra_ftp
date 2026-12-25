import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview, type DragDropEvent } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import type {
  AppSettings,
  ConnectionConfig,
  ConnectionProfile,
  DeleteProgressEvent,
  DeleteTarget,
  FileEntry,
  RemoteEditChangedEvent,
  RemoteEditSession,
  SaveProfileInput,
  SessionInfo,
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

export function connect(config: ConnectionConfig): Promise<SessionInfo> {
  return invoke<SessionInfo>("connect", { config });
}

export function disconnect(): Promise<void> {
  return invoke<void>("disconnect");
}

export function listRemoteDir(path: string): Promise<FileEntry[]> {
  return invoke<FileEntry[]>("list_remote_dir", { path });
}

export function transferFile(request: TransferRequest): Promise<TransferRecord> {
  return invoke<TransferRecord>("transfer_file", { request });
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
): Promise<SessionInfo> {
  return invoke<SessionInfo>("connect_profile", { profileId, secretOverride });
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

export function createRemoteDir(path: string): Promise<void> {
  return invoke<void>("create_remote_dir", { path });
}

export function renameRemoteEntry(from: string, to: string): Promise<void> {
  return invoke<void>("rename_remote_entry", { from, to });
}

export function deleteRemoteEntry(path: string, isDir: boolean): Promise<void> {
  return invoke<void>("delete_remote_entry", { path, isDir });
}

export function deleteRemoteEntries(targets: DeleteTarget[]): Promise<void> {
  return invoke<void>("delete_remote_entries", { targets });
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

export function openRemoteFileForEdit(remotePath: string): Promise<RemoteEditSession> {
  return invoke<RemoteEditSession>("open_remote_file_for_edit", { remotePath });
}

export function saveRemoteEdit(editId: string): Promise<number> {
  return invoke<number>("save_remote_edit", { editId });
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

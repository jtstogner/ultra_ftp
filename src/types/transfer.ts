export type Protocol = "sftp" | "scp";

export type ThemePreference = "system" | "light" | "dark";

export type SavedAuthType = "password" | "privateKey";

export type SecretUpdate =
  | { action: "keep" }
  | { action: "clear" }
  | { action: "set"; secret: string };

export interface ConnectionProfile {
  id: string;
  name: string;
  group: string | null;
  host: string;
  port: number;
  username: string;
  protocol: Protocol;
  authType: SavedAuthType;
  keyPath: string | null;
  defaultRemotePath: string | null;
  defaultLocalPath: string | null;
  strictHostKeyChecking: boolean;
  lastConnectedMs: number | null;
  hasSavedSecret: boolean;
}

export interface SaveProfileInput {
  id: string | null;
  name: string;
  group: string | null;
  host: string;
  port: number;
  username: string;
  protocol: Protocol;
  authType: SavedAuthType;
  keyPath: string | null;
  defaultRemotePath: string | null;
  defaultLocalPath: string | null;
  strictHostKeyChecking: boolean;
  secretUpdate?: SecretUpdate;
}

export interface QuickConnectDraft {
  name?: string;
  protocol: Protocol;
  host: string;
  port: number;
  username: string;
  authType: SavedAuthType;
  keyPath: string;
  initialSecret?: string;
  strictHostKeyChecking?: boolean;
}

export type AuthMethod =
  | { type: "password"; password: string }
  | { type: "privateKey"; keyPath: string; passphrase?: string | null };

export interface ConnectionConfig {
  host: string;
  port: number;
  username: string;
  protocol: Protocol;
  auth: AuthMethod;
  strictHostKeyChecking: boolean;
}

export interface SessionInfo {
  sessionId: string;
  host: string;
  port: number;
  username: string;
  protocol: Protocol;
  initialRemotePath: string;
}

export interface FileEntry {
  name: string;
  path: string;
  isDir: boolean;
  isSymlink: boolean;
  size: number;
  modifiedMs: number | null;
  permissions: string | null;
}

export type TransferDirection = "upload" | "download";

export type TransferStatus =
  | "preparing"
  | "queued"
  | "inProgress"
  | "completed"
  | "failed";

export interface TransferRequest {
  id?: string;
  direction: TransferDirection;
  localPath: string;
  remotePath: string;
  isDir?: boolean;
}

export interface TransferRecord {
  id: string;
  direction: TransferDirection;
  protocol: Protocol;
  localPath: string;
  remotePath: string;
  isDir: boolean;
  totalBytes: number;
  transferredBytes: number;
  filesTotal: number | null;
  filesCompleted: number | null;
  currentFile: string | null;
  status: TransferStatus;
  error: string | null;
}

export interface TransferProgressEvent {
  id: string;
  isDir: boolean;
  transferredBytes: number;
  totalBytes: number;
  filesTotal: number | null;
  filesCompleted: number | null;
  currentFile: string | null;
  status: TransferStatus;
  error: string | null;
}

export interface AppSettings {
  defaultEditor: string | null;
  maxConcurrentTransfers: number;
}

export interface RemoteEditSession {
  editId: string;
  remotePath: string;
  localTempPath: string;
  fileName: string;
  sessionId: string;
}

export interface RemoteEditChangedEvent {
  editId: string;
  remotePath: string;
  localTempPath: string;
  fileName: string;
  sessionId: string;
  size: number;
}

export interface DeleteTarget {
  path: string;
  isDir: boolean;
}

export type DeletePhase = "scanning" | "deleting" | "completed" | "failed";

export interface DeleteProgressEvent {
  id: string;
  side: "local" | "remote";
  targetPath: string;
  phase: DeletePhase;
  deletedItems: number;
  totalItems: number;
  currentPath: string | null;
  error: string | null;
}

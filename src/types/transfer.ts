export type Protocol = "sftp" | "scp" | "ssh" | "ftp" | "ftps";

export type ThemePreference = "system" | "light" | "dark";

export type SavedAuthType = "password" | "privateKey" | "agent";

export type ConflictPolicy =
  | "ask"
  | "overwrite"
  | "skip"
  | "overwriteNewerOrDifferent"
  | "resume";

export type HostKeyStatus = "unknown" | "changed";

export interface HostKeyPromptInfo {
  host: string;
  port: number;
  algorithm: string;
  fingerprint: string;
  keyBase64: string;
  status: HostKeyStatus;
  knownHostsLine: string;
  changedLine?: number | null;
}

export interface ImportedSshHost {
  alias: string;
  host: string;
  port: number;
  username: string | null;
  keyPath: string | null;
  proxyJump: string | null;
}

export type PreviewKind = "text" | "image" | "binary";

export interface FilePreview {
  kind: PreviewKind;
  mimeType: string;
  content: string;
  totalSize: number;
  truncated: boolean;
}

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
  proxyJump?: string | null;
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
  proxyJump?: string | null;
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
  proxyJump?: string;
  initialSecret?: string;
  strictHostKeyChecking?: boolean;
}

export type AuthMethod =
  | { type: "password"; password: string }
  | { type: "privateKey"; keyPath: string; passphrase?: string | null }
  | { type: "agent" };

export interface ConnectionConfig {
  host: string;
  port: number;
  username: string;
  protocol: Protocol;
  auth: AuthMethod;
  proxyJump?: string | null;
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

export type ConnectOutcome =
  | { status: "connected"; session: SessionInfo }
  | { status: "hostKeyPrompt"; prompt: HostKeyPromptInfo };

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
  | "failed"
  | "cancelled"
  | "skipped";

export interface TransferRequest {
  id?: string;
  direction: TransferDirection;
  localPath: string;
  remotePath: string;
  isDir?: boolean;
  sessionId?: string | null;
  conflictPolicy?: ConflictPolicy | null;
  offset?: number | null;
}

export interface TransferRecord {
  id: string;
  direction: TransferDirection;
  protocol: Protocol;
  localPath: string;
  remotePath: string;
  isDir: boolean;
  sessionId: string | null;
  totalBytes: number;
  transferredBytes: number;
  speedBytesPerSec: number;
  etaSecs: number | null;
  canResume: boolean;
  filesTotal: number | null;
  filesCompleted: number | null;
  currentFile: string | null;
  status: TransferStatus;
  error: string | null;
}

export interface TransferProgressEvent {
  id: string;
  sessionId: string | null;
  isDir: boolean;
  transferredBytes: number;
  totalBytes: number;
  speedBytesPerSec: number;
  etaSecs: number | null;
  canResume: boolean;
  filesTotal: number | null;
  filesCompleted: number | null;
  currentFile: string | null;
  status: TransferStatus;
  error: string | null;
}

export interface AppSettings {
  defaultEditor: string | null;
  maxConcurrentTransfers: number;
  defaultConflictPolicy: ConflictPolicy;
  soundEnabled: boolean;
}

export interface TerminalDataEvent {
  terminalId: string;
  seq: number;
  data: string;
}

export interface TerminalSnapshot {
  terminalId: string;
  data: string;
  lastSeq: number;
  closed: boolean;
}

export interface TerminalClosedEvent {
  terminalId: string;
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

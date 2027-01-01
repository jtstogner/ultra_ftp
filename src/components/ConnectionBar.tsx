import { memo, useEffect, useState, type FormEvent } from "react";
import {
  ArrowLeftRight,
  BookmarkPlus,
  FolderKey,
  GitCompareArrows,
  KeyRound,
  Loader2,
  Lock,
  Plug,
  Server,
  Settings,
  ShieldCheck,
  Terminal as TerminalIcon,
  Unplug,
  X,
} from "lucide-react";
import { pickKeyFile } from "../api/tauri";
import type {
  ConnectionConfig,
  Protocol,
  QuickConnectDraft,
  SavedAuthType,
  SessionInfo,
  ThemePreference,
} from "../types/transfer";
import { ThemeToggle } from "./ThemeToggle";

interface ConnectionBarProps {
  session: SessionInfo | null;
  connecting: boolean;
  error: string | null;
  theme: ThemePreference;
  profileCount: number;
  activeProfileName: string | null;
  selectedDraft: QuickConnectDraft | null;
  terminalOpen: boolean;
  compareActive: boolean;
  onThemeChange: (theme: ThemePreference) => void;
  onOpenManager: () => void;
  onOpenSettings: () => void;
  onOpenSync: () => void;
  onToggleTerminal: () => void;
  onSaveCurrentAsProfile: (draft: QuickConnectDraft) => void;
  onDismissError: () => void;
  onConnect: (config: ConnectionConfig) => Promise<void>;
  onDisconnect: () => Promise<void>;
}

export const ConnectionBar = memo(function ConnectionBar({
  session,
  connecting,
  error,
  theme,
  profileCount,
  activeProfileName,
  selectedDraft,
  terminalOpen,
  compareActive,
  onThemeChange,
  onOpenManager,
  onOpenSettings,
  onOpenSync,
  onToggleTerminal,
  onSaveCurrentAsProfile,
  onDismissError,
  onConnect,
  onDisconnect,
}: ConnectionBarProps) {
  const [protocol, setProtocol] = useState<Protocol>("sftp");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("22");
  const [username, setUsername] = useState("");
  const [authMode, setAuthMode] = useState<SavedAuthType>("password");
  const [password, setPassword] = useState("");
  const [keyPath, setKeyPath] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [proxyJump, setProxyJump] = useState("");

  useEffect(() => {
    if (!selectedDraft) return;
    setProtocol(selectedDraft.protocol);
    setHost(selectedDraft.host);
    setPort(String(selectedDraft.port || 22));
    setUsername(selectedDraft.username);
    setAuthMode(selectedDraft.authType);
    setKeyPath(selectedDraft.keyPath);
    setProxyJump(selectedDraft.proxyJump ?? "");
    setPassword("");
    setPassphrase("");
  }, [selectedDraft]);

  const isConnected = session !== null;
  const isFtpProtocol = protocol === "ftp" || protocol === "ftps";
  const isFtpSession = session?.protocol === "ftp" || session?.protocol === "ftps";

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (isConnected) {
      await onDisconnect();
      return;
    }

    const parsedPort = Number.parseInt(port, 10);
    const defaultPort = isFtpProtocol ? 21 : 22;
    const trimmedProxy = proxyJump.trim();
    const resolvedUsername =
      isFtpProtocol ? username.trim() || "anonymous" : username.trim();
    const config: ConnectionConfig = {
      host: host.trim(),
      port: Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : defaultPort,
      username: resolvedUsername,
      protocol,
      auth:
        isFtpProtocol || authMode === "password"
          ? { type: "password", password }
          : authMode === "agent"
            ? { type: "agent" }
            : {
                type: "privateKey",
                keyPath: keyPath.trim(),
                passphrase: passphrase.length > 0 ? passphrase : null,
              },
      proxyJump: isFtpProtocol ? null : trimmedProxy.length > 0 ? trimmedProxy : null,
      strictHostKeyChecking: false,
    };

    await onConnect(config);
  }

  async function handleBrowseKey() {
    const selected = await pickKeyFile();
    if (selected) {
      setKeyPath(selected);
    }
  }

  function handleSaveBookmark() {
    const parsedPort = Number.parseInt(port, 10);
    const trimmedProxy = proxyJump.trim();
    onSaveCurrentAsProfile({
      protocol,
      host: host.trim(),
      port: Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 22,
      username: username.trim(),
      authType: authMode,
      keyPath: keyPath.trim(),
      proxyJump: trimmedProxy.length > 0 ? trimmedProxy : undefined,
      initialSecret:
        authMode === "password"
          ? password
          : authMode === "privateKey"
            ? passphrase
            : "",
    });
  }

  return (
    <header className="border-b border-zinc-200 bg-white select-none dark:border-zinc-800 dark:bg-zinc-900">
      <form
        onSubmit={handleSubmit}
        className="flex flex-nowrap items-center gap-1.5 overflow-hidden px-2.5 py-2 xl:gap-2 xl:px-3"
      >
        {/* App brand */}
        <div
          title="UltraFTP"
          className="flex shrink-0 items-center gap-2 border-r border-zinc-200 pr-2 xl:pr-2.5 dark:border-zinc-800"
        >
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-gradient-to-br from-blue-500 to-indigo-600 text-white shadow-sm">
            <ArrowLeftRight className="h-4 w-4" />
          </div>
          <span className="hidden text-sm font-semibold tracking-tight text-zinc-900 xl:inline dark:text-zinc-100">
            UltraFTP
          </span>
        </div>

        {/* Connection Manager button */}
        <button
          type="button"
          onClick={onOpenManager}
          title="Open Connection Manager"
          aria-label="Open Connection Manager"
          className="flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-zinc-300 bg-zinc-50 px-2 text-xs font-medium text-zinc-700 transition hover:bg-zinc-100 xl:px-2.5 dark:border-zinc-700 dark:bg-zinc-800/80 dark:text-zinc-200 dark:hover:bg-zinc-700"
        >
          <Server className="h-3.5 w-3.5 shrink-0 text-blue-600 dark:text-blue-400" />
          <span className="hidden lg:inline">Sites</span>
          <span className="rounded-full bg-zinc-200 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-zinc-700 dark:bg-zinc-950 dark:text-zinc-300">
            {profileCount}
          </span>
        </button>

        {/* Flexible Quick Connect controls */}
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {/* Protocol */}
          <select
            value={protocol}
            onChange={(e) => {
              const next = e.target.value as Protocol;
              const nextIsFtp = next === "ftp" || next === "ftps";
              setProtocol(next);
              if (nextIsFtp && !isFtpProtocol) {
                if (port === "22") setPort("21");
                setAuthMode("password");
              } else if (!nextIsFtp && isFtpProtocol && (port === "21" || port === "990")) {
                setPort("22");
              }
            }}
            disabled={isConnected || connecting}
            aria-label="Protocol"
            className="h-8 shrink-0 rounded-md border border-zinc-300 bg-zinc-50 px-1.5 text-xs font-medium text-zinc-900 focus:border-blue-500 focus:outline-none disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
          >
            <option value="sftp">SFTP</option>
            <option value="scp">SCP</option>
            <option value="ssh">SSH</option>
            <option value="ftp">FTP</option>
            <option value="ftps">FTPS</option>
          </select>

          {/* Host */}
          <input
            type="text"
            value={host}
            onChange={(e) => setHost(e.target.value)}
            disabled={isConnected || connecting}
            placeholder="host.example.com"
            aria-label="Host"
            required
            className="h-8 min-w-[96px] max-w-[240px] flex-[2_1_150px] rounded-md border border-zinc-300 bg-zinc-50 px-2.5 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-blue-500 focus:outline-none disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:placeholder:text-zinc-500"
          />

          {/* Port */}
          <input
            type="number"
            min={1}
            max={65535}
            value={port}
            onChange={(e) => setPort(e.target.value)}
            disabled={isConnected || connecting}
            aria-label="Port"
            className="h-8 w-[52px] shrink-0 rounded-md border border-zinc-300 bg-zinc-50 px-1.5 text-center text-xs text-zinc-900 [appearance:textfield] focus:border-blue-500 focus:outline-none disabled:opacity-50 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
          />

          {/* Username */}
          <input
            type="text"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            disabled={isConnected || connecting}
            placeholder={isFtpProtocol ? "user (or anon)" : "username"}
            aria-label="Username"
            required={!isFtpProtocol}
            className="h-8 min-w-[70px] max-w-[140px] flex-[1_1_96px] rounded-md border border-zinc-300 bg-zinc-50 px-2.5 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-blue-500 focus:outline-none disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:placeholder:text-zinc-500"
          />

          {/* Auth mode toggle */}
          <div
            role="group"
            aria-label="Authentication method"
            className="flex h-8 shrink-0 rounded-md border border-zinc-300 bg-zinc-100 p-0.5 dark:border-zinc-700 dark:bg-zinc-950"
          >
            <button
              type="button"
              disabled={isConnected || connecting}
              onClick={() => setAuthMode("password")}
              title="Password authentication"
              aria-label="Password authentication"
              aria-pressed={authMode === "password"}
              className={`flex items-center gap-1 rounded px-1.5 text-[11px] font-medium transition 2xl:px-2 ${
                authMode === "password"
                  ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-800 dark:text-zinc-100"
                  : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
              } disabled:opacity-50`}
            >
              <Lock className="h-3 w-3 shrink-0" />
              <span className="hidden 2xl:inline">Password</span>
            </button>
            <button
              type="button"
              disabled={isConnected || connecting || isFtpProtocol}
              onClick={() => setAuthMode("privateKey")}
              title={
                isFtpProtocol
                  ? "FTP/FTPS uses password or anonymous login"
                  : "SSH private key authentication"
              }
              aria-label="SSH private key authentication"
              aria-pressed={authMode === "privateKey"}
              className={`flex items-center gap-1 rounded px-1.5 text-[11px] font-medium transition 2xl:px-2 ${
                authMode === "privateKey"
                  ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-800 dark:text-zinc-100"
                  : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
              } disabled:opacity-50`}
            >
              <KeyRound className="h-3 w-3 shrink-0" />
              <span className="hidden 2xl:inline">Key</span>
            </button>
            <button
              type="button"
              disabled={isConnected || connecting || isFtpProtocol}
              onClick={() => setAuthMode("agent")}
              title={
                isFtpProtocol
                  ? "FTP/FTPS uses password or anonymous login"
                  : "Authenticate via SSH Agent (SSH_AUTH_SOCK / Windows OpenSSH Agent)"
              }
              aria-label="SSH Agent authentication"
              aria-pressed={authMode === "agent"}
              className={`flex items-center gap-1 rounded px-1.5 text-[11px] font-medium transition 2xl:px-2 ${
                authMode === "agent"
                  ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-800 dark:text-zinc-100"
                  : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
              } disabled:opacity-50`}
            >
              <ShieldCheck className="h-3 w-3 shrink-0" />
              <span className="hidden 2xl:inline">Agent</span>
            </button>
          </div>

          {/* Auth inputs */}
          {authMode === "password" ? (
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={isConnected || connecting}
              placeholder="password"
              aria-label="Password"
              className="h-8 min-w-[76px] max-w-[160px] flex-[1_1_110px] rounded-md border border-zinc-300 bg-zinc-50 px-2.5 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-blue-500 focus:outline-none disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:placeholder:text-zinc-500"
            />
          ) : authMode === "agent" ? (
            <span
              title={
                proxyJump.trim()
                  ? `ProxyJump: ${proxyJump.trim()}`
                  : "Uses system SSH agent credentials"
              }
              className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-zinc-300 bg-zinc-50 px-2 text-[11px] text-zinc-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-400"
            >
              <ShieldCheck className="h-3 w-3 shrink-0 text-blue-500" />
              <span className="hidden xl:inline">SSH Agent</span>
              <span className="hidden lg:inline xl:hidden">Agent</span>
            </span>
          ) : (
            <div className="flex min-w-0 max-w-[300px] flex-[2_1_190px] items-center gap-1">
              <input
                type="text"
                value={keyPath}
                onChange={(e) => setKeyPath(e.target.value)}
                disabled={isConnected || connecting}
                placeholder="~/.ssh/id_ed25519"
                aria-label="SSH private key path"
                required
                className="h-8 min-w-[80px] flex-[1.4_1_110px] rounded-md border border-zinc-300 bg-zinc-50 px-2.5 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-blue-500 focus:outline-none disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:placeholder:text-zinc-500"
              />
              <button
                type="button"
                disabled={isConnected || connecting}
                onClick={handleBrowseKey}
                title="Browse for private key"
                aria-label="Browse for private key"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-zinc-300 bg-zinc-50 text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
              >
                <FolderKey className="h-3.5 w-3.5" />
              </button>
              <input
                type="password"
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
                disabled={isConnected || connecting}
                placeholder="passphrase"
                aria-label="SSH key passphrase"
                className="h-8 min-w-[64px] flex-[1_1_80px] rounded-md border border-zinc-300 bg-zinc-50 px-2.5 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-blue-500 focus:outline-none disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:placeholder:text-zinc-500"
              />
            </div>
          )}

          {/* Connect / Disconnect */}
          <button
            type="submit"
            disabled={connecting}
            title={
              connecting
                ? "Connecting..."
                : isConnected
                  ? "Disconnect"
                  : "Connect"
            }
            aria-label={
              connecting
                ? "Connecting"
                : isConnected
                  ? "Disconnect"
                  : "Connect"
            }
            className={`flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium text-white transition disabled:opacity-60 ${
              isConnected
                ? "bg-rose-600 hover:bg-rose-500"
                : "bg-blue-600 hover:bg-blue-500"
            }`}
          >
            {connecting ? (
              <>
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                <span className="hidden min-[1060px]:inline">Connecting...</span>
              </>
            ) : isConnected ? (
              <>
                <Unplug className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden min-[1060px]:inline">Disconnect</span>
              </>
            ) : (
              <>
                <Plug className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden min-[1060px]:inline">Connect</span>
              </>
            )}
          </button>

          {/* Save current connection to Connection Manager */}
          <button
            type="button"
            onClick={handleSaveBookmark}
            disabled={host.trim().length === 0}
            title="Save current connection to Connection Manager"
            aria-label="Save current connection"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-zinc-300 bg-zinc-50 text-zinc-600 transition hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40 dark:border-zinc-700 dark:bg-zinc-800/80 dark:text-zinc-300 dark:hover:bg-zinc-700 dark:hover:text-zinc-100"
          >
            <BookmarkPlus className="h-4 w-4" />
          </button>
        </div>

        {/* Right group: tools + status pill + theme toggle + settings */}
        <div className="ml-auto flex shrink-0 items-center gap-1.5 border-l border-zinc-200 pl-2 text-[11px] xl:gap-2 dark:border-zinc-800">
          {isConnected && (
            <>
              <button
                type="button"
                onClick={onOpenSync}
                title="Compare & Synchronize Directories"
                aria-label="Compare and Sync"
                className={`flex h-8 shrink-0 items-center gap-1.5 rounded-md border px-2 text-xs font-medium transition 2xl:px-2.5 ${
                  compareActive
                    ? "border-blue-500/40 bg-blue-50 text-blue-700 hover:bg-blue-100 dark:border-blue-400/40 dark:bg-blue-500/15 dark:text-blue-300 dark:hover:bg-blue-500/25"
                    : "border-zinc-300 bg-zinc-50 text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800/80 dark:text-zinc-200 dark:hover:bg-zinc-700"
                }`}
              >
                <GitCompareArrows className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden 2xl:inline">Sync</span>
              </button>
              {!isFtpSession && (
                <button
                  type="button"
                  onClick={onToggleTerminal}
                  title={
                    terminalOpen
                      ? "Hide SSH Terminal (Ctrl+` / ⌘`)"
                      : "Open SSH Terminal (Ctrl+` / ⌘`)"
                  }
                  aria-label="Toggle SSH Terminal"
                  aria-pressed={terminalOpen}
                  className={`flex h-8 shrink-0 items-center gap-1.5 rounded-md border px-2 text-xs font-medium transition xl:px-2.5 ${
                    terminalOpen
                      ? "border-blue-500/40 bg-blue-50 text-blue-700 hover:bg-blue-100 dark:border-blue-400/40 dark:bg-blue-500/15 dark:text-blue-300 dark:hover:bg-blue-500/25"
                      : "border-zinc-300 bg-zinc-50 text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800/80 dark:text-zinc-200 dark:hover:bg-zinc-700"
                  }`}
                >
                  <TerminalIcon className="h-3.5 w-3.5 shrink-0" />
                  <span className="hidden xl:inline">Terminal</span>
                </button>
              )}
            </>
          )}
          {isConnected ? (
            <span className="hidden max-w-[200px] items-center gap-1.5 truncate rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-emerald-700 2xl:inline-flex dark:text-emerald-300">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500 dark:bg-emerald-400" />
              <span className="truncate">
                {activeProfileName
                  ? `${activeProfileName} (${session.protocol.toUpperCase()})`
                  : `${session.protocol.toUpperCase()} · ${session.username}@${session.host}:${session.port}`}
              </span>
            </span>
          ) : (
            <span className="hidden items-center gap-1.5 rounded-full border border-zinc-300 bg-zinc-100 px-2.5 py-0.5 text-zinc-500 2xl:inline-flex dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-400">
              <span className="h-1.5 w-1.5 rounded-full bg-zinc-400 dark:bg-zinc-600" />
              Disconnected
            </span>
          )}
          <ThemeToggle theme={theme} onChange={onThemeChange} />
          <button
            type="button"
            onClick={onOpenSettings}
            title="Settings"
            aria-label="Settings"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-zinc-300 bg-zinc-50 text-zinc-600 transition hover:bg-zinc-100 hover:text-zinc-900 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <Settings className="h-3.5 w-3.5" />
          </button>
        </div>
      </form>

      {/* Dismissible error banner */}
      {error && (
        <div className="flex items-center justify-between gap-3 border-t border-rose-300 bg-rose-50 px-3 py-1.5 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-950/60 dark:text-rose-200">
          <span className="truncate">{error}</span>
          <button
            type="button"
            onClick={onDismissError}
            className="rounded p-0.5 text-rose-600 hover:bg-rose-100 hover:text-rose-900 dark:text-rose-300 dark:hover:bg-rose-900/60 dark:hover:text-white"
            aria-label="Dismiss error"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </header>
  );
});

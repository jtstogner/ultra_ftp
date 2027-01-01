import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  Copy,
  FileDown,
  FolderKey,
  FolderOpen,
  KeyRound,
  Loader2,
  Lock,
  Plug,
  Plus,
  Save,
  Search,
  Server,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { importSshConfig, pickKeyFile, pickLocalFolder } from "../api/tauri";
import type {
  ConnectionProfile,
  ImportedSshHost,
  Protocol,
  QuickConnectDraft,
  SavedAuthType,
  SaveProfileInput,
  SecretUpdate,
} from "../types/transfer";

interface ConnectionManagerProps {
  isOpen: boolean;
  profiles: ConnectionProfile[];
  activeProfileId: string | null;
  initialDraft: QuickConnectDraft | null;
  connecting: boolean;
  onClose: () => void;
  onSave: (input: SaveProfileInput) => Promise<ConnectionProfile>;
  onDelete: (id: string) => Promise<void>;
  onConnectProfile: (
    profile: ConnectionProfile,
    secretOverride: string | null,
  ) => Promise<void>;
}

interface FormState {
  id: string | null;
  name: string;
  group: string;
  host: string;
  port: string;
  username: string;
  protocol: Protocol;
  authType: SavedAuthType;
  keyPath: string;
  proxyJump: string;
  defaultRemotePath: string;
  defaultLocalPath: string;
  strictHostKeyChecking: boolean;
  hasSavedSecret: boolean;
}

const EMPTY_FORM: FormState = {
  id: null,
  name: "",
  group: "",
  host: "",
  port: "22",
  username: "",
  protocol: "sftp",
  authType: "privateKey",
  keyPath: "",
  proxyJump: "",
  defaultRemotePath: "",
  defaultLocalPath: "",
  strictHostKeyChecking: false,
  hasSavedSecret: false,
};

function profileToForm(profile: ConnectionProfile): FormState {
  return {
    id: profile.id,
    name: profile.name,
    group: profile.group ?? "",
    host: profile.host,
    port: String(profile.port),
    username: profile.username,
    protocol: profile.protocol,
    authType: profile.authType,
    keyPath: profile.keyPath ?? "",
    proxyJump: profile.proxyJump ?? "",
    defaultRemotePath: profile.defaultRemotePath ?? "",
    defaultLocalPath: profile.defaultLocalPath ?? "",
    strictHostKeyChecking: profile.strictHostKeyChecking,
    hasSavedSecret: profile.hasSavedSecret,
  };
}

function draftToForm(draft: QuickConnectDraft): FormState {
  return {
    ...EMPTY_FORM,
    name: draft.name ?? (draft.host ? draft.host : ""),
    host: draft.host,
    port: String(draft.port || 22),
    username: draft.username,
    protocol: draft.protocol,
    authType: draft.authType,
    keyPath: draft.keyPath,
    proxyJump: draft.proxyJump ?? "",
    strictHostKeyChecking: draft.strictHostKeyChecking ?? false,
    hasSavedSecret: false,
  };
}

function formatLastConnected(ms: number | null): string {
  if (!ms) return "Never connected";
  const diffSec = Math.floor((Date.now() - ms) / 1000);
  if (diffSec < 60) return "Just now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return new Date(ms).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function formToInput(form: FormState, secretUpdate: SecretUpdate): SaveProfileInput {
  const parsedPort = Number.parseInt(form.port, 10);
  return {
    id: form.id,
    name: form.name.trim(),
    group: form.group.trim() || null,
    host: form.host.trim(),
    port:
      Number.isFinite(parsedPort) && parsedPort > 0 && parsedPort <= 65535
        ? parsedPort
        : 22,
    username: form.username.trim(),
    protocol: form.protocol,
    authType: form.authType,
    keyPath: form.keyPath.trim() || null,
    proxyJump: form.proxyJump.trim() || null,
    defaultRemotePath: form.defaultRemotePath.trim() || null,
    defaultLocalPath: form.defaultLocalPath.trim() || null,
    strictHostKeyChecking: form.strictHostKeyChecking,
    secretUpdate,
  };
}

export function ConnectionManager({
  isOpen,
  profiles,
  activeProfileId,
  initialDraft,
  connecting,
  onClose,
  onSave,
  onDelete,
  onConnectProfile,
}: ConnectionManagerProps) {
  const [search, setSearch] = useState("");
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [sessionSecret, setSessionSecret] = useState("");
  const [saveSecret, setSaveSecret] = useState(true);
  const [clearSavedSecret, setClearSavedSecret] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importLoading, setImportLoading] = useState(false);
  const [importedHosts, setImportedHosts] = useState<ImportedSshHost[]>([]);
  const [importError, setImportError] = useState<string | null>(null);
  const secretInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    setConfirmDelete(false);
    setSaveSecret(true);
    setClearSavedSecret(false);
    setImportOpen(false);
    setImportError(null);

    if (initialDraft) {
      setForm(draftToForm(initialDraft));
      setSessionSecret(initialDraft.initialSecret ?? "");
    } else if (activeProfileId) {
      const active = profiles.find((p) => p.id === activeProfileId);
      setForm(active ? profileToForm(active) : EMPTY_FORM);
      setSessionSecret("");
    } else if (profiles.length > 0) {
      setForm(profileToForm(profiles[0]));
      setSessionSecret("");
    } else {
      setForm(EMPTY_FORM);
      setSessionSecret("");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, initialDraft]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, onClose]);

  const filteredProfiles = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return profiles;
    return profiles.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.host.toLowerCase().includes(q) ||
        p.username.toLowerCase().includes(q) ||
        (p.group ?? "").toLowerCase().includes(q),
    );
  }, [profiles, search]);

  if (!isOpen) return null;

  const showingSavedBadge = form.hasSavedSecret && !clearSavedSecret;

  function selectProfile(profile: ConnectionProfile) {
    setForm(profileToForm(profile));
    setSessionSecret("");
    setSaveSecret(true);
    setClearSavedSecret(false);
    setConfirmDelete(false);
    setError(null);
  }

  function handleNew() {
    setForm(EMPTY_FORM);
    setSessionSecret("");
    setSaveSecret(true);
    setClearSavedSecret(false);
    setConfirmDelete(false);
    setError(null);
  }

  function handleDuplicate() {
    setForm((prev) => ({
      ...prev,
      id: null,
      name: prev.name ? `${prev.name} (Copy)` : "New Copy",
      hasSavedSecret: false,
    }));
    setSessionSecret("");
    setClearSavedSecret(false);
    setConfirmDelete(false);
    setError(null);
  }

  async function handleBrowseKey() {
    const selected = await pickKeyFile();
    if (selected) {
      setForm((prev) => ({ ...prev, keyPath: selected }));
    }
  }

  async function handleBrowseLocalFolder() {
    const selected = await pickLocalFolder();
    if (selected) {
      setForm((prev) => ({ ...prev, defaultLocalPath: selected }));
    }
  }

  async function handleOpenImportSshConfig() {
    if (importOpen) {
      setImportOpen(false);
      return;
    }
    setImportOpen(true);
    setImportLoading(true);
    setImportError(null);
    try {
      const hosts = await importSshConfig();
      setImportedHosts(hosts);
    } catch (err) {
      setImportError(String(err));
      setImportedHosts([]);
    } finally {
      setImportLoading(false);
    }
  }

  function handleImportHost(host: ImportedSshHost) {
    setForm({
      ...EMPTY_FORM,
      name: host.alias,
      group: "SSH Config",
      host: host.host,
      port: String(host.port || 22),
      username: host.username ?? "",
      protocol: "sftp",
      authType: host.keyPath ? "privateKey" : "agent",
      keyPath: host.keyPath ?? "",
      proxyJump: host.proxyJump ?? "",
    });
    setSessionSecret("");
    setSaveSecret(true);
    setClearSavedSecret(false);
    setConfirmDelete(false);
    setError(null);
    setImportOpen(false);
  }

  function computeSecretUpdate(): SecretUpdate {
    if (sessionSecret.length > 0 && saveSecret) {
      return { action: "set", secret: sessionSecret };
    }
    if (clearSavedSecret || (form.hasSavedSecret && !saveSecret)) {
      return { action: "clear" };
    }
    return { action: "keep" };
  }

  async function handleSave(e?: FormEvent): Promise<ConnectionProfile | null> {
    e?.preventDefault();
    setError(null);
    setSaving(true);
    try {
      const secretUpdate = computeSecretUpdate();
      const saved = await onSave(formToInput(form, secretUpdate));
      setForm(profileToForm(saved));
      if (secretUpdate.action === "set" || secretUpdate.action === "clear") {
        setSessionSecret("");
      }
      setClearSavedSecret(false);
      return saved;
    } catch (err) {
      setError(String(err));
      return null;
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (!form.id) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setDeleting(true);
    setError(null);
    try {
      const deletedId = form.id;
      await onDelete(deletedId);
      const next = profiles.find((p) => p.id !== deletedId);
      setForm(next ? profileToForm(next) : EMPTY_FORM);
      setSessionSecret("");
      setClearSavedSecret(false);
      setConfirmDelete(false);
    } catch (err) {
      setError(String(err));
    } finally {
      setDeleting(false);
    }
  }

  async function handleConnectClick() {
    setError(null);
    if (
      form.protocol !== "ftp" &&
      form.protocol !== "ftps" &&
      form.authType === "password" &&
      sessionSecret.length === 0 &&
      (!form.hasSavedSecret || clearSavedSecret)
    ) {
      setError("Enter a password below to connect.");
      secretInputRef.current?.focus();
      return;
    }

    const oneTimeSecret =
      saveSecret ? null : sessionSecret.length > 0 ? sessionSecret : null;

    const saved = await handleSave();
    if (!saved) return;

    try {
      await onConnectProfile(saved, oneTimeSecret);
    } catch (err) {
      setError(String(err));
    }
  }

  const inputClass =
    "h-8 w-full rounded-md border border-zinc-300 bg-white px-2.5 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-blue-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:placeholder:text-zinc-500";
  const labelClass = "mb-1 block text-[11px] font-medium text-zinc-600 dark:text-zinc-400";

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Connection Manager"
        className="flex h-[620px] max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-zinc-900"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-3 select-none dark:border-zinc-800">
          <div className="flex items-center gap-2.5">
            <div className="flex h-7 w-7 items-center justify-center rounded-md bg-blue-600/10 text-blue-600 dark:bg-blue-500/15 dark:text-blue-400">
              <Server className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                Connection Manager
              </h2>
            </div>
            <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-[11px] font-medium text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
              {profiles.length} saved
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Connection Manager"
            className="rounded-md p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Content split */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* Sidebar */}
          <aside className="flex w-72 shrink-0 flex-col border-r border-zinc-200 bg-zinc-50/70 dark:border-zinc-800 dark:bg-zinc-950/60">
            <div className="flex flex-col gap-2 border-b border-zinc-200 p-2.5 dark:border-zinc-800">
              <div className="relative">
                <Search className="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-zinc-400" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search connections..."
                  className="h-7.5 w-full rounded-md border border-zinc-300 bg-white pr-2.5 pl-8 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-blue-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100 dark:placeholder:text-zinc-500"
                />
              </div>
              <div className="flex gap-1.5">
                <button
                  type="button"
                  onClick={handleNew}
                  className="flex h-7.5 flex-1 items-center justify-center gap-1.5 rounded-md border border-zinc-300 bg-white px-2 text-xs font-medium text-zinc-800 transition hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
                >
                  <Plus className="h-3.5 w-3.5" />
                  New
                </button>
                <button
                  type="button"
                  onClick={handleOpenImportSshConfig}
                  title="Import hosts from ~/.ssh/config"
                  className={`flex h-7.5 items-center justify-center gap-1 rounded-md border px-2 text-[11px] font-medium transition ${
                    importOpen
                      ? "border-blue-500/50 bg-blue-50 text-blue-700 dark:border-blue-400/50 dark:bg-blue-500/15 dark:text-blue-300"
                      : "border-zinc-300 bg-white text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"
                  }`}
                >
                  <FileDown className="h-3.5 w-3.5" />
                  SSH Config
                </button>
              </div>
              {importOpen && (
                <div className="rounded-lg border border-blue-200 bg-blue-50/70 p-2 dark:border-blue-900/60 dark:bg-blue-950/30">
                  <div className="mb-1.5 flex items-center justify-between text-[10px] font-semibold uppercase tracking-wide text-blue-700 dark:text-blue-300">
                    <span>Import from ~/.ssh/config</span>
                    <button
                      type="button"
                      onClick={() => setImportOpen(false)}
                      className="rounded p-0.5 hover:bg-blue-100 dark:hover:bg-blue-900/50"
                      aria-label="Close SSH config import"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                  {importLoading ? (
                    <div className="flex items-center gap-1.5 py-2 text-[11px] text-zinc-500 dark:text-zinc-400">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      Reading SSH config…
                    </div>
                  ) : importError ? (
                    <div className="py-1 text-[11px] text-rose-600 dark:text-rose-400">
                      {importError}
                    </div>
                  ) : importedHosts.length === 0 ? (
                    <div className="py-1 text-[11px] text-zinc-500 dark:text-zinc-400">
                      No host entries found in ~/.ssh/config.
                    </div>
                  ) : (
                    <div className="max-h-40 space-y-1 overflow-y-auto">
                      {importedHosts.map((host) => (
                        <button
                          key={`${host.alias}-${host.host}-${host.port}`}
                          type="button"
                          onClick={() => handleImportHost(host)}
                          className="w-full rounded border border-zinc-200 bg-white px-2 py-1.5 text-left transition hover:border-blue-400 hover:bg-blue-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:border-blue-500/60 dark:hover:bg-zinc-800"
                        >
                          <div className="truncate text-[11px] font-semibold text-zinc-900 dark:text-zinc-100">
                            {host.alias}
                          </div>
                          <div className="truncate font-mono text-[10px] text-zinc-500 dark:text-zinc-400">
                            {host.username ? `${host.username}@` : ""}
                            {host.host}:{host.port}
                            {host.proxyJump ? ` via ${host.proxyJump}` : ""}
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
              {filteredProfiles.length === 0 ? (
                <div className="px-3 py-8 text-center text-xs text-zinc-500 dark:text-zinc-400">
                  {profiles.length === 0
                    ? "No saved connections yet."
                    : "No matches found."}
                </div>
              ) : (
                <div className="space-y-1">
                  {filteredProfiles.map((profile) => {
                    const isSelected = form.id === profile.id;
                    const isActive = activeProfileId === profile.id;
                    return (
                      <button
                        key={profile.id}
                        type="button"
                        onClick={() => selectProfile(profile)}
                        className={`w-full rounded-lg px-2.5 py-2 text-left transition-colors ${
                          isSelected
                            ? "bg-blue-600/12 text-zinc-900 ring-1 ring-blue-500/30 dark:bg-blue-500/15 dark:text-zinc-100"
                            : "text-zinc-700 hover:bg-zinc-200/60 dark:text-zinc-300 dark:hover:bg-zinc-900"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span
                              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                isActive
                                  ? "bg-emerald-500"
                                  : "bg-zinc-300 dark:bg-zinc-700"
                              }`}
                            />
                            <span className="truncate text-xs font-semibold">
                              {profile.name}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            {profile.hasSavedSecret && (
                              <span
                                title="Encrypted credentials saved"
                                className="text-emerald-600 dark:text-emerald-400"
                              >
                                <Lock className="h-3 w-3" />
                              </span>
                            )}
                            <span className="rounded bg-zinc-200/80 px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                              {profile.protocol}
                            </span>
                          </div>
                        </div>
                        <div className="mt-0.5 truncate pl-3 font-mono text-[10px] text-zinc-500 dark:text-zinc-400">
                          {profile.username}@{profile.host}:{profile.port}
                        </div>
                        <div className="mt-1 flex items-center justify-between gap-2 pl-3 text-[10px] text-zinc-500 dark:text-zinc-500">
                          <span className="truncate">
                            {profile.group ? (
                              <span className="rounded bg-zinc-200/60 px-1.5 py-0.5 text-[9px] font-medium text-zinc-600 dark:bg-zinc-800/80 dark:text-zinc-400">
                                {profile.group}
                              </span>
                            ) : (
                              ""
                            )}
                          </span>
                          <span className="shrink-0">
                            {formatLastConnected(profile.lastConnectedMs)}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </aside>

          {/* Editor Pane */}
          <form onSubmit={handleSave} className="flex min-h-0 flex-1 flex-col">
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
              {/* Name & Group */}
              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2">
                  <label className={labelClass} htmlFor="pm-name">
                    Profile Name *
                  </label>
                  <input
                    id="pm-name"
                    type="text"
                    required
                    value={form.name}
                    onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))}
                    placeholder="Production Web Server"
                    className={inputClass}
                  />
                </div>
                <div>
                  <label className={labelClass} htmlFor="pm-group">
                    Group / Tag
                  </label>
                  <input
                    id="pm-group"
                    type="text"
                    value={form.group}
                    onChange={(e) => setForm((p) => ({ ...p, group: e.target.value }))}
                    placeholder="Production"
                    className={inputClass}
                  />
                </div>
              </div>

              {/* Protocol / Host / Port / User */}
              <div className="grid grid-cols-12 gap-3">
                <div className="col-span-2">
                  <label className={labelClass} htmlFor="pm-protocol">
                    Protocol
                  </label>
                  <select
                    id="pm-protocol"
                    value={form.protocol}
                    onChange={(e) => {
                      const next = e.target.value as Protocol;
                      const nextIsFtp = next === "ftp" || next === "ftps";
                      setForm((p) => {
                        const prevIsFtp = p.protocol === "ftp" || p.protocol === "ftps";
                        return {
                          ...p,
                          protocol: next,
                          port:
                            nextIsFtp && !prevIsFtp && p.port === "22"
                              ? "21"
                              : !nextIsFtp &&
                                  prevIsFtp &&
                                  (p.port === "21" || p.port === "990")
                                ? "22"
                                : p.port,
                          authType: nextIsFtp ? "password" : p.authType,
                        };
                      });
                    }}
                    className={inputClass}
                  >
                    <option value="sftp">SFTP</option>
                    <option value="scp">SCP</option>
                    <option value="ssh">SSH</option>
                    <option value="ftp">FTP</option>
                    <option value="ftps">FTPS</option>
                  </select>
                </div>
                <div className="col-span-5">
                  <label className={labelClass} htmlFor="pm-host">
                    Host *
                  </label>
                  <input
                    id="pm-host"
                    type="text"
                    required
                    value={form.host}
                    onChange={(e) => setForm((p) => ({ ...p, host: e.target.value }))}
                    placeholder="server.example.com"
                    className={inputClass}
                  />
                </div>
                <div className="col-span-2">
                  <label className={labelClass} htmlFor="pm-port">
                    Port *
                  </label>
                  <input
                    id="pm-port"
                    type="number"
                    min={1}
                    max={65535}
                    required
                    value={form.port}
                    onChange={(e) => setForm((p) => ({ ...p, port: e.target.value }))}
                    className={inputClass}
                  />
                </div>
                <div className="col-span-3">
                  <label className={labelClass} htmlFor="pm-user">
                    {form.protocol === "ftp" || form.protocol === "ftps"
                      ? "Username"
                      : "Username *"}
                  </label>
                  <input
                    id="pm-user"
                    type="text"
                    required={form.protocol !== "ftp" && form.protocol !== "ftps"}
                    value={form.username}
                    onChange={(e) => setForm((p) => ({ ...p, username: e.target.value }))}
                    placeholder={
                      form.protocol === "ftp" || form.protocol === "ftps"
                        ? "anonymous"
                        : "deploy"
                    }
                    className={inputClass}
                  />
                </div>
              </div>

              {form.protocol === "ftps" && (
                <p className="-mt-1 text-[11px] text-zinc-500 dark:text-zinc-400">
                  FTPS uses Explicit TLS (AUTH TLS) on port 21, or Implicit TLS automatically on
                  port 990.
                </p>
              )}

              {/* Authentication */}
              <div className="space-y-3 rounded-lg border border-zinc-200 bg-zinc-50/70 p-3.5 dark:border-zinc-800 dark:bg-zinc-950/60">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-zinc-800 dark:text-zinc-200">
                    Authentication
                  </span>
                  <div className="flex h-7 rounded-md border border-zinc-300 bg-zinc-100 p-0.5 dark:border-zinc-700 dark:bg-zinc-900">
                    <button
                      type="button"
                      disabled={form.protocol === "ftp" || form.protocol === "ftps"}
                      onClick={() => {
                        setForm((p) => ({ ...p, authType: "privateKey" }));
                        setSessionSecret("");
                        setClearSavedSecret(true);
                        setError(null);
                      }}
                      className={`flex items-center gap-1 rounded px-2 text-[11px] font-medium transition disabled:opacity-40 ${
                        form.authType === "privateKey"
                          ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-800 dark:text-zinc-100"
                          : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                      }`}
                    >
                      <KeyRound className="h-3 w-3" />
                      SSH Key
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setForm((p) => ({ ...p, authType: "password" }));
                        setSessionSecret("");
                        setClearSavedSecret(true);
                        setError(null);
                      }}
                      className={`flex items-center gap-1 rounded px-2 text-[11px] font-medium transition ${
                        form.authType === "password"
                          ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-800 dark:text-zinc-100"
                          : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                      }`}
                    >
                      <Lock className="h-3 w-3" />
                      Password
                    </button>
                    <button
                      type="button"
                      disabled={form.protocol === "ftp" || form.protocol === "ftps"}
                      onClick={() => {
                        setForm((p) => ({ ...p, authType: "agent" }));
                        setSessionSecret("");
                        setClearSavedSecret(true);
                        setError(null);
                      }}
                      className={`flex items-center gap-1 rounded px-2 text-[11px] font-medium transition disabled:opacity-40 ${
                        form.authType === "agent"
                          ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-800 dark:text-zinc-100"
                          : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                      }`}
                    >
                      <ShieldCheck className="h-3 w-3" />
                      SSH Agent
                    </button>
                  </div>
                </div>

                {form.authType === "agent" ? (
                  <p className="rounded-md border border-zinc-200 bg-white px-3 py-2 text-[11px] leading-relaxed text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400">
                    Authenticates using identities from your running SSH agent
                    (Unix <code className="font-mono">SSH_AUTH_SOCK</code> or Windows
                    OpenSSH Agent named pipe). No secret is stored.
                  </p>
                ) : form.authType === "privateKey" ? (
                  <div className="grid grid-cols-1 gap-3">
                    <div>
                      <label className={labelClass} htmlFor="pm-key">
                        Private Key Path
                      </label>
                      <div className="flex gap-1.5">
                        <input
                          id="pm-key"
                          type="text"
                          value={form.keyPath}
                          onChange={(e) =>
                            setForm((p) => ({ ...p, keyPath: e.target.value }))
                          }
                          placeholder="~/.ssh/id_ed25519"
                          className={inputClass}
                        />
                        <button
                          type="button"
                          onClick={handleBrowseKey}
                          title="Browse for private key"
                          className="flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-zinc-300 bg-white px-2.5 text-xs text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
                        >
                          <FolderKey className="h-3.5 w-3.5" />
                          Browse
                        </button>
                      </div>
                    </div>
                    <div>
                      <div className="mb-1 flex items-center justify-between">
                        <label
                          className="text-[11px] font-medium text-zinc-600 dark:text-zinc-400"
                          htmlFor="pm-passphrase"
                        >
                          Passphrase (optional)
                        </label>
                        {showingSavedBadge && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                            <Lock className="h-2.5 w-2.5" />
                            Saved (encrypted)
                          </span>
                        )}
                      </div>
                      <input
                        id="pm-passphrase"
                        ref={secretInputRef}
                        type="password"
                        value={sessionSecret}
                        onChange={(e) => setSessionSecret(e.target.value)}
                        placeholder={
                          showingSavedBadge
                            ? "•••••••• (saved — leave blank to keep, or type to replace)"
                            : "Leave blank if key has no passphrase"
                        }
                        className={inputClass}
                      />
                      <div className="mt-2 flex items-center justify-between text-[11px]">
                        <label className="flex cursor-pointer items-center gap-1.5 text-zinc-600 select-none dark:text-zinc-400">
                          <input
                            type="checkbox"
                            checked={saveSecret}
                            onChange={(e) => setSaveSecret(e.target.checked)}
                            className="h-3.5 w-3.5 rounded border-zinc-300 text-blue-600 focus:ring-blue-500 dark:border-zinc-600 dark:bg-zinc-950"
                          />
                          Save passphrase encrypted
                        </label>
                        {showingSavedBadge && (
                          <button
                            type="button"
                            onClick={() => {
                              setClearSavedSecret(true);
                              setSessionSecret("");
                            }}
                            className="text-rose-600 hover:underline dark:text-rose-400"
                          >
                            Clear saved passphrase
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                ) : (
                  <div>
                    <div className="mb-1 flex items-center justify-between">
                      <label
                        className="text-[11px] font-medium text-zinc-600 dark:text-zinc-400"
                        htmlFor="pm-password"
                      >
                        Password
                      </label>
                      {showingSavedBadge && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                          <Lock className="h-2.5 w-2.5" />
                          Saved (encrypted)
                        </span>
                      )}
                    </div>
                    <input
                      id="pm-password"
                      ref={secretInputRef}
                      type="password"
                      value={sessionSecret}
                      onChange={(e) => setSessionSecret(e.target.value)}
                      placeholder={
                        showingSavedBadge
                          ? "•••••••• (saved — leave blank to keep, or type to replace)"
                          : form.protocol === "ftp" || form.protocol === "ftps"
                            ? "Leave blank for anonymous FTP"
                            : "Enter password"
                      }
                      className={inputClass}
                    />
                    <div className="mt-2 flex items-center justify-between text-[11px]">
                      <label className="flex cursor-pointer items-center gap-1.5 text-zinc-600 select-none dark:text-zinc-400">
                        <input
                          type="checkbox"
                          checked={saveSecret}
                          onChange={(e) => setSaveSecret(e.target.checked)}
                          className="h-3.5 w-3.5 rounded border-zinc-300 text-blue-600 focus:ring-blue-500 dark:border-zinc-600 dark:bg-zinc-950"
                        />
                        Save password encrypted
                      </label>
                      {showingSavedBadge && (
                        <button
                          type="button"
                          onClick={() => {
                            setClearSavedSecret(true);
                            setSessionSecret("");
                          }}
                          className="text-rose-600 hover:underline dark:text-rose-400"
                        >
                          Clear saved password
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* ProxyJump / Bastion (SSH only) */}
              {form.protocol !== "ftp" && form.protocol !== "ftps" && (
                <div>
                  <label className={labelClass} htmlFor="pm-proxy-jump">
                    ProxyJump / Bastion Host (optional)
                  </label>
                  <input
                    id="pm-proxy-jump"
                    type="text"
                    value={form.proxyJump}
                    onChange={(e) => setForm((p) => ({ ...p, proxyJump: e.target.value }))}
                    placeholder="user@bastion.example.com:22"
                    className={`${inputClass} font-mono`}
                  />
                </div>
              )}

              {/* Default Directories */}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={labelClass} htmlFor="pm-remote-dir">
                    Default Remote Path (optional)
                  </label>
                  <input
                    id="pm-remote-dir"
                    type="text"
                    value={form.defaultRemotePath}
                    onChange={(e) =>
                      setForm((p) => ({ ...p, defaultRemotePath: e.target.value }))
                    }
                    placeholder="/var/www"
                    className={`${inputClass} font-mono`}
                  />
                </div>
                <div>
                  <label className={labelClass} htmlFor="pm-local-dir">
                    Default Local Path (optional)
                  </label>
                  <div className="flex gap-1.5">
                    <input
                      id="pm-local-dir"
                      type="text"
                      value={form.defaultLocalPath}
                      onChange={(e) =>
                        setForm((p) => ({ ...p, defaultLocalPath: e.target.value }))
                      }
                      placeholder="~/projects or C:\Users\you\projects"
                      className={`${inputClass} font-mono`}
                    />
                    <button
                      type="button"
                      onClick={handleBrowseLocalFolder}
                      title="Browse local folder"
                      className="flex h-8 shrink-0 items-center rounded-md border border-zinc-300 bg-white px-2 text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>

              {/* Strict host key checking (SSH only) */}
              {form.protocol !== "ftp" && form.protocol !== "ftps" && (
                <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-700 select-none dark:text-zinc-300">
                  <input
                    type="checkbox"
                    checked={form.strictHostKeyChecking}
                    onChange={(e) =>
                      setForm((p) => ({ ...p, strictHostKeyChecking: e.target.checked }))
                    }
                    className="h-3.5 w-3.5 rounded border-zinc-300 text-blue-600 focus:ring-blue-500 dark:border-zinc-600 dark:bg-zinc-950"
                  />
                  <ShieldCheck className="h-3.5 w-3.5 text-zinc-500 dark:text-zinc-400" />
                  Strict host key checking (known_hosts)
                </label>
              )}

              {error && (
                <div className="rounded-md border border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-950/60 dark:text-rose-200">
                  {error}
                </div>
              )}
            </div>

            {/* Footer actions */}
            <div className="flex items-center justify-between border-t border-zinc-200 bg-zinc-50/70 px-4 py-3 select-none dark:border-zinc-800 dark:bg-zinc-950/60">
              <div className="flex items-center gap-2">
                {form.id && (
                  <>
                    <button
                      type="button"
                      onClick={handleDuplicate}
                      className="flex h-8 items-center gap-1.5 rounded-md border border-zinc-300 bg-white px-2.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"
                    >
                      <Copy className="h-3.5 w-3.5" />
                      Duplicate
                    </button>
                    <button
                      type="button"
                      disabled={deleting}
                      onClick={handleDelete}
                      className={`flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition ${
                        confirmDelete
                          ? "border-rose-600 bg-rose-600 text-white hover:bg-rose-500"
                          : "border-zinc-300 bg-white text-rose-600 hover:bg-rose-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-rose-400 dark:hover:bg-rose-950/50"
                      }`}
                    >
                      {deleting ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5" />
                      )}
                      {confirmDelete ? "Confirm Delete?" : "Delete"}
                    </button>
                  </>
                )}
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="submit"
                  disabled={saving || connecting}
                  className="flex h-8 items-center gap-1.5 rounded-md border border-zinc-300 bg-white px-3 text-xs font-medium text-zinc-800 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100 dark:hover:bg-zinc-700"
                >
                  {saving ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Save className="h-3.5 w-3.5" />
                  )}
                  Save
                </button>
                <button
                  type="button"
                  disabled={saving || connecting}
                  onClick={handleConnectClick}
                  className="flex h-8 items-center gap-1.5 rounded-md bg-blue-600 px-3.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-60"
                >
                  {connecting ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      Connecting...
                    </>
                  ) : (
                    <>
                      <Plug className="h-3.5 w-3.5" />
                      Connect
                    </>
                  )}
                </button>
              </div>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}

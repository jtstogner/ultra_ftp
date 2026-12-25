import type { FileEntry } from "../types/transfer";

export type DirCompareStatus =
  | "same"
  | "localOnly"
  | "remoteOnly"
  | "localNewer"
  | "remoteNewer"
  | "sizeDiff";

export interface DirCompareItem {
  name: string;
  status: DirCompareStatus;
  local: FileEntry | null;
  remote: FileEntry | null;
  isDir: boolean;
}

export interface DirCompareSummary {
  total: number;
  same: number;
  localOnly: number;
  remoteOnly: number;
  localNewer: number;
  remoteNewer: number;
  sizeDiff: number;
  differences: number;
}

export interface DirCompareResult {
  items: DirCompareItem[];
  byName: Map<string, DirCompareStatus>;
  summary: DirCompareSummary;
}

/** Tolerance in milliseconds for filesystem mtime rounding (e.g. FAT32 2s granularity). */
export const MTIME_TOLERANCE_MS = 2_000;

function classifyPair(local: FileEntry | null, remote: FileEntry | null): DirCompareStatus {
  if (local && !remote) return "localOnly";
  if (!local && remote) return "remoteOnly";
  if (!local || !remote) return "same";

  if (local.isDir && remote.isDir) return "same";
  if (local.isDir !== remote.isDir) return "sizeDiff";

  if (local.modifiedMs !== null && remote.modifiedMs !== null) {
    const diff = local.modifiedMs - remote.modifiedMs;
    if (diff > MTIME_TOLERANCE_MS) return "localNewer";
    if (diff < -MTIME_TOLERANCE_MS) return "remoteNewer";
  }

  if (local.size !== remote.size) return "sizeDiff";
  return "same";
}

export function compareDirectories(
  localEntries: FileEntry[],
  remoteEntries: FileEntry[],
): DirCompareResult {
  const localByName = new Map<string, FileEntry>();
  for (const entry of localEntries) {
    if (entry.name === "." || entry.name === "..") continue;
    localByName.set(entry.name, entry);
  }

  const remoteByName = new Map<string, FileEntry>();
  for (const entry of remoteEntries) {
    if (entry.name === "." || entry.name === "..") continue;
    remoteByName.set(entry.name, entry);
  }

  const allNames = new Set<string>([...localByName.keys(), ...remoteByName.keys()]);
  const items: DirCompareItem[] = [];
  const byName = new Map<string, DirCompareStatus>();
  const summary: DirCompareSummary = {
    total: 0,
    same: 0,
    localOnly: 0,
    remoteOnly: 0,
    localNewer: 0,
    remoteNewer: 0,
    sizeDiff: 0,
    differences: 0,
  };

  for (const name of allNames) {
    const local = localByName.get(name) ?? null;
    const remote = remoteByName.get(name) ?? null;
    const status = classifyPair(local, remote);
    const isDir = Boolean(local?.isDir || remote?.isDir);

    items.push({ name, status, local, remote, isDir });
    byName.set(name, status);

    summary.total += 1;
    summary[status] += 1;
    if (status !== "same") {
      summary.differences += 1;
    }
  }

  items.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  });

  return { items, byName, summary };
}

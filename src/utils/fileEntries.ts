import type { FileEntry } from "../types/transfer";

export function isSameFileEntry(a: FileEntry, b: FileEntry): boolean {
  return (
    a.path === b.path &&
    a.name === b.name &&
    a.isDir === b.isDir &&
    a.isSymlink === b.isSymlink &&
    a.size === b.size &&
    a.modifiedMs === b.modifiedMs &&
    a.permissions === b.permissions
  );
}

export function reconcileFileEntries(
  prev: FileEntry[],
  next: FileEntry[],
): { entries: FileEntry[]; changed: boolean } {
  const prevByPath = new Map<string, FileEntry>();
  for (const entry of prev) {
    prevByPath.set(entry.path, entry);
  }

  let changed = prev.length !== next.length;
  const merged = next.map((item, idx) => {
    const existing = prevByPath.get(item.path);
    if (existing && isSameFileEntry(existing, item)) {
      if (!changed && prev[idx]?.path !== item.path) {
        changed = true;
      }
      return existing;
    }
    changed = true;
    return item;
  });

  if (!changed) {
    return { entries: prev, changed: false };
  }
  return { entries: merged, changed: true };
}

export function pruneSelectedPaths(prev: string[], entries: FileEntry[]): string[] {
  if (prev.length === 0) return prev;
  const existing = new Set<string>();
  for (const entry of entries) {
    existing.add(entry.path);
  }
  const filtered = prev.filter((path) => existing.has(path));
  return filtered.length === prev.length ? prev : filtered;
}

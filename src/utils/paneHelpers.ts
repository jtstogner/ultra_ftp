import type { FileEntry } from "../types/transfer";
import { isWindowsPath } from "./paths";

export type SortField = "name" | "size" | "modified";

export type SortDir = "asc" | "desc";

export interface BreadcrumbSegment {
  label: string;
  path: string;
}

const naturalNameCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

function compareNames(a: string, b: string): number {
  const result = naturalNameCollator.compare(a, b);
  if (result !== 0) return result;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Sorts directory entries while always keeping directories grouped before files.
 * Uses a natural, case-insensitive name comparison as the primary name sort and
 * as a deterministic tie-breaker for size and modified-time sorts.
 */
export function sortEntries(
  entries: FileEntry[],
  sortBy: SortField,
  sortDir: SortDir,
): FileEntry[] {
  const dirFactor = sortDir === "asc" ? 1 : -1;

  return [...entries].sort((a, b) => {
    if (a.isDir !== b.isDir) {
      return a.isDir ? -1 : 1;
    }

    if (sortBy === "size") {
      if (a.size !== b.size) {
        return (a.size - b.size) * dirFactor;
      }
      return compareNames(a.name, b.name);
    }

    if (sortBy === "modified") {
      const aTime = a.modifiedMs;
      const bTime = b.modifiedMs;
      if (aTime !== bTime) {
        // Always keep entries with unknown timestamps at the end of their group.
        if (aTime === null) return 1;
        if (bTime === null) return -1;
        return (aTime - bTime) * dirFactor;
      }
      return compareNames(a.name, b.name);
    }

    return compareNames(a.name, b.name) * dirFactor;
  });
}

/**
 * Filters directory entries by dotfile visibility and case-insensitive substring
 * match on the entry name. Preserves the input reference when no filtering applies.
 */
export function filterEntries(
  entries: FileEntry[],
  query: string,
  showHidden: boolean,
): FileEntry[] {
  const normalizedQuery = query.trim().toLowerCase();
  if (showHidden && normalizedQuery.length === 0) {
    return entries;
  }

  return entries.filter((entry) => {
    if (!showHidden && entry.name.startsWith(".")) {
      return false;
    }
    if (normalizedQuery.length > 0) {
      return entry.name.toLowerCase().includes(normalizedQuery);
    }
    return true;
  });
}

/**
 * Builds clickable breadcrumb segments for POSIX paths (remote or local),
 * Windows drive paths (e.g. `C:\Users\alex\docs`), and Windows UNC paths
 * (e.g. `\\server\share\folder`) when `side === "local"`.
 */
export function buildBreadcrumbs(
  path: string,
  side: "local" | "remote",
): BreadcrumbSegment[] {
  const raw = path.trim();
  if (!raw) {
    return side === "remote" ? [{ label: "/", path: "/" }] : [];
  }

  if (side === "local" && isWindowsPath(raw)) {
    // UNC path: \\server\share\sub\dir
    if (raw.startsWith("\\\\")) {
      const rest = raw.slice(2).replace(/[\\/]+$/, "");
      const parts = rest.split(/[\\/]+/).filter(Boolean);
      if (parts.length === 0) {
        return [{ label: "\\\\", path: "\\\\" }];
      }
      if (parts.length === 1) {
        const serverPath = `\\\\${parts[0]}`;
        return [{ label: serverPath, path: serverPath }];
      }

      const shareRoot = `\\\\${parts[0]}\\${parts[1]}`;
      const segments: BreadcrumbSegment[] = [
        { label: shareRoot, path: shareRoot },
      ];
      let current = shareRoot;
      for (let i = 2; i < parts.length; i += 1) {
        current = `${current}\\${parts[i]}`;
        segments.push({ label: parts[i], path: current });
      }
      return segments;
    }

    // Drive path: C:\Users\alex\docs (also handles C:, C:/Users/alex)
    const driveMatch = raw.match(/^([A-Za-z]:)(?:[\\/](.*))?$/);
    if (driveMatch) {
      const driveRoot = `${driveMatch[1]}\\`;
      const segments: BreadcrumbSegment[] = [
        { label: driveRoot, path: driveRoot },
      ];
      const remainder = driveMatch[2] ?? "";
      const parts = remainder.split(/[\\/]+/).filter(Boolean);
      let current = driveRoot;
      for (const part of parts) {
        current = current.endsWith("\\") ? `${current}${part}` : `${current}\\${part}`;
        segments.push({ label: part, path: current });
      }
      return segments;
    }

    // Relative backslash path
    const parts = raw.split(/[\\/]+/).filter(Boolean);
    const segments: BreadcrumbSegment[] = [];
    let current = "";
    for (const part of parts) {
      current = current ? `${current}\\${part}` : part;
      segments.push({ label: part, path: current });
    }
    return segments;
  }

  // POSIX path (remote or local Linux/macOS)
  const isAbsolute = raw.startsWith("/");
  const parts = raw.split("/").filter(Boolean);

  if (isAbsolute) {
    const segments: BreadcrumbSegment[] = [{ label: "/", path: "/" }];
    let current = "";
    for (const part of parts) {
      current = `${current}/${part}`;
      segments.push({ label: part, path: current });
    }
    return segments;
  }

  const segments: BreadcrumbSegment[] = [];
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    segments.push({ label: part, path: current });
  }
  return segments;
}

/**
 * Browser-style back/forward navigation history for a single file pane.
 */
export class NavHistory {
  private stack: string[];
  private index: number;
  private readonly maxEntries: number;

  constructor(initialPath?: string, maxEntries = 100) {
    this.maxEntries = Math.max(1, maxEntries);
    if (initialPath) {
      this.stack = [initialPath];
      this.index = 0;
    } else {
      this.stack = [];
      this.index = -1;
    }
  }

  current(): string {
    return this.index >= 0 ? this.stack[this.index] : "";
  }

  push(path: string): void {
    if (!path) return;
    if (this.index >= 0 && this.stack[this.index] === path) {
      return;
    }

    if (this.index < this.stack.length - 1) {
      this.stack = this.stack.slice(0, this.index + 1);
    }

    this.stack.push(path);
    if (this.stack.length > this.maxEntries) {
      const overflow = this.stack.length - this.maxEntries;
      this.stack.splice(0, overflow);
    }
    this.index = this.stack.length - 1;
  }

  back(): string | null {
    if (!this.canBack()) return null;
    this.index -= 1;
    return this.stack[this.index];
  }

  forward(): string | null {
    if (!this.canForward()) return null;
    this.index += 1;
    return this.stack[this.index];
  }

  canBack(): boolean {
    return this.index > 0;
  }

  canForward(): boolean {
    return this.index >= 0 && this.index < this.stack.length - 1;
  }

  reset(initialPath?: string): void {
    if (initialPath) {
      this.stack = [initialPath];
      this.index = 0;
    } else {
      this.stack = [];
      this.index = -1;
    }
  }
}

export function createNavHistory(
  initialPath?: string,
  maxEntries = 100,
): NavHistory {
  return new NavHistory(initialPath, maxEntries);
}

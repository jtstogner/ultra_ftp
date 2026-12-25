export function isMacOS(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

export function isWindows(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Win/i.test(navigator.platform || navigator.userAgent);
}

export function isWindowsPath(path: string): boolean {
  return (
    /^[A-Za-z]:([\\/]|$)/.test(path) ||
    path.startsWith("\\\\") ||
    path.includes("\\")
  );
}

export function isRootPath(path: string, side: "local" | "remote"): boolean {
  if (!path || path === "/") return true;
  if (side === "local" && isWindowsPath(path)) {
    // Drive root like C: or C:\ or C:/
    if (/^[A-Za-z]:[\\/]?$/.test(path)) return true;
    // UNC share root like \\server\share or \\server\share\
    if (/^\\\\[^\\]+\\[^\\]+[\\/]?$/.test(path)) return true;
  }
  return false;
}

export function getParentPath(path: string, side: "local" | "remote"): string {
  if (!path) return side === "remote" ? "/" : "";

  if (side === "local" && isWindowsPath(path)) {
    // Already at drive root
    if (/^[A-Za-z]:[\\/]?$/.test(path)) {
      return `${path.slice(0, 2)}\\`;
    }
    // Already at UNC share root
    const uncMatch = path.match(/^(\\\\[^\\]+\\[^\\]+)[\\/]?$/);
    if (uncMatch) {
      return uncMatch[1];
    }

    const trimmed = path.replace(/[\\/]+$/, "");
    const lastSep = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
    if (lastSep < 0) return trimmed;

    const parent = trimmed.slice(0, lastSep);
    if (/^[A-Za-z]:$/.test(parent)) {
      return `${parent}\\`;
    }
    // Preserve UNC root prefix if we sliced just past the share name
    const uncRoot = trimmed.match(/^(\\\\[^\\]+\\[^\\]+)/);
    if (uncRoot && parent.length < uncRoot[1].length) {
      return uncRoot[1];
    }
    return parent || trimmed;
  }

  const trimmed = path.length > 1 ? path.replace(/\/+$/, "") : path;
  const idx = trimmed.lastIndexOf("/");
  if (idx <= 0) return "/";
  return trimmed.slice(0, idx);
}

export function joinPath(
  dir: string,
  name: string,
  side: "local" | "remote",
): string {
  if (side === "local" && isWindowsPath(dir)) {
    if (/^[A-Za-z]:[\\/]?$/.test(dir)) {
      return `${dir.slice(0, 2)}\\${name}`;
    }
    const cleanDir = dir.replace(/[\\/]+$/, "");
    return `${cleanDir}\\${name}`;
  }

  const cleanDir = dir.endsWith("/") ? dir.slice(0, -1) : dir;
  return cleanDir.length === 0 ? `/${name}` : `${cleanDir}/${name}`;
}

export function getBaseName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

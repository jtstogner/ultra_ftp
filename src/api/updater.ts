import { getVersion } from "@tauri-apps/api/app";
import { openUrl } from "@tauri-apps/plugin-opener";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type DownloadEvent } from "@tauri-apps/plugin-updater";

export const GITHUB_RELEASES_API =
  "https://api.github.com/repos/jtstogner/ultra_ftp/releases/latest";
export const GITHUB_RELEASES_PAGE =
  "https://github.com/jtstogner/ultra_ftp/releases/latest";

export type UpdateProgressPhase = "started" | "progress" | "finished";

export interface UpdateProgress {
  phase: UpdateProgressPhase;
  downloadedBytes: number;
  totalBytes: number | null;
  /** Normalized progress in [0, 1] when totalBytes is known, otherwise null. */
  fraction: number | null;
}

export interface UpdateInfo {
  available: boolean;
  version: string;
  date: string | null;
  body: string | null;
  /** True when signed Tauri updater artifacts are available for in-app install. */
  canAutoInstall: boolean;
  /** GitHub release URL for manual download fallback. */
  releaseUrl: string | null;
  downloadAndInstall: (
    onProgress?: (progress: UpdateProgress) => void,
  ) => Promise<void>;
}

export type UpdateCheckStatus =
  | "available"
  | "up-to-date"
  | "disabled"
  | "error";

export interface UpdateCheckResult {
  status: UpdateCheckStatus;
  update: UpdateInfo | null;
  message: string;
}

export interface CheckForUpdateOptions {
  /** Allow running update checks in dev mode (default: false). */
  allowInDev?: boolean;
}

interface GitHubReleasePayload {
  tag_name?: string;
  published_at?: string | null;
  body?: string | null;
  html_url?: string | null;
}

function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    ("__TAURI_INTERNALS__" in window || "__TAURI__" in window)
  );
}

function isDevMode(): boolean {
  const env = (import.meta as unknown as { env?: { DEV?: boolean } }).env;
  if (typeof env?.DEV === "boolean") {
    return env.DEV;
  }
  if (typeof window !== "undefined") {
    return (
      window.location.protocol === "http:" &&
      (window.location.hostname === "localhost" ||
        window.location.hostname === "127.0.0.1") &&
      window.location.port === "1420"
    );
  }
  return false;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

function clampFraction(downloadedBytes: number, totalBytes: number | null): number | null {
  if (totalBytes === null || totalBytes <= 0) {
    return null;
  }
  return Math.min(1, Math.max(0, downloadedBytes / totalBytes));
}

function parseSemver(raw: string): { core: [number, number, number]; prerelease: string } {
  const cleaned = raw.trim().replace(/^v/i, "").split("+")[0];
  const dashIdx = cleaned.indexOf("-");
  const corePart = dashIdx >= 0 ? cleaned.slice(0, dashIdx) : cleaned;
  const prerelease = dashIdx >= 0 ? cleaned.slice(dashIdx + 1) : "";
  const nums = corePart.split(".").map((part) => {
    const parsed = Number.parseInt(part, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  });
  return {
    core: [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0],
    prerelease,
  };
}

/**
 * Compares two semver strings (leading `v`/`V` allowed).
 * Returns > 0 if `a > b`, < 0 if `a < b`, 0 if equal.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i] !== pb.core[i]) {
      return pa.core[i] > pb.core[i] ? 1 : -1;
    }
  }
  if (pa.prerelease === pb.prerelease) return 0;
  // Final release is greater than any prerelease with the same core version.
  if (!pa.prerelease) return 1;
  if (!pb.prerelease) return -1;
  return pa.prerelease.localeCompare(pb.prerelease, undefined, { numeric: true });
}

/**
 * Returns the running Tauri application version (or `"0.0.0"` outside Tauri).
 */
export async function getCurrentAppVersion(): Promise<string> {
  if (!isTauriRuntime()) {
    return "0.0.0";
  }
  try {
    return await getVersion();
  } catch {
    return "0.0.0";
  }
}

/**
 * Opens a GitHub release URL in the system default browser.
 */
export async function openReleaseUrl(url: string): Promise<void> {
  if (isTauriRuntime()) {
    await openUrl(url);
    return;
  }
  if (typeof window !== "undefined") {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

async function checkViaGitHubReleases(currentVersion: string): Promise<UpdateCheckResult> {
  try {
    const resp = await fetch(GITHUB_RELEASES_API, {
      headers: { Accept: "application/vnd.github+json" },
    });

    if (resp.status === 404) {
      return {
        status: "up-to-date",
        update: null,
        message: "No published releases found yet.",
      };
    }

    if (!resp.ok) {
      return {
        status: "error",
        update: null,
        message: `GitHub release check failed (HTTP ${resp.status}).`,
      };
    }

    const data = (await resp.json()) as GitHubReleasePayload;
    const tagName = (data.tag_name ?? "").trim();
    if (!tagName) {
      return {
        status: "up-to-date",
        update: null,
        message: "No published releases found yet.",
      };
    }

    const latestVersion = tagName.replace(/^v/i, "");
    const releaseUrl = data.html_url || GITHUB_RELEASES_PAGE;

    if (compareSemver(latestVersion, currentVersion) > 0) {
      const update: UpdateInfo = {
        available: true,
        version: latestVersion,
        date: data.published_at ?? null,
        body: data.body ?? null,
        canAutoInstall: false,
        releaseUrl,
        downloadAndInstall: async () => {
          await openReleaseUrl(releaseUrl);
        },
      };
      return {
        status: "available",
        update,
        message: `Update v${latestVersion} is available.`,
      };
    }

    return {
      status: "up-to-date",
      update: null,
      message: `UltraFTP v${currentVersion} is up to date (latest: v${latestVersion}).`,
    };
  } catch (err) {
    return {
      status: "error",
      update: null,
      message: errorMessage(err),
    };
  }
}

/**
 * Checks for an available application update.
 * Tries the signed Tauri updater endpoint (`latest.json`) first in production
 * desktop builds, then falls back cleanly to the public GitHub Releases API
 * when signed updater artifacts or keys are not configured yet.
 */
export async function checkForUpdateWithStatus(
  options: CheckForUpdateOptions = {},
): Promise<UpdateCheckResult> {
  if (isDevMode() && !options.allowInDev) {
    return {
      status: "disabled",
      update: null,
      message: "Update checks are disabled in development mode.",
    };
  }

  const currentVersion = await getCurrentAppVersion();

  // Tier 1: Signed Tauri updater (supports in-app download + restart).
  if (isTauriRuntime() && !isDevMode()) {
    try {
      const rawUpdate = await check();
      if (!rawUpdate) {
        return {
          status: "up-to-date",
          update: null,
          message: `UltraFTP v${currentVersion} is up to date.`,
        };
      }

      const update: UpdateInfo = {
        available: true,
        version: rawUpdate.version,
        date: rawUpdate.date ?? null,
        body: rawUpdate.body ?? null,
        canAutoInstall: true,
        releaseUrl: GITHUB_RELEASES_PAGE,
        downloadAndInstall: async (onProgress) => {
          let downloadedBytes = 0;
          let totalBytes: number | null = null;

          await rawUpdate.downloadAndInstall((event: DownloadEvent) => {
            switch (event.event) {
              case "Started": {
                const contentLength = event.data.contentLength;
                totalBytes =
                  typeof contentLength === "number" && contentLength > 0
                    ? contentLength
                    : null;
                downloadedBytes = 0;
                onProgress?.({
                  phase: "started",
                  downloadedBytes,
                  totalBytes,
                  fraction: totalBytes !== null ? 0 : null,
                });
                break;
              }
              case "Progress": {
                downloadedBytes += event.data.chunkLength;
                onProgress?.({
                  phase: "progress",
                  downloadedBytes,
                  totalBytes,
                  fraction: clampFraction(downloadedBytes, totalBytes),
                });
                break;
              }
              case "Finished": {
                onProgress?.({
                  phase: "finished",
                  downloadedBytes,
                  totalBytes,
                  fraction: 1,
                });
                break;
              }
            }
          });
        },
      };

      return {
        status: "available",
        update,
        message: `Update v${rawUpdate.version} is available.`,
      };
    } catch {
      // Signed latest.json unavailable (e.g. unsigned release / placeholder pubkey).
      // Fall through to the public GitHub Releases API.
    }
  }

  // Tier 2: Public GitHub Releases API fallback (opens release page in browser).
  return checkViaGitHubReleases(currentVersion);
}

/**
 * Checks for an available application update.
 * Gracefully returns `null` when up to date, disabled in dev, or on error.
 */
export async function checkForUpdate(
  options: CheckForUpdateOptions = {},
): Promise<UpdateInfo | null> {
  const result = await checkForUpdateWithStatus(options);
  return result.update;
}

/**
 * Relaunches the application to complete installing a downloaded update.
 */
export async function relaunchApp(): Promise<void> {
  await relaunch();
}

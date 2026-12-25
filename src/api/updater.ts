import { relaunch } from "@tauri-apps/plugin-process";
import { check, type DownloadEvent } from "@tauri-apps/plugin-updater";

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

function isUpdaterUnavailableError(err: unknown): boolean {
  const msg = errorMessage(err).toLowerCase();
  return (
    msg.includes("does not have any endpoints") ||
    msg.includes("no endpoints") ||
    msg.includes("missing pubkey") ||
    msg.includes("public key") ||
    msg.includes("pubkey") ||
    msg.includes("updater is disabled") ||
    msg.includes("plugin updater not found") ||
    msg.includes("plugin:updater") ||
    msg.includes("not allowed") ||
    msg.includes("not implemented") ||
    msg.includes("unconfigured") ||
    msg.includes("decoding base64")
  );
}

function clampFraction(downloadedBytes: number, totalBytes: number | null): number | null {
  if (totalBytes === null || totalBytes <= 0) {
    return null;
  }
  return Math.min(1, Math.max(0, downloadedBytes / totalBytes));
}

/**
 * Checks for an available application update and returns a detailed status
 * object. Returns `status: "disabled"` cleanly in dev mode, outside Tauri, or
 * when no updater endpoint / signing key is configured.
 */
export async function checkForUpdateWithStatus(
  options: CheckForUpdateOptions = {},
): Promise<UpdateCheckResult> {
  if (!isTauriRuntime()) {
    return {
      status: "disabled",
      update: null,
      message: "Updates are only available in the desktop application.",
    };
  }

  if (isDevMode() && !options.allowInDev) {
    return {
      status: "disabled",
      update: null,
      message: "Update checks are disabled in development mode.",
    };
  }

  try {
    const rawUpdate = await check();
    if (!rawUpdate) {
      return {
        status: "up-to-date",
        update: null,
        message: "UltraFTP is up to date.",
      };
    }

    const update: UpdateInfo = {
      available: true,
      version: rawUpdate.version,
      date: rawUpdate.date ?? null,
      body: rawUpdate.body ?? null,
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
  } catch (err) {
    if (isUpdaterUnavailableError(err)) {
      return {
        status: "disabled",
        update: null,
        message: "Updater endpoint or signing key is not configured.",
      };
    }
    return {
      status: "error",
      update: null,
      message: errorMessage(err),
    };
  }
}

/**
 * Checks for an available application update.
 * Gracefully returns `null` when up to date, running in dev mode, or when no
 * updater endpoint / signing key is configured.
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

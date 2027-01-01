import {
  memo,
  useRef,
  type KeyboardEvent,
  type MouseEvent,
  type WheelEvent,
} from "react";
import { Plus, X } from "lucide-react";
import type { Protocol } from "../types/transfer";

export type SessionTabStatus =
  | "connected"
  | "connecting"
  | "disconnected"
  | "error";

export interface SessionTab {
  id: string;
  protocol: Protocol;
  status: SessionTabStatus;
  username: string;
  host: string;
  port?: number;
  profileName?: string | null;
  error?: string | null;
}

export interface SessionTabBarProps {
  tabs: SessionTab[];
  activeTabId: string | null;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onNewTab: () => void;
  className?: string;
}

const statusDotClasses: Record<SessionTabStatus, string> = {
  connected: "bg-emerald-500 dark:bg-emerald-400",
  connecting: "bg-amber-500 dark:bg-amber-400 animate-pulse",
  disconnected: "bg-zinc-400 dark:bg-zinc-600",
  error: "bg-rose-500 dark:bg-rose-400",
};

const statusLabels: Record<SessionTabStatus, string> = {
  connected: "Connected",
  connecting: "Connecting...",
  disconnected: "Disconnected",
  error: "Connection error",
};

const protocolBadgeClasses: Record<Protocol, string> = {
  sftp: "border-blue-500/25 bg-blue-500/10 text-blue-700 dark:border-blue-400/25 dark:bg-blue-500/15 dark:text-blue-300",
  scp: "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:border-amber-400/25 dark:bg-amber-500/15 dark:text-amber-300",
  ssh: "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/25 dark:bg-emerald-500/15 dark:text-emerald-300",
  ftp: "border-violet-500/25 bg-violet-500/10 text-violet-700 dark:border-violet-400/25 dark:bg-violet-500/15 dark:text-violet-300",
  ftps: "border-teal-500/25 bg-teal-500/10 text-teal-700 dark:border-teal-400/25 dark:bg-teal-500/15 dark:text-teal-300",
};

function getTabLabel(tab: SessionTab): string {
  const custom = tab.profileName?.trim();
  if (custom) return custom;
  if (tab.username && tab.host) return `${tab.username}@${tab.host}`;
  return tab.host || "New session";
}

function getTabTooltip(tab: SessionTab): string {
  const target =
    tab.username && tab.host
      ? `${tab.username}@${tab.host}${tab.port && tab.port !== 22 ? `:${tab.port}` : ""}`
      : tab.host || "Unconfigured session";
  const statusText =
    tab.status === "error" && tab.error
      ? `${statusLabels.error}: ${tab.error}`
      : statusLabels[tab.status];
  return `${tab.protocol.toUpperCase()} · ${target} (${statusText})`;
}

export const SessionTabBar = memo(function SessionTabBar({
  tabs,
  activeTabId,
  onSelectTab,
  onCloseTab,
  onNewTab,
  className = "",
}: SessionTabBarProps) {
  const stripRef = useRef<HTMLDivElement | null>(null);

  const handleWheel = (e: WheelEvent<HTMLDivElement>) => {
    const el = stripRef.current;
    if (!el || el.scrollWidth <= el.clientWidth) return;
    if (e.deltaY !== 0 && e.deltaX === 0) {
      el.scrollLeft += e.deltaY;
    }
  };

  const handleTabKeyDown = (e: KeyboardEvent<HTMLDivElement>, index: number, tabId: string) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onSelectTab(tabId);
      return;
    }

    if (e.key === "ArrowRight" && tabs.length > 1) {
      e.preventDefault();
      const nextIndex = (index + 1) % tabs.length;
      onSelectTab(tabs[nextIndex].id);
      const tabEls = stripRef.current?.querySelectorAll<HTMLDivElement>('[role="tab"]');
      tabEls?.[nextIndex]?.focus();
      return;
    }

    if (e.key === "ArrowLeft" && tabs.length > 1) {
      e.preventDefault();
      const prevIndex = (index - 1 + tabs.length) % tabs.length;
      onSelectTab(tabs[prevIndex].id);
      const tabEls = stripRef.current?.querySelectorAll<HTMLDivElement>('[role="tab"]');
      tabEls?.[prevIndex]?.focus();
    }
  };

  const handleTabMouseDown = (e: MouseEvent<HTMLDivElement>) => {
    // Prevent middle-click auto-scroll cursor on Windows/Linux
    if (e.button === 1) {
      e.preventDefault();
    }
  };

  const handleTabAuxClick = (e: MouseEvent<HTMLDivElement>, tabId: string) => {
    if (e.button === 1) {
      e.preventDefault();
      e.stopPropagation();
      onCloseTab(tabId);
    }
  };

  return (
    <div
      className={`flex h-9 items-end gap-1 border-b border-zinc-200 bg-zinc-100/90 px-2 pt-1 select-none dark:border-zinc-800 dark:bg-zinc-900/90 ${className}`}
    >
      {tabs.length === 0 ? (
        <div className="flex h-full items-center gap-2 px-1.5 text-[11px] text-zinc-500 dark:text-zinc-400">
          <span className="truncate">No open sessions</span>
          <button
            type="button"
            onClick={onNewTab}
            title="New connection tab"
            aria-label="New connection tab"
            className="flex h-6 items-center gap-1 rounded-md border border-zinc-300 bg-white px-2 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-50 hover:text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800/80 dark:text-zinc-200 dark:hover:bg-zinc-700 dark:hover:text-white"
          >
            <Plus className="h-3 w-3" />
            <span>New Tab</span>
          </button>
        </div>
      ) : (
        <>
          <div
            ref={stripRef}
            onWheel={handleWheel}
            role="tablist"
            aria-label="Server sessions"
            className="flex min-w-0 items-end gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {tabs.map((tab, index) => {
              const isActive = tab.id === activeTabId;
              const label = getTabLabel(tab);
              const tooltip = getTabTooltip(tab);

              return (
                <div
                  key={tab.id}
                  role="tab"
                  tabIndex={isActive ? 0 : -1}
                  aria-selected={isActive}
                  title={tooltip}
                  onClick={() => onSelectTab(tab.id)}
                  onKeyDown={(e) => handleTabKeyDown(e, index, tab.id)}
                  onMouseDown={handleTabMouseDown}
                  onAuxClick={(e) => handleTabAuxClick(e, tab.id)}
                  className={`group relative flex h-8 max-w-[240px] min-w-[120px] shrink-0 cursor-pointer items-center gap-1.5 rounded-t-md border px-2.5 text-xs transition focus:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-blue-500 ${
                    isActive
                      ? "z-10 -mb-px border-zinc-200 border-b-white bg-white font-medium text-zinc-900 shadow-sm dark:border-zinc-700 dark:border-b-zinc-950 dark:bg-zinc-950 dark:text-zinc-100"
                      : "border-transparent bg-zinc-200/50 text-zinc-600 hover:bg-zinc-200/90 hover:text-zinc-900 dark:bg-zinc-800/40 dark:text-zinc-400 dark:hover:bg-zinc-800/80 dark:hover:text-zinc-200"
                  }`}
                >
                  {isActive && (
                    <span
                      aria-hidden="true"
                      className="absolute inset-x-0 top-0 h-0.5 rounded-t-md bg-blue-500 dark:bg-blue-400"
                    />
                  )}

                  <span
                    aria-hidden="true"
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusDotClasses[tab.status]}`}
                  />

                  <span
                    className={`shrink-0 rounded border px-1 py-px text-[9px] font-semibold uppercase leading-none tracking-wide ${protocolBadgeClasses[tab.protocol]}`}
                  >
                    {tab.protocol}
                  </span>

                  <span className="min-w-0 flex-1 truncate">{label}</span>

                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseTab(tab.id);
                    }}
                    title={`Close ${label}`}
                    aria-label={`Close ${label}`}
                    className={`flex h-4 w-4 shrink-0 items-center justify-center rounded transition ${
                      isActive
                        ? "text-zinc-400 hover:bg-zinc-200 hover:text-zinc-800 dark:text-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                        : "text-zinc-400 opacity-70 hover:bg-zinc-300 hover:text-zinc-800 group-hover:opacity-100 dark:text-zinc-500 dark:hover:bg-zinc-700 dark:hover:text-zinc-100"
                    }`}
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              );
            })}
          </div>

          <button
            type="button"
            onClick={onNewTab}
            title="New connection tab"
            aria-label="New connection tab"
            className="mb-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-200 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </>
      )}
    </div>
  );
});

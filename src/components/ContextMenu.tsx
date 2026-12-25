import { useEffect, useLayoutEffect, useRef, useState, type ComponentType } from "react";

export type ContextMenuItem =
  | { type: "separator"; id: string }
  | {
      type?: "item";
      id: string;
      label: string;
      icon?: ComponentType<{ className?: string }>;
      shortcut?: string;
      danger?: boolean;
      disabled?: boolean;
      onSelect: () => void;
    };

export type ContextMenuState = {
  x: number;
  y: number;
  items: ContextMenuItem[];
} | null;

interface ContextMenuProps {
  menu: ContextMenuState;
  onClose: () => void;
}

const VIEWPORT_MARGIN = 8;

export function ContextMenu({ menu, onClose }: ContextMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const [activeIndex, setActiveIndex] = useState<number>(-1);

  useLayoutEffect(() => {
    if (!menu || !ref.current) return;
    const rect = ref.current.getBoundingClientRect();
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - rect.width - VIEWPORT_MARGIN);
    const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - rect.height - VIEWPORT_MARGIN);
    setCoords({
      left: Math.min(Math.max(VIEWPORT_MARGIN, menu.x), maxLeft),
      top: Math.min(Math.max(VIEWPORT_MARGIN, menu.y), maxTop),
    });
    setActiveIndex(-1);
  }, [menu]);

  useEffect(() => {
    if (!menu) return;

    const handlePointerDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        onClose();
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }

      const enabledIndices = menu.items
        .map((item, idx) => (item.type !== "separator" && !item.disabled ? idx : -1))
        .filter((idx) => idx >= 0);

      if (enabledIndices.length === 0) return;

      if (e.key === "ArrowDown") {
        e.preventDefault();
        const pos = enabledIndices.indexOf(activeIndex);
        const nextPos = pos < 0 ? 0 : (pos + 1) % enabledIndices.length;
        setActiveIndex(enabledIndices[nextPos]);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        const pos = enabledIndices.indexOf(activeIndex);
        const nextPos =
          pos <= 0 ? enabledIndices.length - 1 : pos - 1;
        setActiveIndex(enabledIndices[nextPos]);
      } else if (e.key === "Enter" && activeIndex >= 0) {
        e.preventDefault();
        const item = menu.items[activeIndex];
        if (item && item.type !== "separator" && !item.disabled) {
          onClose();
          item.onSelect();
        }
      }
    };

    const handleDismiss = () => onClose();

    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("blur", handleDismiss);
    window.addEventListener("resize", handleDismiss);

    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("blur", handleDismiss);
      window.removeEventListener("resize", handleDismiss);
    };
  }, [menu, activeIndex, onClose]);

  if (!menu) return null;

  return (
    <div
      ref={ref}
      role="menu"
      style={{ left: coords.left, top: coords.top }}
      onContextMenu={(e) => e.preventDefault()}
      className="fixed z-50 min-w-48 overflow-hidden rounded-lg border border-zinc-200 bg-white/95 p-1 shadow-xl backdrop-blur-sm select-none dark:border-zinc-700/80 dark:bg-zinc-900/95"
    >
      {menu.items.map((item, idx) => {
        if (item.type === "separator") {
          return (
            <div
              key={item.id}
              role="separator"
              className="my-1 h-px bg-zinc-200 dark:bg-zinc-800"
            />
          );
        }

        const Icon = item.icon;
        const isActive = idx === activeIndex;

        return (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            disabled={item.disabled}
            onMouseDown={(e) => e.preventDefault()}
            onMouseEnter={() => {
              if (!item.disabled) setActiveIndex(idx);
            }}
            onClick={() => {
              if (item.disabled) return;
              onClose();
              item.onSelect();
            }}
            className={`flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
              item.danger
                ? isActive
                  ? "bg-rose-600 text-white"
                  : "text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-950/60"
                : isActive
                  ? "bg-blue-600 text-white"
                  : "text-zinc-800 hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-zinc-800"
            }`}
          >
            <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
              {Icon && <Icon className="h-3.5 w-3.5" />}
            </span>
            <span className="flex-1 truncate font-medium">{item.label}</span>
            {item.shortcut && (
              <span
                className={`ml-4 font-mono text-[10px] ${
                  isActive ? "text-white/80" : "text-zinc-400 dark:text-zinc-500"
                }`}
              >
                {item.shortcut}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

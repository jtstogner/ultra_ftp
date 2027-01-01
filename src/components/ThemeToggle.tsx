import { Monitor, Moon, Sun } from "lucide-react";
import type { ThemePreference } from "../types/transfer";

interface ThemeToggleProps {
  theme: ThemePreference;
  onChange: (theme: ThemePreference) => void;
}

const OPTIONS: {
  value: ThemePreference;
  shortLabel: string;
  label: string;
  icon: typeof Monitor;
}[] = [
  { value: "system", shortLabel: "System", label: "System theme", icon: Monitor },
  { value: "light", shortLabel: "Light", label: "Light theme", icon: Sun },
  { value: "dark", shortLabel: "Dark", label: "Dark theme", icon: Moon },
];

export function ThemeToggle({ theme, onChange }: ThemeToggleProps) {
  const currentIndex = OPTIONS.findIndex((o) => o.value === theme);
  const currentOption = OPTIONS[currentIndex >= 0 ? currentIndex : 0];
  const nextOption = OPTIONS[((currentIndex >= 0 ? currentIndex : 0) + 1) % OPTIONS.length];
  const CurrentIcon = currentOption.icon;

  return (
    <>
      {/* Compact single cycle button below xl */}
      <button
        type="button"
        onClick={() => onChange(nextOption.value)}
        title={`Theme: ${currentOption.shortLabel} (click for ${nextOption.shortLabel})`}
        aria-label={`Theme: ${currentOption.shortLabel}. Switch to ${nextOption.shortLabel} theme`}
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-zinc-300 bg-zinc-50 text-zinc-600 transition hover:bg-zinc-100 hover:text-zinc-900 xl:hidden dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
      >
        <CurrentIcon className="h-3.5 w-3.5" />
      </button>

      {/* Full 3-way segmented control on xl+ */}
      <div
        role="group"
        aria-label="Theme"
        className="hidden h-8 shrink-0 items-center rounded-md border border-zinc-300 bg-zinc-100 p-0.5 xl:flex dark:border-zinc-700 dark:bg-zinc-950"
      >
        {OPTIONS.map(({ value, label, icon: Icon }) => {
          const active = theme === value;
          return (
            <button
              key={value}
              type="button"
              onClick={() => onChange(value)}
              aria-pressed={active}
              title={label}
              aria-label={label}
              className={`flex h-6 w-6 items-center justify-center rounded transition-colors ${
                active
                  ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-800 dark:text-zinc-100"
                  : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
            </button>
          );
        })}
      </div>
    </>
  );
}

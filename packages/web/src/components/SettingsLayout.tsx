import { useMemo, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Button, Input } from "@heroui/react";
import { PanelLeft } from "lucide-react";
import { zh } from "../i18n/zh";

type IconName = "general" | "models" | "scenarios" | "skills" | "mcp" | "api" | "memory" | "evals" | "archive";

interface SettingsNavItem {
  to: string;
  label: string;
  icon: IconName;
  testId: string;
  end?: boolean;
}

interface SettingsNavGroup {
  label: string;
  items: SettingsNavItem[];
}

const NAV_GROUPS: SettingsNavGroup[] = [
  {
    label: zh.settingsNavGroupGeneral,
    items: [{ to: "/settings", end: true, label: zh.settingsTabGeneral, icon: "general", testId: "settings-tab-general" }],
  },
  {
    label: zh.settingsNavGroupModels,
    items: [{ to: "/settings/models", label: zh.modelsTitle, icon: "models", testId: "settings-tab-models" }],
  },
  {
    label: zh.settingsNavGroupCapabilities,
    items: [
      { to: "/settings/scenarios", label: zh.scenariosTitle, icon: "scenarios", testId: "settings-tab-scenarios" },
      { to: "/settings/skills", label: zh.skillsTitle, icon: "skills", testId: "settings-tab-skills" },
      { to: "/settings/mcp", label: zh.mcpTitle, icon: "mcp", testId: "settings-tab-mcp" },
      { to: "/settings/api-server", label: zh.apiServerTitle, icon: "api", testId: "settings-tab-api-server" },
    ],
  },
  {
    label: zh.settingsNavGroupData,
    items: [
      { to: "/memory", label: zh.memoryTitle, icon: "memory", testId: "settings-tab-memory" },
      { to: "/evals", label: zh.evalsTitle, icon: "evals", testId: "settings-tab-evals" },
      { to: "/settings/archive", label: zh.archiveTitle, icon: "archive", testId: "settings-tab-archive" },
    ],
  },
];

const ALL_ITEMS = NAV_GROUPS.flatMap((group) => group.items);

function isItemActive(item: SettingsNavItem, pathname: string): boolean {
  if (item.end) {
    if (item.to === "/settings") return pathname === "/settings" || pathname === "/settings/permissions";
    return pathname === item.to;
  }
  return pathname === item.to || pathname.startsWith(`${item.to}/`);
}

function SettingsIcon({ name }: { name: IconName }) {
  const common = {
    width: 15,
    height: 15,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.8,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };
  switch (name) {
    case "general":
      return (
        <svg {...common}>
          <path d="M4 6h10M18 6h2M4 12h2M10 12h10M4 18h6M14 18h6" />
          <circle cx="16" cy="6" r="2" />
          <circle cx="8" cy="12" r="2" />
          <circle cx="12" cy="18" r="2" />
        </svg>
      );
    case "models":
      return (
        <svg {...common}>
          <rect x="6" y="6" width="12" height="12" rx="2" />
          <path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3" />
          <rect x="9.5" y="9.5" width="5" height="5" rx="1" />
        </svg>
      );
    case "scenarios":
      return (
        <svg {...common}>
          <path d="M12 3 3 8l9 5 9-5-9-5Z" />
          <path d="m3 13 9 5 9-5" />
          <path d="m3 17.5 9 5 9-5" transform="translate(0 -1.5)" />
        </svg>
      );
    case "skills":
      return (
        <svg {...common}>
          <path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M18.4 5.6l-2.8 2.8M8.4 15.6l-2.8 2.8" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      );
    case "mcp":
      return (
        <svg {...common}>
          <path d="M9 7V4M15 7V4" />
          <path d="M6 7h12v5a6 6 0 0 1-12 0V7Z" />
          <path d="M12 18v3" />
        </svg>
      );
    case "api":
      return (
        <svg {...common}>
          <circle cx="8" cy="15" r="4" />
          <path d="m11 12 8-8M16 7l3 3M14 9l2 2" />
        </svg>
      );
    case "memory":
      return (
        <svg {...common}>
          <ellipse cx="12" cy="6" rx="7" ry="3" />
          <path d="M5 6v6c0 1.7 3.1 3 7 3s7-1.3 7-3V6" />
          <path d="M5 12v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6" />
        </svg>
      );
    case "evals":
      return (
        <svg {...common}>
          <path d="M9 3h6M10 3v6l-5 9a1.5 1.5 0 0 0 1.3 2h11.4a1.5 1.5 0 0 0 1.3-2l-5-9V3" />
          <path d="M7.5 15h9" />
        </svg>
      );
    case "archive":
      return (
        <svg {...common}>
          <rect x="3" y="4" width="18" height="5" rx="1.5" />
          <path d="M5 9v9a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9" />
          <path d="M10 13h4" />
        </svg>
      );
  }
}

/**
 * Magpie-style settings frame: breadcrumb header with search, grouped left navigation and
 * a scrollable card column. Shared by all settings pages (ADR-014).
 */
export function SettingsLayout({
  testId,
  title,
  onToggleSidebar,
  actions,
  maxWidth = "max-w-3xl",
  children,
}: {
  testId: string;
  title?: string;
  onToggleSidebar: () => void;
  actions?: ReactNode;
  maxWidth?: "max-w-2xl" | "max-w-3xl" | "max-w-4xl" | "max-w-5xl";
  children: ReactNode;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const activeItem = ALL_ITEMS.find((item) => isItemActive(item, location.pathname));
  const crumb = activeItem?.label ?? title ?? zh.settingsTitle;
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return ALL_ITEMS.filter((item) => `${item.label} ${item.to}`.toLowerCase().includes(q));
  }, [query]);

  return (
    <div data-testid={testId} className="flex h-full min-h-0 flex-col bg-background text-foreground">
      <header className="flex items-center gap-3 border-b border-separator bg-surface px-4 py-2.5">
        <Button
          type="button"
          isIconOnly
          size="sm"
          variant="ghost"
          data-testid="sidebar-toggle"
          onPress={onToggleSidebar}
          aria-label={zh.openSidebar}
        >
          <PanelLeft size={16} />
        </Button>
        <div className="flex min-w-0 flex-1 items-center gap-2 text-sm">
          <span className="text-muted">{zh.settingsTitle}</span>
          <span className="text-muted">/</span>
          <span className="truncate font-medium text-foreground" data-testid="settings-breadcrumb">
            {crumb}
          </span>
        </div>

        <div className="relative">
          <Input
            data-testid="settings-search"
            variant="secondary"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setQuery("");
            }}
            placeholder={zh.settingsSearchPlaceholder}
            aria-label={zh.settingsSearchPlaceholder}
            className="w-44 text-xs sm:w-56"
          />
          {query.trim() !== "" && (
            <div
              data-testid="settings-search-results"
              className="absolute right-0 top-full z-30 mt-1.5 w-64 overflow-hidden rounded-2xl border border-border bg-overlay p-1.5 text-overlay-foreground shadow-overlay"
            >
              {matches.length === 0 ? (
                <div className="px-2.5 py-2 text-xs text-muted">{zh.settingsSearchEmpty}</div>
              ) : (
                matches.map((item) => (
                  <Link
                    key={item.to}
                    to={item.to}
                    data-testid={`settings-search-result-${item.testId}`}
                    onClick={() => setQuery("")}
                    className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs text-foreground transition-colors hover:bg-surface-secondary"
                  >
                    <SettingsIcon name={item.icon} />
                    <span className="truncate">{item.label}</span>
                    <span className="ml-auto truncate font-mono text-[10px] text-muted">{item.to}</span>
                  </Link>
                ))
              )}
            </div>
          )}
        </div>

        {actions !== undefined && <div className="flex items-center gap-2">{actions}</div>}

        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="settings-back"
          onPress={() => navigate("/")}
        >
          {zh.settingsBack}
        </Button>
      </header>

      <div className="flex min-h-0 flex-1">
        <aside
          data-testid="settings-nav"
          className="scrollbar-thin w-52 shrink-0 overflow-y-auto border-r border-separator bg-surface px-3 py-4"
        >
          <div className="flex flex-col gap-4">
            {NAV_GROUPS.map((group) => (
              <div key={group.label}>
                <div className="px-2.5 pb-1.5 text-[11px] font-medium tracking-wide text-muted">{group.label}</div>
                <div className="flex flex-col gap-0.5">
                  {group.items.map((item) => {
                    const active = isItemActive(item, location.pathname);
                    return (
                      <Link
                        key={item.to}
                        to={item.to}
                        data-testid={item.testId}
                        aria-current={active ? "page" : undefined}
                        className={`flex items-center gap-2 rounded-xl px-2.5 py-1.5 text-sm transition-colors ${
                          active
                            ? "bg-accent-soft font-medium text-accent-soft-foreground"
                            : "text-muted hover:bg-surface-secondary hover:text-foreground"
                        }`}
                      >
                        <SettingsIcon name={item.icon} />
                        <span className="truncate">{item.label}</span>
                      </Link>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </aside>

        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto bg-background px-6 py-6">
          <div className={`mx-auto flex ${maxWidth} flex-col gap-5`}>{children}</div>
        </div>
      </div>
    </div>
  );
}

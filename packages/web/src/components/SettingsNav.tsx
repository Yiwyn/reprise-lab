import { NavLink } from "react-router-dom";
import { zh } from "../i18n/zh";

const TABS = [
  { to: "/settings", end: true, label: zh.settingsTabGeneral, testId: "settings-tab-general" },
  { to: "/settings/models", end: false, label: zh.settingsTabModels, testId: "settings-tab-models" },
  { to: "/settings/skills", end: false, label: zh.settingsTabSkills, testId: "settings-tab-skills" },
  { to: "/settings/mcp", end: false, label: zh.settingsTabMcp, testId: "settings-tab-mcp" },
  { to: "/settings/scenarios", end: false, label: zh.settingsTabScenarios, testId: "settings-tab-scenarios" },
  { to: "/settings/api-server", end: false, label: zh.settingsTabApiServer, testId: "settings-tab-api-server" },
];

export function SettingsNav() {
  return (
    <nav data-testid="settings-nav" className="flex flex-wrap gap-1 rounded-xl border border-[var(--border)] bg-[var(--panel)] p-1">
      {TABS.map((tab) => (
        <NavLink
          key={tab.to}
          to={tab.to}
          end={tab.end}
          data-testid={tab.testId}
          className={({ isActive }) =>
            `flex-1 rounded-lg px-3 py-1.5 text-center text-sm ${
              isActive ? "bg-[var(--accent-soft)] text-[var(--text)]" : "text-[var(--muted)] hover:bg-[var(--panel-2)]"
            }`
          }
        >
          {tab.label}
        </NavLink>
      ))}
    </nav>
  );
}

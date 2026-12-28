const SCENARIO_KEY = "pi-agent-web.scenario"; // legacy localStorage key kept so existing preferences survive the rename

/** Dispatched on window whenever the preselected scenario changes (used by the new-session draft page). */
export const SCENARIO_PREF_EVENT = "reprise-lab:scenario-pref-changed";

/** Scenario preselected for new sessions in this browser (empty = default/no scenario). */
export function getSelectedScenarioId(): string {
  try {
    return localStorage.getItem(SCENARIO_KEY) ?? "";
  } catch {
    return "";
  }
}

export function setSelectedScenarioId(id: string): void {
  try {
    if (id) localStorage.setItem(SCENARIO_KEY, id);
    else localStorage.removeItem(SCENARIO_KEY);
  } catch {
    // storage unavailable — ignore
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(SCENARIO_PREF_EVENT));
}

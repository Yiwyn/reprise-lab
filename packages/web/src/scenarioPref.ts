const SCENARIO_KEY = "reprise-lab.scenario";

/** Dispatched on window whenever the preselected scenario changes (used by the new-session draft page). */
export const SCENARIO_PREF_EVENT = "reprise-lab:scenario-pref-changed";

/** Scenario preselected for new sessions in this browser (empty = none chosen; a scenario is required to chat). */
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

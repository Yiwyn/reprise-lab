const SCENARIO_KEY = "pi-agent-web.scenario"; // legacy localStorage key kept so existing preferences survive the rename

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
}

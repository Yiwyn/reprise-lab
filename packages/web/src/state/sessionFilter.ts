import type { SessionSummary } from "@reprise-lab/protocol";

/** Whether a session belongs to the scenario currently selected in the sidebar ("" = default / no scenario). */
export function sessionMatchesScenario(
  session: Pick<SessionSummary, "scenarioId">,
  selectedScenario: string,
): boolean {
  return (session.scenarioId ?? null) === (selectedScenario || null);
}

export function filterSessionsByScenario<T extends Pick<SessionSummary, "scenarioId">>(
  sessions: T[],
  selectedScenario: string,
): T[] {
  return sessions.filter((s) => sessionMatchesScenario(s, selectedScenario));
}

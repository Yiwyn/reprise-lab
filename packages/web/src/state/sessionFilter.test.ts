import { describe, expect, it } from "vitest";
import { filterSessionsByScenario, sessionMatchesScenario } from "./sessionFilter";

describe("session scenario filter", () => {
  const sessions = [
    { id: "a", scenarioId: "dev-qa" },
    { id: "b", scenarioId: null },
    { id: "c", scenarioId: "oa" },
    { id: "d", scenarioId: undefined },
    { id: "e", scenarioId: "dev-qa" },
  ];

  it("keeps only sessions bound to the selected scenario", () => {
    expect(filterSessionsByScenario(sessions, "dev-qa").map((s) => s.id)).toEqual(["a", "e"]);
    expect(filterSessionsByScenario(sessions, "oa").map((s) => s.id)).toEqual(["c"]);
    expect(filterSessionsByScenario(sessions, "missing")).toEqual([]);
  });

  it("treats an empty selection as the default (no scenario) bucket", () => {
    expect(filterSessionsByScenario(sessions, "").map((s) => s.id)).toEqual(["b", "d"]);
    expect(sessionMatchesScenario({ scenarioId: null }, "")).toBe(true);
    expect(sessionMatchesScenario({ scenarioId: undefined }, "")).toBe(true);
    expect(sessionMatchesScenario({ scenarioId: "dev-qa" }, "")).toBe(false);
    expect(sessionMatchesScenario({ scenarioId: "dev-qa" }, "dev-qa")).toBe(true);
  });
});

import { beforeEach, afterEach, describe, expect, it } from "vitest";
import {
  DiscoveryRun,
  summarizeObservation,
  type ObservationIssueReview,
} from "../src/index.js";
import { createM7Harness, type M7Harness } from "./helpers/m7-harness.js";

function ingest(h: M7Harness, scenarioId: string, sessionId: string, runId: string, entryId: string, text: string) {
  const run = new DiscoveryRun(runId, h.clock.now());
  const evidence = run.evidences([text])[0]!;
  return h.center.recordDiscoveryEvidence(scenarioId, sessionId, evidence, { entryId, source: "web" });
}

describe("D04 synthetic observation report", () => {
  let h: M7Harness;
  beforeEach(() => {
    h = createM7Harness();
  });
  afterEach(() => {
    h.dispose();
  });

  it("summarizes with explicit denominators, zero-denominator 无样本 and never counts unreviewed as correct", () => {
    const records: ObservationIssueReview[] = [
      { issueId: "i1", reviewed: true, evidenceLocatable: true, falsePositive: false, duplicate: false, linked: true },
      { issueId: "i2", reviewed: true, evidenceLocatable: true, falsePositive: true, duplicate: false, linked: false },
      { issueId: "i3", reviewed: true, evidenceLocatable: false, falsePositive: false, duplicate: true, linked: false },
      { issueId: "i4", reviewed: false, evidenceLocatable: true, falsePositive: false, duplicate: false, linked: false },
    ];
    const summary = summarizeObservation(records);
    expect(summary.totalIssues).toBe(4);
    expect(summary.reviewed).toBe(3);
    expect(summary.unreviewed).toBe(1);
    expect(summary.verifiable).toMatchObject({ numerator: 3, denominator: 4 });
    expect(summary.falsePositive).toMatchObject({ numerator: 1, denominator: 3 });
    expect(summary.duplicate).toMatchObject({ numerator: 1, denominator: 3 });
    expect(summary.linked).toMatchObject({ numerator: 1, denominator: 3 });
    expect(summary.erroneousConsumption).toMatchObject({ numerator: 0, denominator: 4 });

    const empty = summarizeObservation([]);
    expect(empty.unreviewed).toBe(0);
    expect(empty.verifiable.display).toBe("无样本");
    expect(empty.falsePositive.display).toBe("无样本");
    expect(empty.linked.display).toBe("无样本");
    // One reviewed issue but zero false positives/duplicates: denominator is reviewed (1), not 0 or total.
    const one = summarizeObservation([
      { issueId: "only", reviewed: true, evidenceLocatable: true, falsePositive: false, duplicate: false, linked: false },
    ]);
    expect(one.falsePositive.display).toBe("0/1（0%）");
    expect(one.verifiable.display).toBe("1/1（100%）");
    // Unreviewed issues do not inflate reviewed denominators or get counted as correct.
    const unreviewedOnly = summarizeObservation([
      { issueId: "u1", reviewed: false, evidenceLocatable: false, falsePositive: false, duplicate: false, linked: false },
    ]);
    expect(unreviewedOnly.reviewed).toBe(0);
    expect(unreviewedOnly.falsePositive.display).toBe("无样本");
    expect(unreviewedOnly.verifiable.display).toBe("0/1（0%）");
  });

  it("drills observe -> assist -> improve -> shutdown without auto approval or replay, keeping historical drafts intact", () => {
    const auto: Array<{ mode: string; cycleId: string }> = [];
    h.dispose();
    h = createM7Harness({
      centerOptions: {
        onDiscoveryAutoCycleCreated: (cycle, info) => {
          auto.push({ mode: info.mode, cycleId: cycle.id });
        },
      },
    });
    h.scenarios.create({
      id: "obs",
      name: "Observation Drill",
      model: "mock/mock-1",
      policy: { mode: "observe", allowedSources: ["web", "api"], maxStartsPerUtcDay: 10 },
    });
    // Stage 1: observe records signals and merges issues, but never auto-creates a cycle or calls a model.
    const observeFirst = ingest(h, "obs", "obs-s1", "run-o1", "entry-o1", "不对，订单 A-1 状态错了");
    const observeSecond = ingest(h, "obs", "obs-s2", "run-o2", "entry-o2", "不对，订单 A-1 金额不对");
    expect(observeFirst.issue?.id).toBe(observeSecond.issue?.id);
    expect(observeSecond.issue).toMatchObject({ status: "open", uniqueRuns: 2 });
    expect(auto).toHaveLength(0);
    expect(h.center.listCycles()).toHaveLength(0);
    // Manual acceptance in observe is the only path to a draft cycle.
    const manual = h.center.acceptDiscoveryIssue(observeSecond.issue!.id);
    expect(manual.created).toBe(true);
    expect(manual.cycle.status).toBe("draft");
    expect(manual.link?.trigger).toBe("manual");
    expect(auto).toHaveLength(0);

    // Stage 2: assist auto-creates one cycle and stops before diagnosis (no runtime automation hook here).
    h.clock.advance(1000);
    h.scenarios.update("obs", {
      id: "obs",
      name: "Observation Drill",
      policy: { mode: "assist", allowedSources: ["web", "api"], maxStartsPerUtcDay: 10 },
    });
    ingest(h, "obs", "obs-s3", "run-a1", "entry-a1", "不对，订单 B-2 状态错了");
    const assistSecond = ingest(h, "obs", "obs-s4", "run-a2", "entry-a2", "不对，订单 B-2 金额不对");
    expect(assistSecond.issue?.status).toBe("linked");
    expect(auto).toHaveLength(1);
    expect(auto[0]).toMatchObject({ mode: "assist" });
    expect(auto.filter((item) => item.mode === "improve")).toHaveLength(0);

    // Stage 3: improve auto-creates another cycle and still never auto-approves.
    h.clock.advance(1000);
    h.scenarios.update("obs", {
      id: "obs",
      name: "Observation Drill",
      policy: { mode: "improve", allowedSources: ["web", "api"], maxStartsPerUtcDay: 10 },
    });
    ingest(h, "obs", "obs-s5", "run-i1", "entry-i1", "不对，订单 C-3 状态错了");
    const improveSecond = ingest(h, "obs", "obs-s6", "run-i2", "entry-i2", "不对，订单 C-3 金额不对");
    expect(improveSecond.issue?.status).toBe("linked");
    expect(auto).toHaveLength(2);
    expect(auto[1]).toMatchObject({ mode: "improve" });

    // Stage 4: shutdown (off) rejects new evidence, does not replay backlog and leaves historical drafts unchanged.
    const cycleSnapshot = JSON.stringify(h.center.listCycles().map((cycle) => ({ id: cycle.id, status: cycle.status, title: cycle.title, source: cycle.source })));
    const signalCountBeforeOff = h.center.listDiscoverySignals().length;
    h.clock.advance(1000);
    h.scenarios.update("obs", { id: "obs", name: "Observation Drill", policy: { mode: "off" } });
    const blocked = ingest(h, "obs", "obs-s7", "run-x1", "entry-x1", "不对，订单 D-4 状态错了");
    expect(blocked.ignored).toBe(true);
    expect(h.center.listDiscoverySignals()).toHaveLength(signalCountBeforeOff);
    expect(JSON.stringify(h.center.listCycles().map((cycle) => ({ id: cycle.id, status: cycle.status, title: cycle.title, source: cycle.source })))).toBe(cycleSnapshot);
    expect(h.center.listDiscoveryIssues({ scenarioId: "obs" }).every((issue) => issue.status !== "open" || issue.uniqueRuns > 0)).toBe(true);
    // Auto approval impossible: no cycle was promoted by discovery/automation in the drill.
    expect(h.center.listCycles().every((cycle) => cycle.status !== "promoted")).toBe(true);
    expect(auto.every((item) => item.mode === "assist" || item.mode === "improve")).toBe(true);
  });
});

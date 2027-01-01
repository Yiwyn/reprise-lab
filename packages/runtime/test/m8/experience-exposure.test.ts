// M8.3 C04 / W03 — exposure ledger, use explanation, feedback, preference, retention (T32, T33).
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExperienceExposureRecord, ExperienceFeedbackInput } from "@reprise-lab/protocol";
import { RuntimeError } from "../../src/errors.js";
import {
  AGGREGATE_RETENTION_DAYS,
  DAY_MS,
  ExposureStore,
  type ExposureStoreOptions,
} from "../../src/experience/exposure.js";
import { makeAgentHome, makeClock, type TestClock, type TestHome } from "./experience-f-helpers.js";

const WS = "ws_f";
const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);
const TITLES: Record<string, string> = {
  xv_card_a: "先区分错误首次出现和错误率上升",
  xv_card_b: "按同一时间窗核对日志与请求量",
};

let home: TestHome | null = null;
let clock: TestClock;

afterEach(() => {
  home?.cleanup();
  home = null;
});

function setup(overrides: Partial<ExposureStoreOptions> = {}): ExposureStore {
  home = makeAgentHome("reprise-m8f-exposure-");
  clock = makeClock(T0);
  return new ExposureStore({
    agentHome: home.home,
    workspaceId: WS,
    now: clock.now,
    titleLookup: (versionId) => TITLES[versionId] ?? null,
    ...overrides,
  });
}

function rec(overrides: Partial<ExperienceExposureRecord> = {}): ExperienceExposureRecord {
  return {
    workspaceId: WS,
    runId: "run_1",
    modelRequestOrdinal: 1,
    scenarioId: "ops",
    scenarioGeneration: "gen_a",
    channel: "web",
    experienceId: "exp_card_a",
    versionId: "xv_card_a",
    ruleVersion: "m8-rule-1",
    stage: "matched",
    reasonCodes: ["selected"],
    addedTokens: 80,
    elapsedMs: 12,
    at: clock.now(),
    ...overrides,
  };
}

function expectRuntimeError(fn: () => unknown, code: string, reasonCode: string): RuntimeError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(RuntimeError);
    const runtimeError = err as RuntimeError;
    expect(runtimeError.code).toBe(code);
    expect(runtimeError.details.reasonCode).toBe(reasonCode);
    return runtimeError;
  }
  throw new Error(`expected RuntimeError ${code}/${reasonCode}`);
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

function readAllText(dir: string): string {
  return walkFiles(dir)
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");
}

function sentRun(store: ExposureStore, runId: string, versionId = "xv_card_a", ordinal = 1, at = clock.now()): void {
  const base = {
    runId,
    modelRequestOrdinal: ordinal,
    versionId,
    experienceId: versionId === "xv_card_a" ? "exp_card_a" : "exp_card_b",
    at,
  };
  expect(store.record(rec({ ...base, stage: "matched" })).ok).toBe(true);
  expect(store.record(rec({ ...base, stage: "rendered" })).ok).toBe(true);
  const sent = store.record(rec({ ...base, stage: "sent" }));
  expect(sent).toEqual({ ok: true, deduplicated: false });
}

function feedback(
  store: ExposureStore,
  runId: string,
  useRef: string,
  vote: ExperienceFeedbackInput["vote"],
  requestId: string,
  extra: Partial<ExperienceFeedbackInput & { sessionId: string; actorRef: string }> = {},
) {
  return store.putFeedback({ useRef, vote, requestId, sessionId: "sess_1", runId, actorRef: "actor_hash_1", ...extra });
}

describe("exposure records: idempotency, privacy, runUse explanation", () => {
  it("records stages idempotently by workspace:runId:ordinal:versionId:stage (first wins)", () => {
    const store = setup();
    expect(store.record(rec({ stage: "matched" }))).toEqual({ ok: true, deduplicated: false });
    clock.advance(1000);
    // Same key, different content → ignored (first wins).
    expect(store.record(rec({ stage: "matched", reasonCodes: ["other"], addedTokens: 999 }))).toEqual({ ok: true, deduplicated: true });
    expect(store.record(rec({ stage: "rendered" }))).toEqual({ ok: true, deduplicated: false });
    expect(store.record(rec({ stage: "sent" }))).toEqual({ ok: true, deduplicated: false });
    // Different ordinal is a distinct key.
    expect(store.record(rec({ modelRequestOrdinal: 2, stage: "sent" }))).toEqual({ ok: true, deduplicated: false });

    const files = walkFiles(path.join(home!.home, "m8", WS, "experience", "exposure", "days"));
    expect(files.length).toBe(1);
    const lines = readFileSync(files[0], "utf8").trim().split("\n");
    expect(lines.length).toBe(4);
    const first = JSON.parse(lines[0]) as ExperienceExposureRecord;
    expect(first.reasonCodes).toEqual(["selected"]);
    expect(first.addedTokens).toBe(80);
    expect(first.at).toBe(T0);

    // A fresh store instance reads the same keys (no duplicate after restart).
    const restarted = new ExposureStore({ agentHome: home!.home, workspaceId: WS, now: clock.now });
    expect(restarted.record(rec({ stage: "matched" }))).toEqual({ ok: true, deduplicated: true });
  });

  it("rejects invalid records and records carrying query text / body / user identity fields", () => {
    const store = setup();
    const withExtras = {
      ...rec({ stage: "sent" }),
      query: "QUERY_SECRET_TEXT",
      cardBody: "BODY_SECRET_TEXT",
      userEmail: "user@example.com",
    } as unknown as ExperienceExposureRecord;
    expect(store.record(withExtras)).toEqual({ ok: false, error: "invalid_record" });
    expect(store.record(rec({ workspaceId: "other_ws" }))).toEqual({ ok: false, error: "workspace_mismatch" });
    expect(store.record(rec({ stage: "bogus" as ExperienceExposureRecord["stage"] }))).toEqual({ ok: false, error: "invalid_record" });

    // Valid records store only the strict minimal schema (no query, body, identity).
    store.record(rec({ stage: "matched" }));
    store.record(rec({ stage: "sent" }));
    const text = readAllText(path.join(home!.home, "m8", WS));
    expect(text).not.toContain("QUERY_SECRET_TEXT");
    expect(text).not.toContain("BODY_SECRET_TEXT");
    expect(text).not.toContain("user@example.com");
    const stored = JSON.parse(readFileSync(walkFiles(path.join(home!.home, "m8", WS, "experience", "exposure", "days"))[0], "utf8").split("\n")[0]);
    expect(Object.keys(stored).sort()).toEqual([
      "addedTokens",
      "at",
      "channel",
      "elapsedMs",
      "experienceId",
      "modelRequestOrdinal",
      "reasonCodes",
      "ruleVersion",
      "runId",
      "scenarioGeneration",
      "scenarioId",
      "stage",
      "versionId",
      "workspaceId",
    ]);
  });

  it("runUse: none → matched_only → sent (used=true with title/useRef/vote), shadow and unknown statuses", () => {
    const store = setup();
    expect(store.runUse("sess_1", "run_1")).toEqual({ runId: "run_1", used: false, status: "none", items: [], reasonCodes: [] });

    store.record(rec({ stage: "matched" }));
    store.record(rec({ stage: "rendered" }));
    const matchedOnly = store.runUse("sess_1", "run_1");
    expect(matchedOnly).toMatchObject({ runId: "run_1", used: false, status: "matched_only", items: [] });
    expect(matchedOnly.reasonCodes).toEqual(["selected"]);

    store.record(rec({ stage: "sent" }));
    const sent = store.runUse("sess_1", "run_1");
    expect(sent.used).toBe(true);
    expect(sent.status).toBe("sent");
    expect(sent.items).toHaveLength(1);
    expect(sent.items[0].title).toBe(TITLES.xv_card_a);
    expect(sent.items[0].vote).toBeNull();
    expect(sent.items[0].useRef).toMatch(/^use_[a-f0-9]{24}$/);
    expect(sent.items[0].useRef).toBe(store.useRefFor({ runId: "run_1", modelRequestOrdinal: 1, versionId: "xv_card_a" }));
    expect(sent.reasonCodes).toEqual(["selected"]);

    // Second request in the same run with another version → second item, ordered by ordinal.
    sentRun(store, "run_1", "xv_card_b", 2);
    const multi = store.runUse("sess_1", "run_1");
    expect(multi.items.map((item) => item.title)).toEqual([TITLES.xv_card_a, TITLES.xv_card_b]);
    expect(new Set(multi.items.map((item) => item.useRef)).size).toBe(2);

    // Title lookup returning null hides the item (but usage is still reported).
    const hidden = store.runUse("sess_1", "run_1", () => null);
    expect(hidden.used).toBe(true);
    expect(hidden.items).toEqual([]);
  });

  it("runUse: shadow never counts as used; unknown stage → unknown; audit unavailable → unknown", () => {
    const store = setup();
    store.record(rec({ runId: "run_shadow", stage: "matched", reasonCodes: ["selected", "shadow"] }));
    const shadow = store.runUse("sess_1", "run_shadow");
    expect(shadow).toMatchObject({ runId: "run_shadow", used: false, status: "shadow", items: [] });
    expect(shadow.reasonCodes).toContain("shadow");

    store.record(rec({ runId: "run_unknown", stage: "unknown", reasonCodes: ["timeout"] }));
    expect(store.runUse("sess_1", "run_unknown")).toMatchObject({ used: false, status: "unknown", items: [], reasonCodes: ["timeout"] });

    // No records for run_other → none while audit is healthy.
    expect(store.runUse("sess_1", "run_other").status).toBe("none");

    // Once audit is unavailable, absence of evidence is reported as unknown, never as "none"/"sent".
    store.markAuditUnavailable("test");
    expect(store.isAuditAvailable()).toBe(false);
    expect(store.runUse("sess_1", "run_other")).toMatchObject({ used: false, status: "unknown", items: [] });
    expect(store.runUse("sess_1", "run_other").reasonCodes).toContain("audit_unavailable");
    // Existing proven sent records still report sent.
    sentRun(store, "run_ok");
    expect(store.runUse("sess_1", "run_ok").status).toBe("sent");
    // matched_only records become "unknown" while audit is unavailable (a sent write may have been lost).
    store.record(rec({ runId: "run_matched", stage: "matched" }));
    expect(store.runUse("sess_1", "run_matched")).toMatchObject({ used: false, status: "unknown" });
  });

  it("write failure never throws: returns ok:false, persists AUDIT_UNAVAILABLE, successful writes do not auto-clear it", () => {
    const store = setup();
    const daysDir = path.join(home!.home, "m8", WS, "experience", "exposure", "days");
    mkdirSync(path.dirname(daysDir), { recursive: true });
    writeFileSync(daysDir, "blocker", "utf8"); // days dir is a file → append/mkdir fail

    const failed = store.record(rec({ stage: "matched" }));
    expect(failed.ok).toBe(false);
    expect(store.isAuditAvailable()).toBe(false);
    const marker = path.join(home!.home, "m8", WS, "experience", "exposure", "AUDIT_UNAVAILABLE");
    expect(readFileSync(marker, "utf8")).toContain("record_write_failed");

    // Marker survives restart.
    const restarted = new ExposureStore({ agentHome: home!.home, workspaceId: WS, now: clock.now });
    expect(restarted.isAuditAvailable()).toBe(false);

    // Repair the path: a successful write works but does NOT clear the marker by itself.
    rmSync(daysDir);
    const okAfterRepair = store.record(rec({ stage: "sent" }));
    expect(okAfterRepair).toEqual({ ok: true, deduplicated: false });
    expect(store.isAuditAvailable()).toBe(false);

    // Only an explicit admin clear re-enables injection.
    expect(store.clearAuditUnavailable()).toBe(true);
    expect(store.isAuditAvailable()).toBe(true);
    expect(new ExposureStore({ agentHome: home!.home, workspaceId: WS, now: clock.now }).isAuditAvailable()).toBe(true);
  });
});

describe("T32 feedback: votes, changes, withdrawals, conflicts, flags", () => {
  it("T32 rejects feedback without real sent evidence (no records, matched only, unknown stage, wrong ref)", () => {
    const store = setup();
    const useRef = store.useRefFor({ runId: "run_1", modelRequestOrdinal: 1, versionId: "xv_card_a" });
    expectRuntimeError(() => feedback(store, "run_1", useRef, "useful", "fb_1"), "NOT_FOUND", "no_usage_evidence");

    store.record(rec({ stage: "matched" }));
    store.record(rec({ stage: "rendered" }));
    expectRuntimeError(() => feedback(store, "run_1", useRef, "useful", "fb_1"), "NOT_FOUND", "no_usage_evidence");

    store.record(rec({ runId: "run_uncertain", stage: "unknown", reasonCodes: ["unknown"] }));
    const unknownRef = store.useRefFor({ runId: "run_uncertain", modelRequestOrdinal: 1, versionId: "xv_card_a" });
    expectRuntimeError(() => feedback(store, "run_uncertain", unknownRef, "useful", "fb_2"), "NOT_FOUND", "no_usage_evidence");

    // Sent evidence exists, but the ref belongs to another run / version / ordinal / is malformed.
    store.record(rec({ stage: "sent" }));
    expectRuntimeError(() => feedback(store, "run_1", "use_000000000000000000000000", "useful", "fb_3"), "NOT_FOUND", "no_usage_evidence");
    expectRuntimeError(() => feedback(store, "run_2", useRef, "useful", "fb_4"), "NOT_FOUND", "no_usage_evidence");
    const wrongVersion = store.useRefFor({ runId: "run_1", modelRequestOrdinal: 1, versionId: "xv_card_b" });
    expectRuntimeError(() => feedback(store, "run_1", wrongVersion, "useful", "fb_5"), "NOT_FOUND", "no_usage_evidence");
    const wrongOrdinal = store.useRefFor({ runId: "run_1", modelRequestOrdinal: 2, versionId: "xv_card_a" });
    expectRuntimeError(() => feedback(store, "run_1", wrongOrdinal, "useful", "fb_6"), "NOT_FOUND", "no_usage_evidence");
    expectRuntimeError(() => feedback(store, "run_1", "short", "useful", "fb_7"), "INVALID_COMMAND", "invalid_input");
    expectRuntimeError(
      () => feedback(store, "run_1", useRef, "bogus" as ExperienceFeedbackInput["vote"], "fb_8"),
      "INVALID_COMMAND",
      "invalid_input",
    );
  });

  it("T32 vote useful → change vote → withdraw (clear): replaces without double counting", () => {
    const store = setup();
    sentRun(store, "run_1");
    const view = store.runUse("sess_1", "run_1");
    const useRef = view.items[0].useRef;

    const useful = feedback(store, "run_1", useRef, "useful", "fb_1");
    expect(useful).toEqual({ useRef, vote: "useful", title: TITLES.xv_card_a });
    expect(store.runUse("sess_1", "run_1").items[0].vote).toBe("useful");
    expect(store.reviewFlags("xv_card_a")).toEqual([]);
    expect(store.feedbackConflicts("xv_card_a", clock.now())).toBeNull();

    // Change vote → replaces; no negative flag yet.
    clock.advance(1000);
    const changed = feedback(store, "run_1", useRef, "irrelevant", "fb_2");
    expect(changed.vote).toBe("irrelevant");
    expect(store.runUse("sess_1", "run_1").items[0].vote).toBe("irrelevant");

    const feedbackOnDisk = JSON.parse(readFileSync(path.join(home!.home, "m8", WS, "experience", "feedback", "records.json"), "utf8"));
    expect(Object.keys(feedbackOnDisk.votes)).toEqual([useRef]);
    expect(feedbackOnDisk.votes[useRef]).toMatchObject({ vote: "irrelevant", revision: 2, versionId: "xv_card_a", runId: "run_1" });

    // Single negative vote creates exactly one review flag and never changes cards/revokes.
    const flags = store.reviewFlags("xv_card_a");
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ versionId: "xv_card_a", runId: "run_1", useRef, vote: "irrelevant" });
    expect(flags[0].flagId).toMatch(/^flag_[a-f0-9]{16}$/);
    expect(store.feedbackConflicts("xv_card_a", clock.now())).toBeNull(); // only one run

    // Change to another negative vote updates the same flag (not a second one).
    feedback(store, "run_1", useRef, "outdated", "fb_3");
    expect(store.reviewFlags("xv_card_a")).toHaveLength(1);
    expect(store.reviewFlags("xv_card_a")[0].vote).toBe("outdated");
    expect(feedbackOnDisk.votes[useRef]).toBeDefined();

    // Withdraw.
    const cleared = feedback(store, "run_1", useRef, "clear", "fb_4");
    expect(cleared).toEqual({ useRef, vote: null, title: TITLES.xv_card_a });
    expect(store.runUse("sess_1", "run_1").items[0].vote).toBeNull();
    expect(store.reviewFlags("xv_card_a")).toEqual([]);
    const afterClear = JSON.parse(readFileSync(path.join(home!.home, "m8", WS, "experience", "feedback", "records.json"), "utf8"));
    expect(afterClear.votes[useRef]).toBeUndefined();
  });

  it("T32 feedback is idempotent by requestId; same key with different content conflicts", () => {
    const store = setup();
    sentRun(store, "run_1");
    const useRef = store.runUse("sess_1", "run_1").items[0].useRef;
    const first = feedback(store, "run_1", useRef, "useful", "fb_same");
    expect(feedback(store, "run_1", useRef, "useful", "fb_same")).toEqual(first);
    expectRuntimeError(() => feedback(store, "run_1", useRef, "irrelevant", "fb_same"), "CONFLICT", "request_id_conflict");
    // The conflict did not apply the second vote.
    expect(store.runUse("sess_1", "run_1").items[0].vote).toBe("useful");
    // Replay after restart still returns the original result.
    const restarted = new ExposureStore({ agentHome: home!.home, workspaceId: WS, now: clock.now });
    expect(feedback(restarted, "run_1", useRef, "useful", "fb_same")).toEqual(first);
  });

  it("T32 feedbackConflicts counts distinct runs with negative votes in 7 days (not votes)", () => {
    const store = setup();
    sentRun(store, "run_1");
    sentRun(store, "run_2");
    sentRun(store, "run_3");
    const ref1 = store.runUse("sess_1", "run_1").items[0].useRef;
    const ref2 = store.runUse("sess_1", "run_2").items[0].useRef;
    const ref3 = store.runUse("sess_1", "run_3").items[0].useRef;

    feedback(store, "run_1", ref1, "irrelevant", "fb_1");
    expect(store.feedbackConflicts("xv_card_a", clock.now())).toBeNull();
    // Same run votes negative twice (two negative votes, one run) → still one distinct run.
    feedback(store, "run_1", ref1, "outdated", "fb_2");
    expect(store.feedbackConflicts("xv_card_a", clock.now())).toBeNull();
    // Useful votes never count.
    feedback(store, "run_2", ref2, "useful", "fb_3");
    expect(store.feedbackConflicts("xv_card_a", clock.now())).toBeNull();

    // Second distinct run with a negative vote → conflict.
    clock.advance(1000);
    feedback(store, "run_2", ref2, "contradiction", "fb_4");
    const conflict = store.feedbackConflicts("xv_card_a", clock.now());
    expect(conflict).toEqual({ distinctRuns: 2, reasonCodes: ["feedback_conflict_7d", "contradiction", "outdated"] });

    // Third run pushes the count to 3.
    feedback(store, "run_3", ref3, "irrelevant", "fb_5");
    expect(store.feedbackConflicts("xv_card_a", clock.now())).toEqual({
      distinctRuns: 3,
      reasonCodes: ["feedback_conflict_7d", "contradiction", "irrelevant", "outdated"],
    });

    // Changing a vote to useful removes that run from the negative count.
    feedback(store, "run_3", ref3, "useful", "fb_6");
    expect(store.feedbackConflicts("xv_card_a", clock.now())?.distinctRuns).toBe(2);

    // Window: within 7 days of each vote's last update. run_1's vote is last updated at T0,
    // run_2's at T0+1000; at T0+7d run_1 has left the window leaving a single run → null.
    expect(store.feedbackConflicts("xv_card_a", T0 + 7 * DAY_MS - 1)?.distinctRuns).toBe(2);
    expect(store.feedbackConflicts("xv_card_a", T0 + 7 * DAY_MS)).toBeNull();
    expect(store.feedbackConflicts("xv_card_b", clock.now())).toBeNull();
  });

  it("T32 votes are tracked per useRef (ordinal) and version, with title from the lookup", () => {
    const store = setup();
    sentRun(store, "run_1", "xv_card_a", 1);
    sentRun(store, "run_1", "xv_card_b", 2);
    sentRun(store, "run_1", "xv_card_a", 3);
    const items = store.runUse("sess_1", "run_1").items;
    expect(items).toHaveLength(3);
    const [first, second, third] = items;
    feedback(store, "run_1", first.useRef, "useful", "fb_1");
    feedback(store, "run_1", second.useRef, "outdated", "fb_2");

    const after = store.runUse("sess_1", "run_1").items;
    expect(after.map((item) => [item.title, item.vote])).toEqual([
      [TITLES.xv_card_a, "useful"],
      [TITLES.xv_card_b, "outdated"],
      [TITLES.xv_card_a, null],
    ]);
    expect(store.feedbackConflicts("xv_card_a", clock.now())).toBeNull();
    expect(store.feedbackConflicts("xv_card_b", clock.now())).toBeNull();
    expect(third.vote).toBeNull();
    feedback(store, "run_1", third.useRef, "outdated", "fb_3");
    // Two negative votes on the same version from the same run still count as ONE run.
    expect(store.feedbackConflicts("xv_card_a", clock.now())).toBeNull();
    sentRun(store, "run_2");
    const otherRunRef = store.runUse("sess_1", "run_2").items[0].useRef;
    feedback(store, "run_2", otherRunRef, "outdated", "fb_4");
    expect(store.feedbackConflicts("xv_card_a", clock.now())?.distinctRuns).toBe(2);
  });
});

describe("T33 preference skip_next: once per accepted turn, reset, conflict, restart", () => {
  it("T33 skip_next consumed exactly once, then cleared with a revision bump", () => {
    const store = setup();
    expect(store.peekPreference("sess_1")).toEqual({ sessionId: "sess_1", preference: null, revision: 0 });
    expect(store.consumeSkipNext("sess_1")).toBe(false);

    const set = store.setPreference("sess_1", { preference: "skip_next", requestId: "pref_1", expectedRevision: 0 });
    expect(set).toEqual({ sessionId: "sess_1", preference: "skip_next", revision: 1 });
    expect(store.peekPreference("sess_1")).toEqual(set);

    // First accepted turn consumes it; second does not.
    expect(store.consumeSkipNext("sess_1")).toBe(true);
    expect(store.consumeSkipNext("sess_1")).toBe(false);
    expect(store.peekPreference("sess_1")).toEqual({ sessionId: "sess_1", preference: null, revision: 2 });

    // Different session is independent.
    expect(store.peekPreference("sess_2")).toEqual({ sessionId: "sess_2", preference: null, revision: 0 });
    expect(store.consumeSkipNext("sess_2")).toBe(false);
  });

  it("T33 reset clears a pending skip; idempotent requestId; revision conflict; reuse of requestId with different payload conflicts", () => {
    const store = setup();
    store.setPreference("sess_1", { preference: "skip_next", requestId: "pref_1", expectedRevision: 0 });

    // Same requestId + same payload → original result (revision stays 1).
    expect(store.setPreference("sess_1", { preference: "skip_next", requestId: "pref_1", expectedRevision: 0 })).toEqual({
      sessionId: "sess_1",
      preference: "skip_next",
      revision: 1,
    });
    expect(store.peekPreference("sess_1").revision).toBe(1);
    expectRuntimeError(
      () => store.setPreference("sess_1", { preference: "reset", requestId: "pref_1", expectedRevision: 0 }),
      "CONFLICT",
      "request_id_conflict",
    );
    const errRevision = expectRuntimeError(
      () => store.setPreference("sess_1", { preference: "reset", requestId: "pref_2", expectedRevision: 0 }),
      "CONFLICT",
      "revision_conflict",
    );
    expect(errRevision.details.currentRevision).toBe(1);

    const reset = store.setPreference("sess_1", { preference: "reset", requestId: "pref_3", expectedRevision: 1 });
    expect(reset).toEqual({ sessionId: "sess_1", preference: null, revision: 2 });
    expect(store.consumeSkipNext("sess_1")).toBe(false);

    // Without expectedRevision the PUT is accepted against the latest revision.
    const again = store.setPreference("sess_1", { preference: "skip_next", requestId: "pref_4" });
    expect(again).toEqual({ sessionId: "sess_1", preference: "skip_next", revision: 3 });
    expect(store.consumeSkipNext("sess_1")).toBe(true);
    expect(store.peekPreference("sess_1")).toEqual({ sessionId: "sess_1", preference: null, revision: 4 });
  });

  it("T33 preference persists across restart and rejects unsafe session ids", () => {
    const store = setup();
    store.setPreference("sess_persist", { preference: "skip_next", requestId: "pref_1" });
    const restarted = new ExposureStore({ agentHome: home!.home, workspaceId: WS, now: clock.now });
    expect(restarted.peekPreference("sess_persist")).toEqual({ sessionId: "sess_persist", preference: "skip_next", revision: 1 });
    expect(restarted.consumeSkipNext("sess_persist")).toBe(true);
    expect(restarted.consumeSkipNext("sess_persist")).toBe(false);

    expectRuntimeError(() => store.setPreference("../escape", { preference: "skip_next", requestId: "x" }), "INVALID_COMMAND", "invalid_session_id");
    expectRuntimeError(() => store.setPreference("sess/1", { preference: "skip_next", requestId: "x" }), "INVALID_COMMAND", "invalid_session_id");
    expectRuntimeError(
      () => store.setPreference("sess_1", { preference: "always" as "skip_next", requestId: "x" }),
      "INVALID_COMMAND",
      "invalid_input",
    );
  });
});

describe("exposure retention pruning", () => {
  it("prunes detail records past retentionDays, keeps aggregates for 90 days, then prunes aggregates too", () => {
    const store = setup();
    const base = T0;
    const later = base + 20 * DAY_MS;
    // Old run at base.
    store.record(rec({ runId: "run_old", stage: "matched", at: base }));
    store.record(rec({ runId: "run_old", stage: "sent", at: base }));
    // New run 20 days later.
    store.record(rec({ runId: "run_new", stage: "sent", at: later }));

    expect(store.usageStats("xv_card_a")).toMatchObject({ matched: 1, sent: 2, lastUsedAt: later });

    // Detail cutoff = later + 1s - 14d → old records removed, new kept; aggregates still include both (within 90d).
    const first = store.prune(later + 1000, 14);
    expect(first.removedRecords).toBe(2);
    expect(first.removedAggregateDays).toBe(0);
    expect(store.lastUsedAt("xv_card_a")).toBe(later);
    expect(store.usageStats("xv_card_a")).toMatchObject({ matched: 1, sent: 2, lastUsedAt: later });

    // Day buckets older than 90 days are dropped; the new record's detail is also beyond 14 days.
    const now2 = later + 91 * DAY_MS;
    const second = store.prune(now2, 14);
    expect(second.removedRecords).toBe(1);
    expect(second.removedAggregateDays).toBe(2);
    expect(store.usageStats("xv_card_a")).toMatchObject({ matched: 0, sent: 0 });
    expect(AGGREGATE_RETENTION_DAYS).toBe(90);
    // A fresh store sees the same pruned state on disk.
    const restarted = new ExposureStore({ agentHome: home!.home, workspaceId: WS, now: clock.now });
    expect(restarted.usageStats("xv_card_a").sent).toBe(0);
    expect(restarted.runUse("sess_1", "run_new")).toMatchObject({ status: "none", items: [] });
  });

  it("prunes old feedback votes, review flags and stale preference files with the detail window", () => {
    const store = setup();
    sentRun(store, "run_1");
    const useRef = store.runUse("sess_1", "run_1").items[0].useRef;
    feedback(store, "run_1", useRef, "irrelevant", "fb_1");
    store.setPreference("sess_1", { preference: "skip_next", requestId: "pref_1" });
    expect(store.reviewFlags("xv_card_a")).toHaveLength(1);

    clock.advance(5 * DAY_MS);
    const kept = store.prune(clock.now(), 14);
    expect(kept).toMatchObject({ removedRecords: 0, removedVotes: 0, removedFlags: 0, removedPreferences: 0 });
    expect(store.reviewFlags("xv_card_a")).toHaveLength(1);

    clock.advance(10 * DAY_MS); // 15 days after votes/flags/preference
    const pruned = store.prune(clock.now(), 14);
    expect(pruned.removedRecords).toBe(3);
    expect(pruned.removedVotes).toBe(1);
    expect(pruned.removedFlags).toBe(1);
    expect(pruned.removedPreferences).toBe(1);
    expect(store.reviewFlags("xv_card_a")).toEqual([]);
    expect(store.peekPreference("sess_1")).toEqual({ sessionId: "sess_1", preference: null, revision: 0 });
    expectRuntimeError(() => store.prune(clock.now(), 0), "INVALID_COMMAND", "invalid_retention_days");
  });

  it("uses a custom shorter retention (e.g. shorter grant validity) when requested", () => {
    const store = setup();
    sentRun(store, "run_1", "xv_card_a", 1, T0);
    clock.set(T0 + 3 * DAY_MS);
    sentRun(store, "run_2", "xv_card_a", 1, T0 + 3 * DAY_MS);
    const pruned = store.prune(T0 + 3 * DAY_MS + 1000, 2);
    expect(pruned.removedRecords).toBe(3); // run_1 records (3 days old) removed; run_2 kept
    expect(store.runUse("sess_1", "run_1")).toMatchObject({ status: "none" });
    expect(store.runUse("sess_1", "run_2").status).toBe("sent");
  });
});

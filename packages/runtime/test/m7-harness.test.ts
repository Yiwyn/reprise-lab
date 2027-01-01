import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { EvolutionRun } from "@reprise-lab/protocol";
import { DiscoveryRun } from "../src/index.js";
import {
  canonicalizeIds,
  createM7Harness,
  deferred,
  hashTree,
  textReply,
  waitFor,
} from "./helpers/m7-harness.js";

async function expectDeterministic<T>(run: () => Promise<T> | T): Promise<T> {
  const first = await run();
  const second = await run();
  expect(canonicalizeIds(first)).toEqual(canonicalizeIds(second));
  return first;
}

describe("M7 shared test harness (F03)", () => {
  it("injects the clock, records ordered calls/task ids/usage (including missing usage) and rebuilds EvalCenter from disk", async () => {
    const h = createM7Harness({ startMs: Date.UTC(2026, 0, 1, 9, 0, 0) });
    try {
      const scenario = h.scenarios.create({ id: "h-scn", name: "Harness", model: "mock/mock-1" });
      expect(scenario.createdAt).toBe(h.clock.now());
      expect(scenario.updatedAt).toBe(h.clock.now());

      const suite = h.center.createSuite({
        id: "h-suite",
        name: "Harness suite",
        tasks: [
          { id: "t1", prompt: "HARNESS_T1", checks: [{ type: "contains", value: "GOOD" }] },
          { id: "t2", prompt: "HARNESS_T2", checks: [{ type: "contains", value: "GOOD" }] },
        ],
      });
      expect(suite.createdAt).toBe(h.clock.now());
      h.clock.advance(1000);
      h.kernel
        .on(
          "HARNESS_T1",
          () => {
            h.clock.advance(25);
            return textReply("GOOD", { totalTokens: 30, inputTokens: 20, outputTokens: 10 });
          },
          { times: 1 },
        )
        .on(
          "HARNESS_T2",
          () => {
            h.clock.advance(75);
            return textReply("BAD"); // missing usage on purpose
          },
          { times: 1 },
        );

      const run = await h.center.runEval({ suiteId: "h-suite" });
      expect(run.status).toBe("completed");
      expect(run.results.map((result) => result.taskId)).toEqual(["t1", "t2"]);
      expect(run.results.map((result) => result.score)).toEqual([1, 0]);
      expect(run.results.map((result) => result.durationMs)).toEqual([25, 75]);
      expect(run.results[0]?.usage).toEqual({ totalTokens: 30, inputTokens: 20, outputTokens: 10 });
      expect(run.results[1]?.usage).toBeUndefined();
      expect(run.usage).toEqual({ totalTokens: 30, avgTokensPerTask: 30 });
      expect(h.kernel.callCount).toBe(2);
      expect(h.kernel.trace()).toEqual([
        {
          seq: 1,
          prompt: "HARNESS_T1",
          promptAppend: undefined,
          model: undefined,
          stopReason: "completed",
          aborted: false,
          usageReported: true,
          defaulted: false,
          mcpReplayCount: 0,
        },
        {
          seq: 2,
          prompt: "HARNESS_T2",
          promptAppend: undefined,
          model: undefined,
          stopReason: "completed",
          aborted: false,
          usageReported: false,
          defaulted: false,
          mcpReplayCount: 0,
        },
      ]);

      // Job timestamps also come from the injected clock.
      const jobStartedAt = h.clock.now();
      h.kernel.on(
        "HARNESS_T2",
        () => {
          h.clock.advance(10);
          return textReply("GOOD");
        },
        { times: 1 },
      );
      const job = h.center.runEvalAsync({ suiteId: "h-suite" });
      expect(job.createdAt).toBe(jobStartedAt);
      const jobDone = await h.center.waitForJob(job.id);
      expect(jobDone.status).toBe("completed");
      expect(jobDone.startedAt).toBe(jobStartedAt);
      expect(jobDone.finishedAt).toBe(jobStartedAt + 10);
      // First task had no remaining script this time: defaulted reply with missing usage.
      expect(h.kernel.calls[2]).toMatchObject({ seq: 3, prompt: "HARNESS_T1", defaulted: true, usageReported: false });
      expect(h.kernel.calls[3]).toMatchObject({ seq: 4, prompt: "HARNESS_T2", defaulted: false, usageReported: false });
      expect(h.kernel.callCount).toBe(4);

      // Rebuild EvalCenter from the same directories with a fresh kernel: state survives, zero new calls.
      const previousKernel = h.kernel;
      const runsBefore = h.store.listRuns().map((item) => item.id);
      const suitesBefore = h.store.listSuites().map((item) => item.id);
      const rebuilt = h.restart({ freshKernel: true });
      expect(h.kernel).not.toBe(previousKernel);
      expect(previousKernel.callCount).toBe(4);
      expect(h.kernel.callCount).toBe(0);
      expect(rebuilt.listRuns().map((item) => item.id)).toEqual(runsBefore);
      expect(rebuilt.listSuites().map((item) => item.id)).toEqual(suitesBefore);
      expect(rebuilt.getSuite("h-suite").tasks.map((task) => task.id)).toEqual(["t1", "t2"]);
    } finally {
      h.dispose();
    }
  });

  it("reproduces task failures and failed jobs deterministically", async () => {
    await expectDeterministic(async () => {
      const h = createM7Harness({ startMs: Date.UTC(2026, 0, 1, 9, 0, 0) });
      try {
        h.center.createSuite({
          id: "fail-suite",
          name: "失败样本",
          tasks: [
            { id: "t-ok", prompt: "OK_PROMPT", checks: [{ type: "contains", value: "GOOD" }] },
            { id: "t-fail", prompt: "FAIL_PROMPT", checks: [{ type: "contains", value: "GOOD" }] },
          ],
        });
        h.kernel
          .on("OK_PROMPT", textReply("GOOD", { totalTokens: 5 }), { times: 1 })
          .on("FAIL_PROMPT", { stopReason: "error", error: "boom", finalText: "", toolCalls: [] }, { times: 1 });

        const run = await h.center.runEval({ suiteId: "fail-suite" });
        expect(run.status).toBe("completed");
        expect(run.passed).toBe(false);
        expect(run.results[1]?.error).toContain("boom");
        expect(run.results[1]?.passed).toBe(false);

        // A runner throwing inside a persisted job marks the job failed with a clear error.
        const failedJob = h.center.enqueueJob(
          "eval_run",
          async () => {
            throw new Error("synthetic job failure");
          },
          { targetId: "fail-suite" },
        );
        const failedDone = await h.center.waitForJob(failedJob.id);
        expect(failedDone.status).toBe("failed");
        expect(failedDone.error).toBe("synthetic job failure");
        expect(failedDone.finishedAt).toBe(h.clock.now());

        // runEvalAsync stores the result ref even when a task errored (task error is business evidence, not a job crash).
        h.kernel.on("OK_PROMPT", textReply("GOOD"), { times: 1 }).on("FAIL_PROMPT", { stopReason: "error", error: "boom", finalText: "", toolCalls: [] }, { times: 1 });
        const asyncJob = h.center.runEvalAsync({ suiteId: "fail-suite" });
        const asyncDone = await h.center.waitForJob(asyncJob.id);
        expect(asyncDone.status).toBe("completed");
        expect(asyncDone.resultRef?.kind).toBe("eval_run");

        return {
          run: {
            status: run.status,
            passed: run.passed,
            score: run.score,
            results: run.results.map((result) => ({
              taskId: result.taskId,
              passed: result.passed,
              score: result.score,
              error: result.error ?? null,
              usage: result.usage ?? null,
            })),
          },
          failedJob: { status: failedDone.status, error: failedDone.error, resultRef: failedDone.resultRef ?? null },
          asyncJob: { status: asyncDone.status, resultKind: asyncDone.resultRef?.kind ?? null },
          calls: h.kernel.trace(),
        };
      } finally {
        h.dispose();
      }
    });
  });

  it("reproduces cancellation with AbortSignal deterministically (queued zero-call cancel and running cancel)", async () => {
    await expectDeterministic(async () => {
      const h = createM7Harness({ startMs: Date.UTC(2026, 0, 1, 9, 0, 0) });
      try {
        h.center.createSuite({
          id: "slow-suite",
          name: "取消样本",
          tasks: [{ id: "slow", prompt: "SLOW_PROMPT", checks: [{ type: "contains", value: "GOOD" }] }],
        });

        // Running job cancelled while the fake kernel is blocked.
        const gate = h.kernel.hold("SLOW_PROMPT");
        const job = h.center.runEvalAsync({ suiteId: "slow-suite" });
        const call = await gate.waitUntilEntered();
        expect(call.prompt).toBe("SLOW_PROMPT");
        expect(h.center.getJob(job.id).status).toBe("running");
        h.clock.advance(500);
        const cancelled = h.center.cancelJob(job.id);
        expect(cancelled.status).toBe("cancelled");
        expect(cancelled.finishedAt).toBe(h.clock.now());
        const done = await h.center.waitForJob(job.id);
        expect(done.status).toBe("cancelled");
        expect(done.resultRef).toBeUndefined();
        await waitFor(() => h.kernel.calls.some((entry) => entry.aborted), { label: "kernel observed abort" });
        expect(h.kernel.calls[0]).toMatchObject({ seq: 1, prompt: "SLOW_PROMPT", aborted: true, stopReason: "aborted" });
        const runsAfterCancel = h.center.listRuns();
        expect(runsAfterCancel).toHaveLength(1);
        expect(runsAfterCancel[0]).toMatchObject({ status: "failed", error: "已取消", results: [] });

        // Queued evolution job cancelled before it starts: zero kernel calls, evolution finalized as cancelled.
        h.center.createSuite({
          id: "queued-evo-suite",
          name: "排队取消样本",
          tasks: [{ id: "q", prompt: "QUEUED_PROMPT", checks: [{ type: "contains", value: "GOOD" }] }],
        });
        const firstGate = h.kernel.hold("BLOCKER_PROMPT");
        const blockerSuiteId = "blocker-suite";
        h.center.createSuite({
          id: blockerSuiteId,
          name: "占位作业",
          tasks: [{ id: "b", prompt: "BLOCKER_PROMPT", checks: [{ type: "contains", value: "GOOD" }] }],
        });
        const blockerJob = h.center.runEvalAsync({ suiteId: blockerSuiteId });
        await firstGate.waitUntilEntered();
        const queuedJob = h.center.enqueueJob("eval_run", async () => ({ kind: "eval_run", id: "never" }), { targetId: "queued" });
        const queuedCancelled = h.center.cancelJob(queuedJob.id);
        expect(queuedCancelled.status).toBe("cancelled");
        const queuedDone = await h.center.waitForJob(queuedJob.id);
        expect(queuedDone.status).toBe("cancelled");
        const callsBeforeUnblock = h.kernel.callCount;

        firstGate.release(textReply("GOOD"));
        const blockerDone = await h.center.waitForJob(blockerJob.id);
        expect(blockerDone.status).toBe("completed");
        expect(callsBeforeUnblock).toBe(2); // blocker + cancelled running run; queued job never called the kernel

        return {
          job: { status: done.status, resultRef: done.resultRef ?? null },
          run: runsAfterCancel.map((run) => ({ status: run.status, error: run.error ?? null, tasks: run.results.length })),
          queued: { status: queuedDone.status, resultRef: queuedDone.resultRef ?? null },
          blocker: blockerDone.status,
          calls: h.kernel.trace().map((entry) => ({ seq: entry.seq, prompt: entry.prompt, aborted: entry.aborted, stopReason: entry.stopReason })),
          runs: h.center.listRuns().map((run) => ({ status: run.status, error: run.error ?? null, results: run.results.map((result) => ({ taskId: result.taskId, score: result.score })) })),
        };
      } finally {
        h.dispose();
      }
    });
  });

  it("reconciles interrupted jobs, analyses, diagnosis stages and evolutions deterministically on restart with no new model calls", async () => {
    await expectDeterministic(async () => {
      const h = createM7Harness({ startMs: Date.UTC(2026, 0, 1, 9, 0, 0) });
      try {
        h.scenarios.create({ id: "int-scn", name: "中断场景", model: "mock/mock-1" });
        const cycle = h.center.createCycle({ scenarioId: "int-scn", sessionId: "sess_int", title: "中断循环" });
        h.center.beginCycleAnalysis(cycle.id);
        h.store.saveDiagnosis({
          id: "diag_interrupt",
          scenarioId: "int-scn",
          source: { sessionId: "sess_int" },
          summary: "中断诊断",
          findings: [],
          createdAt: h.clock.now(),
          generationStage: { phase: "reflection", message: "生成候选中", updatedAt: h.clock.now() },
        });
        h.store.saveJob({
          id: "job_interrupt_running",
          kind: "eval_run",
          status: "running",
          targetId: "suite_x",
          createdAt: h.clock.now() - 100,
          startedAt: h.clock.now() - 50,
        });
        h.store.saveEvolution({
          id: "evo_interrupt",
          suiteId: "suite_x",
          mcpMock: false,
          status: "running",
          objective: { metrics: ["editableScore"] },
          budget: {},
          generation: 1,
          candidates: [],
          frontier: [],
          stage: { phase: "baseline", message: "评测基线", updatedAt: h.clock.now() },
          events: [],
          startedAt: h.clock.now() - 200,
        } as unknown as EvolutionRun);

        expect(h.center.getCycle(cycle.id).status).toBe("analyzing");
        expect(h.center.getDiagnosis("diag_interrupt").generationStage).toBeDefined();

        h.clock.advance(1000);
        const restartAt = h.clock.now();
        const rebuilt = h.restart({ freshKernel: true });
        expect(h.kernel.callCount).toBe(0);

        const job = rebuilt.getJob("job_interrupt_running");
        expect(job.status).toBe("failed");
        expect(job.error).toBe("上次进程中断，作业未完成");
        expect(job.finishedAt).toBe(restartAt);

        expect(rebuilt.getDiagnosis("diag_interrupt").generationStage).toBeUndefined();

        const restoredCycle = rebuilt.getCycle(cycle.id);
        expect(restoredCycle.status).toBe("draft");
        expect(restoredCycle.analysisOperationId).toBeUndefined();
        expect(restoredCycle.events.some((event) => event.kind === "analysis.interrupted")).toBe(true);

        const evolution = rebuilt.getEvolution("evo_interrupt");
        expect(evolution.status).toBe("failed");
        expect(evolution.stopReason).toBe("failed");
        expect(evolution.stage).toBeUndefined();
        expect(evolution.finishedAt).toBe(restartAt);
        expect(evolution.events?.some((event) => event.message.includes("演化中断"))).toBe(true);

        // Second startup over the repaired state writes nothing.
        const hashAfterFirstRecovery = hashTree(h.agentHome);
        h.restart({ freshKernel: false });
        expect(hashTree(h.agentHome)).toEqual(hashAfterFirstRecovery);
        expect(h.kernel.callCount).toBe(0);

        return {
          job: { status: job.status, error: job.error, finishedAt: job.finishedAt },
          diagnosisStageCleared: rebuilt.getDiagnosis("diag_interrupt").generationStage === undefined,
          cycle: {
            status: restoredCycle.status,
            analysisOperationId: restoredCycle.analysisOperationId ?? null,
            eventKinds: restoredCycle.events.map((event) => event.kind),
            timestamps: restoredCycle.events.map((event) => event.ts),
          },
          evolution: {
            status: evolution.status,
            stopReason: evolution.stopReason ?? null,
            stageCleared: evolution.stage === undefined,
            finishedAt: evolution.finishedAt,
            eventMessages: (evolution.events ?? []).map((event) => event.message),
          },
        };
      } finally {
        h.dispose();
      }
    });
  });

  it("reproduces cross-UTC-day discovery quota and dedupe deterministically with the injected clock", async () => {
    const result = await expectDeterministic(async () => {
      const h = createM7Harness({ startMs: Date.UTC(2026, 0, 15, 23, 59, 0) });
      try {
        h.scenarios.create({
          id: "disc-on",
          name: "发现开启",
          model: "mock/mock-1",
          policy: { mode: "assist", allowedSources: ["web"], maxStartsPerUtcDay: 3 },
        });
        h.scenarios.create({ id: "disc-off", name: "发现关闭", model: "mock/mock-1" });
        const observe = (scenarioId: string, objectKey: string, sessionId: string, runId: string) => {
          h.clock.advance(100);
          const evidence = new DiscoveryRun(runId, h.clock.now()).evidence([`不对，订单 ${objectKey} 状态错了`])!;
          return h.center.recordDiscoveryEvidence(scenarioId, sessionId, evidence, {
            entryId: `e_${runId}`,
            source: "web",
          });
        };
        const firstDay: Array<boolean> = [];
        for (let i = 1; i <= 4; i++) {
          observe("disc-on", `K-${i}`, `sess_${i}_a`, `run_${i}_a`);
          firstDay.push(Boolean(observe("disc-on", `K-${i}`, `sess_${i}_b`, `run_${i}_b`).cycle));
        }
        expect(firstDay).toEqual([true, true, true, false]); // daily quota of 3
        expect(observe("disc-off", "K-9", "sess_off", "run_off").ignored).toBe(true);

        const dayBefore = h.clock.day();
        const midnight = h.clock.advanceToNextUtcDay();
        expect(new Date(midnight).toISOString()).toBe("2026-01-16T00:00:00.000Z");
        expect(h.clock.day()).toBe(dayBefore + 1);

        observe("disc-on", "K-5", "sess_5a", "run_5a");
        const nextDay = observe("disc-on", "K-5", "sess_5b", "run_5b").cycle;
        expect(nextDay).toBeDefined();
        expect(nextDay?.createdAt).toBe(midnight + 200);
        expect(nextDay?.status).toBe("draft");
        // Exact same session+run+event is still deduplicated on the new UTC day.
        const duplicate = observe("disc-on", "K-5", "sess_5b", "run_5b");
        expect(duplicate.duplicate).toBe(true);

        const beforeRestart = h.center.listCycles();
        expect(beforeRestart).toHaveLength(4);
        const rebuilt = h.restart({ freshKernel: true });
        expect(rebuilt.listCycles().map((cycle) => cycle.id).sort()).toEqual(beforeRestart.map((cycle) => cycle.id).sort());
        expect(h.kernel.callCount).toBe(0); // discovery never calls a model

        return {
          firstDay,
          midnight,
          nextDayCreated: Boolean(nextDay),
          cycles: rebuilt.listCycles().map((cycle) => ({
            title: cycle.title,
            status: cycle.status,
            createdAt: cycle.createdAt,
            discovery: cycle.source.discovery ?? null,
          })),
          calls: h.kernel.trace(),
        };
      } finally {
        h.dispose();
      }
    });
    expect(result.calls).toEqual([]);
  });

  it("reproduces concurrent requests deterministically while the job queue stays serial", async () => {
    await expectDeterministic(async () => {
      let concurrentSnapshot: unknown;
      const h = createM7Harness({ startMs: Date.UTC(2026, 0, 1, 9, 0, 0) });
      try {
        h.center.createSuite({
          id: "conc-suite",
          name: "并发样本",
          tasks: [{ id: "c1", prompt: "CONCURRENT_PROMPT", checks: [{ type: "contains", value: "GOOD" }] }],
        });
        let arrived = 0;
        const bothArrived = deferred<void>();
        h.kernel.on("CONCURRENT_PROMPT", async () => {
          arrived += 1;
          if (arrived === 2) bothArrived.resolve();
          await bothArrived.promise;
          return textReply("GOOD", { totalTokens: 7 });
        });
        const [runA, runB] = await Promise.all([
          h.center.runEval({ suiteId: "conc-suite" }),
          h.center.runEval({ suiteId: "conc-suite" }),
        ]);
        expect(runA.status).toBe("completed");
        expect(runB.status).toBe("completed");
        expect(runA.id).not.toBe(runB.id);
        expect(runA.results[0]?.score).toBe(1);
        expect(runB.results[0]?.score).toBe(1);
        expect(h.kernel.callCount).toBe(2);
        expect(h.kernel.maxConcurrency).toBe(2);
        expect(h.kernel.calls.map((call) => call.seq)).toEqual([1, 2]);
        expect(runA.usage).toEqual({ totalTokens: 7, avgTokensPerTask: 7 });
        concurrentSnapshot = {
          runs: [runA, runB]
            .map((run) => ({ id: run.id, status: run.status, score: run.score, usage: run.usage ?? null, taskScores: run.results.map((r) => r.score) }))
            .sort((a, b) => a.id.localeCompare(b.id)),
          maxConcurrency: h.kernel.maxConcurrency,
          calls: h.kernel.trace(),
        };
      } finally {
        h.dispose();
      }

      // Two async job requests queued at once run serially and in enqueue order.
      const jobsHarness = createM7Harness({ startMs: Date.UTC(2026, 0, 1, 9, 0, 0) });
      try {
        jobsHarness.center.createSuite({
          id: "serial-suite",
          name: "串行样本",
          tasks: [{ id: "s1", prompt: "SERIAL_PROMPT", checks: [{ type: "contains", value: "GOOD" }] }],
        });
        jobsHarness.kernel.on("SERIAL_PROMPT", () => {
          jobsHarness.clock.advance(5);
          return textReply("SERIAL_GOOD", { totalTokens: 3 });
        });
        const job1 = jobsHarness.center.runEvalAsync({ suiteId: "serial-suite" });
        const job2 = jobsHarness.center.runEvalAsync({ suiteId: "serial-suite" });
        const [done1, done2] = await Promise.all([
          jobsHarness.center.waitForJob(job1.id),
          jobsHarness.center.waitForJob(job2.id),
        ]);
        expect(done1.status).toBe("completed");
        expect(done2.status).toBe("completed");
        expect(jobsHarness.kernel.maxConcurrency).toBe(1);
        expect(jobsHarness.kernel.callCount).toBe(2);
        expect(done1.id).not.toBe(done2.id);
        expect(done1.createdAt).toBeLessThanOrEqual(done2.createdAt);
        return {
          concurrent: concurrentSnapshot,
          serial: {
            jobs: [
              { id: done1.id, status: done1.status, createdAt: done1.createdAt, startedAt: done1.startedAt ?? null, finishedAt: done1.finishedAt ?? null },
              { id: done2.id, status: done2.status, createdAt: done2.createdAt, startedAt: done2.startedAt ?? null, finishedAt: done2.finishedAt ?? null },
            ],
            maxConcurrency: jobsHarness.kernel.maxConcurrency,
            calls: jobsHarness.kernel.trace(),
            runs: jobsHarness.center.listRuns().map((run) => ({ id: run.id, status: run.status, score: run.score })),
          },
        };
      } finally {
        jobsHarness.dispose();
      }
    });
  });

  it("keeps the fixture workspace copy helper honest (sanity check of hashTree on a small dir)", () => {
    const h = createM7Harness();
    try {
      const first = hashTree(h.agentHome);
      expect(first).toEqual({});
      const file = path.join(h.agentHome, "evals", "cycles", "cyc_x.json");
      // write through the store to exercise atomicWrite paths
      h.store.saveCycle({
        id: "cyc_x",
        title: "x",
        scenarioId: "s",
        source: { sessionId: "sess" },
        evolutionIds: [],
        proposalIds: [],
        workingBaselineRunIds: {},
        status: "draft",
        events: [],
        createdAt: 1,
        updatedAt: 1,
      });
      expect(readFileSync(file, "utf8")).toContain('"id": "cyc_x"');
      expect(Object.keys(hashTree(h.agentHome))).toContain("evals/cycles/cyc_x.json");
    } finally {
      h.dispose();
    }
  });
});

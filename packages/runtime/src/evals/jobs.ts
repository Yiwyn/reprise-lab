// ---------------------------------------------------------------------------
// Eval async jobs (Phase 1 foundation): persisted job records for long-running
// platform-side work (eval runs / proposal evaluation). Jobs are executed one
// at a time; cancellation marks the job cancelled and aborts its signal.
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import type { EvalJob, EvalJobKind, EvalJobStatus } from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";
import type { EvalStore } from "./store.js";

function genJobId(): string {
  return `job_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

function isTerminal(status: EvalJobStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export interface EvalJobContext {
  jobId: string;
  signal: AbortSignal;
  progress(done: number, total: number, message?: string): void;
}

export interface EvalJobResultRef {
  kind: string;
  id: string;
}

type JobRunner = (ctx: EvalJobContext) => Promise<EvalJobResultRef>;

export interface EvalJobManagerOptions {
  /** Clock hook (tests / F03 harness). Defaults to Date.now. */
  now?: () => number;
}

export class EvalJobManager {
  private readonly store: EvalStore;
  private readonly nowFn: () => number;
  private readonly controllers = new Map<string, AbortController>();
  private readonly cancelled = new Set<string>();
  private readonly running = new Map<string, Promise<EvalJob>>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(store: EvalStore, options: EvalJobManagerOptions = {}) {
    this.store = store;
    this.nowFn = options.now ?? (() => Date.now());
    // Mark jobs left non-terminal by a previous process as failed.
    for (const job of store.listJobs()) {
      if (!isTerminal(job.status)) {
        store.saveJob({ ...job, status: "failed", error: "上次进程中断，作业未完成", finishedAt: this.now() });
      }
    }
  }

  private now(): number {
    return this.nowFn();
  }

  list(): EvalJob[] {
    return this.store.listJobs();
  }

  get(id: string): EvalJob {
    const job = this.store.getJob(id);
    if (!job) throw new RuntimeError("NOT_FOUND", `评测作业不存在：${id}`);
    return job;
  }

  enqueue(
    kind: EvalJobKind,
    runner: JobRunner,
    meta: {
      cycleId?: string;
      targetId: string;
      /** Pre-allocated job id so attempt/receipt/job can persist the same id at registration. */
      jobId?: string;
      /** Automation operation key persisted together with the job id. */
      operationKey?: string;
      /** Automation attempt revision persisted together with jobId/operationKey. */
      attemptRevision?: number;
    },
  ): EvalJob {
    const jobId = meta.jobId ?? genJobId();
    if (!SAFE_JOB_ID.test(jobId)) throw new RuntimeError("INVALID_COMMAND", `作业 ID 无效：${jobId}`);
    const existing = this.store.getJob(jobId);
    if (existing) {
      // Recovery may re-register an interrupted queued job that never started; never overwrite
      // a job that actually ran or completed.
      if (!(existing.status === "failed" && existing.startedAt === undefined)) {
        throw new RuntimeError("INVALID_STATE", `作业已存在：${jobId}`);
      }
    }
    const job: EvalJob = {
      id: jobId,
      kind,
      status: "queued",
      ...(meta.cycleId ? { cycleId: meta.cycleId } : {}),
      targetId: meta.targetId,
      ...(meta.operationKey ? { operationKey: meta.operationKey } : {}),
      ...(meta.attemptRevision !== undefined ? { attemptRevision: meta.attemptRevision } : {}),
      createdAt: this.now(),
    };
    this.store.saveJob(job);
    const controller = new AbortController();
    this.controllers.set(job.id, controller);
    const task = this.chain
      .then(() => this.execute(job, runner, controller))
      .finally(() => {
        // Release per-job bookkeeping once the runner (or its early cancel return) settles.
        this.controllers.delete(job.id);
        this.cancelled.delete(job.id);
        this.running.delete(job.id);
      });
    this.chain = task.catch(() => undefined);
    this.running.set(job.id, task);
    return job;
  }

  /** True while the job's queued/executing promise (including cancellation unwinding) is still alive. */
  isInFlight(id: string): boolean {
    return this.running.has(id);
  }

  private save(job: EvalJob): EvalJob {
    this.store.saveJob(job);
    return job;
  }

  private async execute(job: EvalJob, runner: JobRunner, controller: AbortController): Promise<EvalJob> {
    if (this.cancelled.has(job.id)) return this.get(job.id);
    let current: EvalJob = { ...job, status: "running", startedAt: this.now() };
    this.save(current);
    const ctx: EvalJobContext = {
      jobId: job.id,
      signal: controller.signal,
      progress: (done, total, message) => {
        if (this.cancelled.has(job.id)) return;
        current = { ...current, progress: { done, total, ...(message ? { message } : {}) } };
        this.save(current);
      },
    };
    try {
      const resultRef = await runner(ctx);
      if (this.cancelled.has(job.id) || controller.signal.aborted) {
        return this.finishCancelled(job.id);
      }
      current = { ...current, status: "completed", resultRef, finishedAt: this.now() };
      return this.save(current);
    } catch (err) {
      if (this.cancelled.has(job.id) || controller.signal.aborted) {
        return this.finishCancelled(job.id);
      }
      current = {
        ...current,
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
        finishedAt: this.now(),
      };
      return this.save(current);
    } finally {
      this.controllers.delete(job.id);
    }
  }

  private finishCancelled(id: string): EvalJob {
    const existing = this.get(id);
    if (existing.status === "cancelled") return existing;
    const next: EvalJob = { ...existing, status: "cancelled", finishedAt: existing.finishedAt ?? this.now() };
    return this.save(next);
  }

  cancel(id: string): EvalJob {
    const job = this.get(id);
    if (isTerminal(job.status)) return job;
    this.cancelled.add(id);
    this.controllers.get(id)?.abort();
    const next: EvalJob = { ...job, status: "cancelled", finishedAt: this.now() };
    return this.save(next);
  }

  /**
   * Wait until the job's queued/executing promise has actually exited (including cancellation
   * unwinding). A cancelled job record may be terminal while its runner is still in flight.
   */
  async waitForExit(id: string): Promise<EvalJob> {
    const running = this.running.get(id);
    if (running) await running.catch(() => undefined);
    return this.get(id);
  }

  /** Resolve once the job reaches a terminal state (or immediately when already terminal). */
  async wait(id: string): Promise<EvalJob> {
    const job = this.get(id);
    if (isTerminal(job.status)) return job;
    const running = this.running.get(id);
    if (running) {
      await running.catch(() => undefined);
      return this.get(id);
    }
    // Queued but not yet registered as running (should not happen with enqueue); poll briefly.
    for (let i = 0; i < 100 && !isTerminal(this.get(id).status); i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    return this.get(id);
  }
}

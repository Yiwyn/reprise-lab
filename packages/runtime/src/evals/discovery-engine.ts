// ---------------------------------------------------------------------------
// M7.3 D02 — signal ingestion, deterministic issue grouping, audited review
// actions, and intent/link-protected draft cycle creation.
//
// No model calls and no second listener: callers feed evidence from the live
// run's DiscoveryRun and explicit feedback records. Cycle creation reuses the
// existing EvalCenter.createCycle path via a callback and is serialized sync
// per issue (JS single-thread turn) with intent+link persisted before creation.
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import type {
  CreateEvalCycleInput,
  DiscoveryIntent,
  DiscoveryIssue,
  DiscoveryIssueAudit,
  DiscoveryLink,
  DiscoveryPrimarySource,
  DiscoverySignal,
  DiscoverySignalKind,
  DiscoverySourceRef,
  EvalCycle,
  EvalDiscoveryEvidence,
  EvalFeedbackRecord,
  ScenarioPolicyMode,
} from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";
import type { DiscoveryAuthorization } from "../scenarios/policy.js";
import { DiscoveryStore } from "./discovery-store.js";

export const DISCOVERY_WINDOW_MS = 7 * 86_400_000;
export const DISCOVERY_MAX_AUTO_STARTS_PER_UTC_DAY = 3;
const ACTIVE_LINKED_CYCLE_STATUSES = new Set(["draft", "analyzing", "ready", "evolving", "awaiting_approval", "promoted"]);

export interface DiscoveryEngineOptions {
  store: DiscoveryStore;
  workspaceId: string;
  now: () => number;
  /** D03 policy authorization: mode, allowed sources, effective time, quota. */
  authorizeDiscovery: (scenarioId: string, request: { source?: string | null; observedAt: number }) => DiscoveryAuthorization;
  scenarioPolicyMeta: (scenarioId: string) => { mode: ScenarioPolicyMode; policyRevision: number } | null;
  onAutoCycleCreated?: (cycle: EvalCycle, info: DiscoveryAutoCycleInfo) => void;
  scenarioExists: (scenarioId: string) => boolean;
  createCycle: (input: CreateEvalCycleInput, discovery: EvalDiscoveryEvidence, plannedCycleId: string) => EvalCycle;
  getCycle: (cycleId: string) => EvalCycle | null;
  windowMs?: number;
}

export interface DiscoveryAutoCycleInfo {
  scenarioId: string;
  issueId: string;
  mode: "assist" | "improve";
  policyRevision: number;
}

export interface DiscoveryIngestResult {
  ignored: boolean;
  duplicate?: boolean;
  signal?: DiscoverySignal;
  issue?: DiscoveryIssue;
  cycle?: EvalCycle;
  link?: DiscoveryLink;
}

export interface DiscoveryAcceptResult {
  issue: DiscoveryIssue;
  cycle: EvalCycle;
  link: DiscoveryLink | null;
  created: boolean;
}

export interface DiscoveryReviewInput {
  actorId?: string;
  reason?: string;
}

export interface DiscoveryRecoveryResult {
  recovered: number;
  failed: number;
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function genId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

function normalizeObjectKey(value: string | null | undefined): string | null {
  const trimmed = typeof value === "string" ? value.trim().toUpperCase() : "";
  return trimmed ? trimmed.slice(0, 200) : null;
}

function normalizeEvidenceText(value: string | undefined, fallback: string, max = 300): string {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  return (text || fallback).slice(0, max);
}

function utcDayStart(ms: number): number {
  return Math.floor(ms / 86_400_000) * 86_400_000;
}

/** Deterministic signal id for the unique key workspace+scenario+session+run/entry+kind+evidenceId. */
export function discoverySignalIdForKey(parts: {
  workspaceId: string;
  scenarioId: string;
  sessionId: string;
  runId: string;
  entryId: string | null;
  kind: DiscoverySignalKind;
  evidenceId: string;
}): string {
  return `sig_${sha256(
    [
      parts.workspaceId,
      parts.scenarioId,
      parts.sessionId,
      parts.runId,
      parts.entryId ?? "",
      parts.kind,
      parts.evidenceId,
    ].join("\0"),
  ).slice(0, 12)}`;
}

function reasonLabel(code: string | undefined): string {
  switch (code) {
    case "fact_wrong":
      return "事实不对";
    case "missing_evidence":
      return "缺少证据";
    case "missed_requirement":
      return "漏掉要求";
    case "tool_failure":
      return "工具失败";
    case "other":
      return "其他";
    default:
      return "未解决";
  }
}

function signalSort(a: DiscoverySignal, b: DiscoverySignal): number {
  return a.observedAt - b.observedAt || a.id.localeCompare(b.id);
}

function uniqueRunCount(signals: DiscoverySignal[]): number {
  return new Set(signals.map((signal) => `${signal.sessionId}\0${signal.runId}`)).size;
}

function sourceRef(signal: DiscoverySignal): DiscoverySourceRef {
  return {
    signalId: signal.id,
    sessionId: signal.sessionId,
    runId: signal.runId,
    entryId: signal.entryId,
    kind: signal.kind,
    evidenceId: signal.evidenceId,
    observedAt: signal.observedAt,
    sourceStatus: signal.sourceAvailable ? "available" : "unavailable",
  };
}

function primaryForSignal(signal: DiscoverySignal): DiscoveryPrimarySource {
  return { signalId: signal.id, sessionId: signal.sessionId, runId: signal.runId, entryId: signal.entryId };
}

function issueSummary(issue: Pick<DiscoveryIssue, "objectKey">, active: DiscoverySignal[]): string {
  const first = active[0];
  const base = first?.summary ?? "发现线索";
  const objectSuffix = issue.objectKey ? `（对象 ${issue.objectKey}）` : "";
  return `${base}${objectSuffix}`.slice(0, 120);
}

export class DiscoveryEngine {
  readonly store: DiscoveryStore;
  private readonly workspaceId: string;
  private readonly now: () => number;
  private readonly authorizeDiscovery: (scenarioId: string, request: { source?: string | null; observedAt: number }) => DiscoveryAuthorization;
  private readonly scenarioPolicyMeta: (scenarioId: string) => { mode: ScenarioPolicyMode; policyRevision: number } | null;
  private readonly onAutoCycleCreated?: DiscoveryEngineOptions["onAutoCycleCreated"];
  private readonly scenarioExists: (scenarioId: string) => boolean;
  private readonly createCycle: (input: CreateEvalCycleInput, discovery: EvalDiscoveryEvidence, cycleId: string) => EvalCycle;
  private readonly getCycle: (cycleId: string) => EvalCycle | null;
  private readonly windowMs: number;

  constructor(options: DiscoveryEngineOptions) {
    this.store = options.store;
    this.workspaceId = options.workspaceId;
    this.now = options.now;
    this.authorizeDiscovery = options.authorizeDiscovery;
    this.scenarioPolicyMeta = options.scenarioPolicyMeta;
    this.onAutoCycleCreated = options.onAutoCycleCreated;
    this.scenarioExists = options.scenarioExists;
    this.createCycle = options.createCycle;
    this.getCycle = options.getCycle;
    this.windowMs =
      typeof options.windowMs === "number" && Number.isFinite(options.windowMs) && options.windowMs > 0
        ? options.windowMs
        : DISCOVERY_WINDOW_MS;
  }

  // -------------------------------------------------------------------------
  // Read helpers
  // -------------------------------------------------------------------------

  listSignals(): DiscoverySignal[] {
    return this.store.listSignals();
  }

  getSignal(id: string): DiscoverySignal | null {
    return this.store.getSignal(id);
  }

  listIssues(filter: { scenarioId?: string; status?: DiscoveryIssue["status"] } = {}): DiscoveryIssue[] {
    return this.store.listIssues().filter(
      (issue) =>
        (!filter.scenarioId || issue.scenarioId === filter.scenarioId) &&
        (!filter.status || issue.status === filter.status),
    );
  }

  getIssue(id: string): DiscoveryIssue | null {
    return this.store.getIssue(id);
  }

  listLinks(issueId?: string): DiscoveryLink[] {
    return this.store.listLinks(issueId);
  }

  listIntents(): DiscoveryIntent[] {
    return this.store.listIntents();
  }

  recordError(kind: string): void {
    try {
      this.store.recordError(kind, this.now());
    } catch {
      // best-effort sanitized counter only; never interrupt chat
    }
  }

  // -------------------------------------------------------------------------
  // Ingestion
  // -------------------------------------------------------------------------

  ingestRunEvidence(
    scenarioId: string,
    sessionId: string,
    evidence: EvalDiscoveryEvidence,
    options: { entryId?: string | null; sourceAvailable?: boolean; source?: string | null } = {},
  ): DiscoveryIngestResult {
    const runId = evidence.runId?.trim();
    if (!runId) return { ignored: true };
    const now = this.now();
    const observedAt = Number.isFinite(evidence.observedAt) ? evidence.observedAt : now;
    const authorization = this.authorizeDiscovery(scenarioId, { source: options.source, observedAt });
    if (!authorization.record) return { ignored: true };
    const objectKey = normalizeObjectKey(evidence.objectKey);
    let kind: DiscoverySignalKind;
    let evidenceId: string;
    let category: string;
    let summary: string;
    let tool: string | undefined;
    let callIds: string[] | undefined;
    let errorClass: string | undefined;
    if (evidence.kind === "correction") {
      kind = "correction";
      evidenceId = evidence.fingerprint;
      category = "explicit_correction";
      summary = "用户明确纠正了回答";
    } else if (evidence.kind === "tool_failures") {
      kind = "tool_failures";
      tool = (evidence.tool ?? "unknown").slice(0, 120);
      errorClass = (evidence.errorClass ?? "tool_error").slice(0, 80);
      callIds = (evidence.callIds ?? []).slice(0, 2);
      evidenceId = `${tool}:${errorClass}:${callIds.join(",") || evidence.fingerprint}`;
      category = `tool_failure:${tool}:${errorClass}`;
      summary = `工具 ${tool} 重复失败（${errorClass}）`;
    } else {
      // Raw run evidence is only correction/tool_failures; feedback enters via ingestFeedback.
      return { ignored: true };
    }
    return this.upsertSignal({
      scenarioId,
      sessionId,
      runId,
      entryId: options.entryId ?? evidence.entryId ?? null,
      kind,
      evidenceId,
      category,
      objectKey,
      summary,
      ...(tool ? { tool } : {}),
      ...(callIds && callIds.length > 0 ? { callIds } : {}),
      ...(errorClass ? { errorClass } : {}),
      active: true,
      sourceAvailable: options.sourceAvailable !== false,
      observedAt,
      revision: 1,
    }, { autoStart: authorization.autoCycle, authorization });
  }

  ingestFeedback(
    record: EvalFeedbackRecord,
    options: { sourceAvailable?: boolean; source?: string | null } = {},
  ): DiscoveryIngestResult {
    const scenarioId = record.scenarioId;
    if (!scenarioId) return { ignored: true };
    if (record.workspaceId !== this.workspaceId) return { ignored: true };
    const kind: DiscoverySignalKind = "feedback";
    const evidenceId = record.feedbackId;
    const signalId = discoverySignalIdForKey({
      workspaceId: this.workspaceId,
      scenarioId,
      sessionId: record.sessionId,
      runId: record.runId,
      entryId: record.entryId,
      kind,
      evidenceId,
    });
    const existing = this.store.getSignal(signalId);
    const observedAt = existing ? record.updatedAt : record.createdAt;
    const authorization = this.authorizeDiscovery(scenarioId, { source: options.source, observedAt });
    if (!authorization.record) return { ignored: true };
    const active = record.rating === "unsolved";
    const reason = record.reasonCode;
    const category = existing?.category ?? `feedback:${reason ?? "unsolved"}`;
    const summary = existing?.summary ?? `用户反馈没解决（${reasonLabel(reason)}）`;
    return this.upsertSignal(
      {
        scenarioId,
        sessionId: record.sessionId,
        runId: record.runId,
        entryId: record.entryId,
        kind,
        evidenceId,
        category,
        objectKey: existing?.objectKey ?? null,
        summary,
        feedbackId: record.feedbackId,
        active,
        sourceAvailable: options.sourceAvailable !== false,
        observedAt: record.updatedAt,
        revision: record.revision,
      },
      { autoStart: authorization.autoCycle, authorization },
    );
  }

  private upsertSignal(
    draft: Omit<DiscoverySignal, "schemaVersion" | "id" | "workspaceId" | "createdAt" | "updatedAt" | "issueId"> & {
      revision: number;
      observedAt: number;
    },
    options: { autoStart?: boolean; authorization?: DiscoveryAuthorization } = {},
  ): DiscoveryIngestResult {
    const now = this.now();
    const id = discoverySignalIdForKey({
      workspaceId: this.workspaceId,
      scenarioId: draft.scenarioId,
      sessionId: draft.sessionId,
      runId: draft.runId,
      entryId: draft.entryId,
      kind: draft.kind,
      evidenceId: draft.evidenceId,
    });
    const existing = this.store.getSignal(id);
    // Fail closed before any write when the discovery namespace contains corrupt/unknown records.
    this.store.listSignals();
    this.store.listIssues();
    this.store.listLinks();
    this.store.listIntents();
    if (existing && draft.revision <= existing.revision) {
      const issue = existing.issueId ? this.store.getIssue(existing.issueId) : null;
      return { ignored: false, duplicate: true, signal: existing, ...(issue ? { issue } : {}) };
    }
    const objectKey = normalizeObjectKey(draft.objectKey);
    const signal: DiscoverySignal = {
      schemaVersion: 1,
      id,
      workspaceId: this.workspaceId,
      scenarioId: draft.scenarioId,
      sessionId: draft.sessionId,
      runId: draft.runId,
      entryId: draft.entryId,
      kind: draft.kind,
      evidenceId: draft.evidenceId,
      category: draft.category,
      objectKey,
      summary: normalizeEvidenceText(draft.summary, "发现线索", 200),
      ...(draft.tool ? { tool: draft.tool } : {}),
      ...(draft.callIds && draft.callIds.length > 0 ? { callIds: draft.callIds } : {}),
      ...(draft.errorClass ? { errorClass: draft.errorClass } : {}),
      ...(draft.feedbackId ? { feedbackId: draft.feedbackId } : {}),
      active: draft.active,
      sourceAvailable: draft.sourceAvailable,
      observedAt: draft.observedAt,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      revision: draft.revision,
      issueId: existing?.issueId ?? null,
    };

    let issue: DiscoveryIssue | null = null;
    if (existing?.issueId) {
      const priorIssue = this.store.getIssue(existing.issueId);
      if (priorIssue) {
        if (signal.active) {
          this.store.saveSignal(signal);
          issue = this.recomputeIssue(priorIssue, now, { touch: true });
          this.store.saveIssue(issue);
        } else {
          this.store.saveSignal(signal);
          issue = this.recomputeIssue(priorIssue, now, { touch: true });
          this.store.saveIssue(issue);
        }
      } else {
        this.store.saveSignal(signal);
      }
    } else {
      this.store.saveSignal(signal);
    }

    if (signal.active && !issue) {
      // New signal or reactivated signal without a usable issue: find/create grouping target.
      const target = this.findGroupingIssue(signal, now);
      if (target) {
        const updatedSignal = { ...signal, issueId: target.id };
        this.store.saveSignal(updatedSignal);
        issue = this.recomputeIssue(target, now, { touch: true });
        this.store.saveIssue(issue);
        signal.issueId = target.id;
      } else {
        const newId = genId("iss");
        const base: DiscoveryIssue = {
          schemaVersion: 1,
          id: newId,
          workspaceId: this.workspaceId,
          scenarioId: signal.scenarioId,
          category: signal.category,
          objectKey: signal.objectKey,
          status: "open",
          firstSeen: signal.observedAt,
          lastSeen: now,
          uniqueRuns: 0,
          sourceRefs: [],
          primarySource: null,
          confidenceReason: "待确认",
          suggestedAction: "await_evidence",
          cycleId: null,
          generation: 0,
          audit: [{ at: now, actor: "system", action: "issue_created" }],
          createdAt: now,
          updatedAt: now,
          revision: 1,
        };
        const attached = { ...signal, issueId: newId };
        this.store.saveSignal(attached);
        signal.issueId = newId;
        issue = this.recomputeIssueFrom(base, [attached], now);
        // recomputeIssueFrom starts revision at 1 and createdAt preserved.
        this.store.saveIssue(issue);
      }
    }

    if (signal.active && issue && options.autoStart && options.authorization) {
      const auto = this.maybeAutoStart(issue, options.authorization);
      if (auto) {
        issue = auto.issue;
        return {
          ignored: false,
          duplicate: false,
          signal: this.store.getSignal(signal.id) ?? signal,
          issue,
          cycle: auto.cycle,
          ...(auto.link ? { link: auto.link } : {}),
        };
      }
    }
    return {
      ignored: false,
      duplicate: false,
      signal: this.store.getSignal(signal.id) ?? signal,
      ...(issue ? { issue: this.store.getIssue(issue.id) ?? issue } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // Issue recomputation and grouping
  // -------------------------------------------------------------------------

  private activeSignalsForIssue(issueId: string, signals?: DiscoverySignal[]): DiscoverySignal[] {
    const all = signals ?? this.store.listSignals();
    return all.filter((signal) => signal.issueId === issueId && signal.active).sort(signalSort);
  }

  private computeConfidence(issue: Pick<DiscoveryIssue, "objectKey">, active: DiscoverySignal[]): string {
    if (active.length === 0) return "暂无有效证据（反馈已撤销或来源失效）";
    const runs = uniqueRunCount(active);
    const explicit = active.some((signal) => signal.kind === "correction" || signal.kind === "feedback");
    if (!explicit) return "待确认：纯工具连错，优先 EvalAdvice 建议，不自动生成 Skill";
    if (runs >= 2) {
      return issue.objectKey
        ? `同场景同对象至少 ${runs} 次独立运行证据，可进入人工审阅`
        : `同场景同运行问题聚合 ${runs} 次独立运行，待人工审阅`;
    }
    if (!issue.objectKey) return "待确认：单条弱信号且缺少稳定业务对象，仅观察";
    return "单条明确负向信号，仅观察，待更多独立运行或人工采纳";
  }

  private computeSuggestedAction(issue: Pick<DiscoveryIssue, "objectKey">, active: DiscoverySignal[]): DiscoveryIssue["suggestedAction"] {
    if (active.length === 0) return "await_evidence";
    if (active.every((signal) => signal.kind === "tool_failures")) return "advice";
    if (uniqueRunCount(active) >= 2) return "create_draft";
    return "await_evidence";
  }

  private buildPrimary(
    existingPrimary: DiscoveryPrimarySource | null,
    active: DiscoverySignal[],
  ): DiscoveryPrimarySource | null {
    if (existingPrimary) {
      const current = active.find((signal) => signal.id === existingPrimary.signalId);
      if (current) return primaryForSignal(current);
    }
    const choice = active.find((signal) => signal.sourceAvailable) ?? active[0];
    return choice ? primaryForSignal(choice) : null;
  }

  private recomputeIssue(issue: DiscoveryIssue, now: number, options: { touch?: boolean } = {}): DiscoveryIssue {
    const active = this.activeSignalsForIssue(issue.id);
    const next = this.recomputeIssueFrom(issue, active, now);
    if (options.touch) {
      return { ...next, revision: issue.revision + 1, updatedAt: now, lastSeen: Math.max(issue.lastSeen, now) };
    }
    return next;
  }

  private recomputeIssueFrom(issue: DiscoveryIssue, active: DiscoverySignal[], now: number): DiscoveryIssue {
    const sorted = [...active].sort(signalSort);
    const refs = sorted.map(sourceRef);
    const runs = uniqueRunCount(sorted);
    const firstSeen = sorted.length > 0 ? Math.min(issue.firstSeen, ...sorted.map((signal) => signal.observedAt)) : issue.firstSeen;
    const lastSeen = Math.max(issue.lastSeen, now);
    return {
      ...issue,
      firstSeen,
      lastSeen,
      uniqueRuns: runs,
      sourceRefs: refs,
      primarySource: this.buildPrimary(issue.primarySource, sorted),
      confidenceReason: this.computeConfidence(issue, sorted),
      suggestedAction: this.computeSuggestedAction(issue, sorted),
      updatedAt: now,
    };
  }

  private isIssueOpenForGrouping(issue: DiscoveryIssue, now: number): boolean {
    if (issue.workspaceId !== this.workspaceId) return false;
    if (now - issue.lastSeen > this.windowMs) return false;
    if (issue.status === "open") return true;
    if (issue.status === "linked") {
      if (!issue.cycleId) return false;
      const cycle = this.getCycle(issue.cycleId);
      return Boolean(cycle && ACTIVE_LINKED_CYCLE_STATUSES.has(cycle.status));
    }
    return false;
  }

  private findGroupingIssue(signal: DiscoverySignal, now: number): DiscoveryIssue | null {
    const issues = this.store
      .listIssues()
      .filter(
        (issue) =>
          issue.workspaceId === this.workspaceId &&
          issue.scenarioId === signal.scenarioId &&
          this.isIssueOpenForGrouping(issue, now),
      )
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    // 1) Explicit correction + downvote/feedback on the same answer run are one problem
    //    (one independent run). Tool failures are never merged by run alone: same tool with
    //    different failure classes must stay separate even inside one run.
    if (signal.kind === "correction" || signal.kind === "feedback") {
      const sameRun = issues.find((issue) =>
        issue.sourceRefs.some(
          (ref) =>
            (ref.kind === "correction" || ref.kind === "feedback") &&
            ref.sessionId === signal.sessionId &&
            ref.runId === signal.runId,
        ),
      );
      if (sameRun) return sameRun;
    }
    // 2) Cross-run / cross-session grouping requires the same problem category AND a reliable object key.
    //    No object key => stay independent (manual merge/split available).
    if (signal.objectKey) {
      const sameObject = issues.find(
        (issue) => issue.category === signal.category && issue.objectKey === signal.objectKey,
      );
      if (sameObject) return sameObject;
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Link / intent protected cycle creation
  // -------------------------------------------------------------------------

  private autoStartsToday(scenarioId: string, now: number): number {
    const start = utcDayStart(now);
    const end = start + 86_400_000;
    const issueById = new Map(this.store.listIssues().map((issue) => [issue.id, issue]));
    return this.store
      .listLinks()
      .filter(
        (link) =>
          link.trigger === "auto" &&
          link.status !== "failed" &&
          issueById.get(link.issueId)?.scenarioId === scenarioId &&
          link.createdAt >= start &&
          link.createdAt < end,
      ).length;
  }

  private primaryIsUsable(issue: DiscoveryIssue, active: DiscoverySignal[]): DiscoverySignal | null {
    if (!issue.primarySource) return null;
    const signal = active.find((item) => item.id === issue.primarySource!.signalId);
    if (!signal || !signal.active || !signal.sourceAvailable || !signal.entryId) return null;
    return signal;
  }

  private maybeAutoStart(issue: DiscoveryIssue, authorization: DiscoveryAuthorization): DiscoveryAcceptResult | null {
    if (issue.status !== "open" || issue.cycleId) return null;
    if (!authorization.record || !authorization.autoCycle) return null;
    if (authorization.maxStartsPerUtcDay <= 0) return null;
    const active = this.activeSignalsForIssue(issue.id);
    if (uniqueRunCount(active) < 2) return null;
    const hasExplicit = active.some((signal) => signal.kind === "correction" || signal.kind === "feedback");
    if (!hasExplicit) return null; // pure tool failures prefer EvalAdvice, never auto-create
    const primary = this.primaryIsUsable(issue, active);
    if (!primary) return null;
    if (this.autoStartsToday(issue.scenarioId, this.now()) >= authorization.maxStartsPerUtcDay) return null;
    try {
      return this.createCycleForIssue(issue, "auto", primary, active, { authorization });
    } catch {
      // Failure is recorded in link/intent/issue audit; never interrupt the chat run.
      return null;
    }
  }

  private buildCycleInput(issue: DiscoveryIssue, primary: DiscoverySignal, trigger: "auto" | "manual"): CreateEvalCycleInput {
    const active = this.activeSignalsForIssue(issue.id);
    const label = issueSummary(issue, active);
    const prefix = trigger === "auto" ? "自动发现" : "发现线索";
    return {
      scenarioId: issue.scenarioId,
      sessionId: primary.sessionId,
      title: `${prefix} · ${label}`.slice(0, 120),
      goal: `核查发现线索 ${issue.id}：${label}。请先确认问题能否复现。`.slice(0, 4000),
    };
  }

  private cycleEvidence(
    issue: DiscoveryIssue,
    primary: DiscoverySignal,
    generation: number,
    intentId: string,
    signals: DiscoverySignal[],
    policyMeta: { mode: ScenarioPolicyMode; policyRevision: number } | null,
  ): EvalDiscoveryEvidence {
    return {
      observedAt: primary.observedAt,
      runId: primary.runId,
      kind: primary.kind,
      fingerprint: primary.evidenceId,
      ...(primary.tool ? { tool: primary.tool } : {}),
      ...(primary.callIds && primary.callIds.length > 0 ? { callIds: primary.callIds.slice(0, 2) } : {}),
      ...(primary.errorClass ? { errorClass: primary.errorClass } : {}),
      ...(primary.objectKey ? { objectKey: primary.objectKey } : {}),
      ...(primary.entryId ? { entryId: primary.entryId } : {}),
      issueId: issue.id,
      generation,
      intentId,
      signalIds: signals.slice(0, 100).map((signal) => signal.id),
      ...(policyMeta ? { policyRevision: policyMeta.policyRevision, policyMode: policyMeta.mode } : {}),
    } as EvalDiscoveryEvidence;
  }

  private createCycleForIssue(
    issue: DiscoveryIssue,
    trigger: "auto" | "manual",
    primary: DiscoverySignal,
    active: DiscoverySignal[],
    options: { actorId?: string; authorization?: DiscoveryAuthorization } = {},
  ): DiscoveryAcceptResult {
    const actorId = options.actorId;
    if (!this.scenarioExists(issue.scenarioId)) {
      throw new RuntimeError("NOT_FOUND", `场景不存在：${issue.scenarioId}`);
    }
    const now = this.now();
    const existing = this.store.listLinks(issue.id);
    const generation = Math.max(issue.generation, ...existing.map((link) => link.generation), 0) + 1;
    const intentId = genId("dint");
    const plannedCycleId = genId("cyc");
    let link: DiscoveryLink = {
      schemaVersion: 1,
      issueId: issue.id,
      generation,
      intentId,
      trigger,
      status: "prepared",
      cycleId: null,
      createdAt: now,
      updatedAt: now,
    };
    let intent: DiscoveryIntent = {
      schemaVersion: 1,
      intentId,
      issueId: issue.id,
      generation,
      cycleId: plannedCycleId,
      trigger,
      status: "prepared",
      createdAt: now,
      updatedAt: now,
    };
    // Persist intent first, then the link reference, BEFORE creating the cycle so an interruption
    // can be reconciled against the planned cycle id.
    this.store.saveIntent(intent);
    this.store.saveLink(link);
    const preIssue: DiscoveryIssue = {
      ...issue,
      primarySource: primaryForSignal(primary),
      generation,
      updatedAt: now,
      revision: issue.revision + 1,
      audit: [
        ...issue.audit,
        ...(primary.id !== issue.primarySource?.signalId
          ? [{ at: now, actor: trigger === "auto" ? ("system" as const) : ("user" as const), action: "primary_source_selected", detail: `signal=${primary.id}` }]
          : []),
        { at: now, actor: trigger === "auto" ? ("system" as const) : ("user" as const), action: "link_prepared", detail: `generation=${generation}` },
      ],
    };
    this.store.saveIssue(preIssue);
    let cycle: EvalCycle;
    try {
      const policyMeta = options.authorization
        ? { mode: options.authorization.mode, policyRevision: options.authorization.policyRevision }
        : this.scenarioPolicyMeta(issue.scenarioId);
      cycle = this.createCycle(
        this.buildCycleInput(issue, primary, trigger),
        this.cycleEvidence(issue, primary, generation, intentId, active, policyMeta),
        plannedCycleId,
      );
    } catch {
      const error = "创建循环失败";
      link = { ...link, status: "failed", error, updatedAt: now };
      intent = { ...intent, status: "failed", error, updatedAt: now };
      this.store.saveLink(link);
      this.store.saveIntent(intent);
      const failedIssue = this.store.getIssue(issue.id) ?? preIssue;
      const updatedIssue: DiscoveryIssue = {
        ...failedIssue,
        updatedAt: now,
        revision: failedIssue.revision + 1,
        audit: [...failedIssue.audit, { at: now, actor: trigger === "auto" ? "system" : "user", action: "cycle_failed", detail: error }],
      };
      this.store.saveIssue(updatedIssue);
      throw new RuntimeError("INTERNAL", "创建发现循环失败");
    }
    link = { ...link, status: "linked", cycleId: plannedCycleId, updatedAt: now };
    intent = { ...intent, status: "committed", updatedAt: now };
    this.store.saveLink(link);
    this.store.saveIntent(intent);
    const latestIssue = this.store.getIssue(issue.id) ?? preIssue;
    const linkedIssue: DiscoveryIssue = {
      ...latestIssue,
      status: "linked",
      cycleId: plannedCycleId,
      generation,
      updatedAt: now,
      revision: latestIssue.revision + 1,
      audit: [
        ...latestIssue.audit,
        {
          at: now,
          actor: trigger === "auto" ? "system" : "user",
          action: trigger === "auto" ? "auto_linked" : "accepted",
          detail: `cycle=${plannedCycleId}; generation=${generation}${actorId ? `; actor=${actorId}` : ""}`,
        },
      ],
    };
    this.store.saveIssue(linkedIssue);
    if (trigger === "auto" && options.authorization && (options.authorization.mode === "assist" || options.authorization.mode === "improve")) {
      try {
        this.onAutoCycleCreated?.(cycle, {
          scenarioId: issue.scenarioId,
          issueId: issue.id,
          mode: options.authorization.mode,
          policyRevision: options.authorization.policyRevision,
        });
      } catch {
        // Auto automation launch is best-effort; the draft cycle/link remain durable.
      }
    }
    return { issue: linkedIssue, cycle, link, created: true };
  }

  // -------------------------------------------------------------------------
  // Manual review actions (D04 exposes HTTP)
  // -------------------------------------------------------------------------

  private choosePrimaryForAccept(
    issue: DiscoveryIssue,
    active: DiscoverySignal[],
    primarySignalId?: string,
  ): DiscoverySignal {
    const usable = (signal: DiscoverySignal | undefined): signal is DiscoverySignal =>
      Boolean(signal && signal.active && signal.sourceAvailable && signal.entryId);
    if (primarySignalId) {
      const chosen = active.find((signal) => signal.id === primarySignalId);
      if (!usable(chosen)) throw new RuntimeError("INVALID_STATE", "主来源证据不可用，请重新选择主来源");
      return chosen;
    }
    if (issue.primarySource) {
      const stored = active.find((signal) => signal.id === issue.primarySource!.signalId);
      if (usable(stored)) return stored;
      throw new RuntimeError("INVALID_STATE", "主来源证据不可用，请重新选择主来源");
    }
    const available = active.filter(usable);
    if (available.length === 1) return available[0]!;
    if (available.length === 0) throw new RuntimeError("INVALID_STATE", "缺少可追溯的精确轮次，无法采纳");
    throw new RuntimeError("INVALID_STATE", "存在多个可用主来源，请明确选择主来源");
  }

  acceptDiscoveryIssue(
    issueId: string,
    options: { actorId?: string; primarySignalId?: string } = {},
  ): DiscoveryAcceptResult {
    const issue = this.store.getIssue(issueId);
    if (!issue) throw new RuntimeError("NOT_FOUND", `发现的问题不存在：${issueId}`);
    if (!this.scenarioExists(issue.scenarioId)) throw new RuntimeError("NOT_FOUND", `场景不存在：${issue.scenarioId}`);
    if (issue.status === "linked") {
      const cycle = issue.cycleId ? this.getCycle(issue.cycleId) : null;
      if (cycle) {
        const link =
          this.store.listLinks(issue.id).find((item) => item.status === "linked" && item.cycleId === cycle.id) ?? null;
        return { issue, cycle, link, created: false };
      }
      throw new RuntimeError("INVALID_STATE", "关联循环已不存在，请先重开问题或新建循环");
    }
    if (issue.status === "dismissed" || issue.status === "resolved") {
      throw new RuntimeError("INVALID_STATE", `问题当前状态为 ${issue.status}，请先重开后再采纳`);
    }
    const active = this.activeSignalsForIssue(issue.id);
    const primary = this.choosePrimaryForAccept(issue, active, options.primarySignalId);
    return this.createCycleForIssue(issue, "manual", primary, active, {
      ...(options.actorId ? { actorId: options.actorId } : {}),
    });
  }

  /** D04: manually associate an open issue with an existing cycle in the same scenario. */
  linkDiscoveryIssueToCycle(
    issueId: string,
    cycleId: string,
    options: { actorId?: string } = {},
  ): { issue: DiscoveryIssue; cycle: EvalCycle; link: DiscoveryLink } {
    const issue = this.store.getIssue(issueId);
    if (!issue) throw new RuntimeError("NOT_FOUND", `发现的问题不存在：${issueId}`);
    if (!this.scenarioExists(issue.scenarioId)) throw new RuntimeError("NOT_FOUND", `场景不存在：${issue.scenarioId}`);
    const cycle = this.getCycle(cycleId);
    if (!cycle) throw new RuntimeError("NOT_FOUND", `循环不存在：${cycleId}`);
    if (issue.status === "linked") {
      const existingCycle = issue.cycleId ? this.getCycle(issue.cycleId) : null;
      if (existingCycle && issue.cycleId === cycleId) {
        const link = this.store.listLinks(issue.id).find((item) => item.status === "linked" && item.cycleId === cycleId);
        if (link) return { issue, cycle: existingCycle, link };
      }
      throw new RuntimeError("INVALID_STATE", "问题已关联其他循环");
    }
    if (issue.status === "dismissed" || issue.status === "resolved") {
      throw new RuntimeError("INVALID_STATE", `问题当前状态为 ${issue.status}，请先重开后再关联`);
    }
    if (cycle.scenarioId !== issue.scenarioId) {
      throw new RuntimeError("INVALID_COMMAND", "不能关联到其他场景的循环");
    }
    if (cycle.status === "archived" || cycle.status === "abandoned") {
      throw new RuntimeError("INVALID_STATE", "不能关联到已归档或已放弃的循环");
    }
    const active = this.activeSignalsForIssue(issue.id);
    const usable = active.some((signal) => signal.active && signal.sourceAvailable && signal.entryId);
    if (!usable) throw new RuntimeError("INVALID_STATE", "缺少可追溯的精确轮次，无法关联循环");
    const now = this.now();
    const existingLinks = this.store.listLinks(issue.id);
    const generation = Math.max(issue.generation, ...existingLinks.map((link) => link.generation), 0) + 1;
    const intentId = genId("dint");
    this.store.saveIntent({
      schemaVersion: 1,
      intentId,
      issueId: issue.id,
      generation,
      cycleId,
      trigger: "manual",
      status: "committed",
      createdAt: now,
      updatedAt: now,
    });
    const link: DiscoveryLink = {
      schemaVersion: 1,
      issueId: issue.id,
      generation,
      intentId,
      trigger: "manual",
      status: "linked",
      cycleId,
      createdAt: now,
      updatedAt: now,
    };
    this.store.saveLink(link);
    const linkedIssue: DiscoveryIssue = {
      ...issue,
      status: "linked",
      cycleId,
      generation,
      updatedAt: now,
      revision: issue.revision + 1,
      audit: [
        ...issue.audit,
        {
          at: now,
          actor: "user",
          action: "linked_existing",
          detail: `cycle=${cycleId}; generation=${generation}${options.actorId ? `; actor=${options.actorId}` : ""}`,
        },
      ],
    };
    this.store.saveIssue(linkedIssue);
    return { issue: linkedIssue, cycle, link };
  }

  dismissDiscoveryIssue(issueId: string, input: DiscoveryReviewInput = {}): DiscoveryIssue {
    const issue = this.store.getIssue(issueId);
    if (!issue) throw new RuntimeError("NOT_FOUND", `发现的问题不存在：${issueId}`);
    if (issue.status === "dismissed") return issue;
    if (issue.status === "linked" && issue.cycleId && this.getCycle(issue.cycleId)) {
      throw new RuntimeError("INVALID_STATE", "已关联循环的问题不能标记误报");
    }
    const now = this.now();
    const reason = input.reason?.trim() ? input.reason.trim().slice(0, 300) : undefined;
    const next: DiscoveryIssue = {
      ...issue,
      status: "dismissed",
      updatedAt: now,
      revision: issue.revision + 1,
      audit: [
        ...issue.audit,
        { at: now, actor: "user", action: "dismissed", ...(reason ? { detail: reason } : {}) },
      ],
    };
    this.store.saveIssue(next);
    return next;
  }

  reopenDiscoveryIssue(issueId: string, input: DiscoveryReviewInput = {}): DiscoveryIssue {
    const issue = this.store.getIssue(issueId);
    if (!issue) throw new RuntimeError("NOT_FOUND", `发现的问题不存在：${issueId}`);
    if (issue.status === "open") return issue;
    if (issue.status === "linked" && issue.cycleId && this.getCycle(issue.cycleId)) return issue;
    const now = this.now();
    const next: DiscoveryIssue = {
      ...issue,
      status: issue.cycleId && this.getCycle(issue.cycleId) ? "linked" : "open",
      updatedAt: now,
      revision: issue.revision + 1,
      audit: [
        ...issue.audit,
        { at: now, actor: "user", action: "reopened", ...(input.reason?.trim() ? { detail: input.reason.trim().slice(0, 300) } : {}) },
      ],
    };
    this.store.saveIssue(next);
    return next;
  }

  mergeDiscoveryIssues(primaryId: string, otherId: string, input: DiscoveryReviewInput = {}): { issue: DiscoveryIssue; absorbed: DiscoveryIssue } {
    if (primaryId === otherId) throw new RuntimeError("INVALID_COMMAND", "不能合并同一个问题");
    const primary = this.store.getIssue(primaryId);
    const other = this.store.getIssue(otherId);
    if (!primary || !other) throw new RuntimeError("NOT_FOUND", "待合并的问题不存在");
    if (primary.workspaceId !== other.workspaceId || primary.scenarioId !== other.scenarioId) {
      throw new RuntimeError("INVALID_COMMAND", "不能跨场景合并问题");
    }
    if (primary.status !== "open" || other.status !== "open") {
      throw new RuntimeError("INVALID_STATE", "仅待审（open）问题可以合并");
    }
    const now = this.now();
    const signals = this.store.listSignals();
    for (const signal of signals) {
      if (signal.issueId === other.id && signal.active) {
        this.store.saveSignal({ ...signal, issueId: primary.id, updatedAt: now });
      }
    }
    const absorbed: DiscoveryIssue = {
      ...other,
      status: "resolved",
      sourceRefs: [],
      uniqueRuns: 0,
      primarySource: null,
      confidenceReason: `已合并到 ${primary.id}`,
      suggestedAction: "await_evidence",
      updatedAt: now,
      revision: other.revision + 1,
      audit: [
        ...other.audit,
        { at: now, actor: "user", action: "merged_into", detail: `${primary.id}${input.reason?.trim() ? `; ${input.reason.trim().slice(0, 200)}` : ""}` },
      ],
    };
    const absorbedSaved = this.store.saveIssue(absorbed);
    const primaryBase: DiscoveryIssue = {
      ...primary,
      firstSeen: Math.min(primary.firstSeen, other.firstSeen),
      audit: [
        ...primary.audit,
        { at: now, actor: "user", action: "merged_from", detail: `${other.id}${input.reason?.trim() ? `; ${input.reason.trim().slice(0, 200)}` : ""}` },
      ],
    };
    const merged = this.recomputeIssue(primaryBase, now, { touch: true });
    const mergedSaved = this.store.saveIssue(merged);
    return { issue: mergedSaved, absorbed: absorbedSaved };
  }

  splitDiscoveryIssue(
    issueId: string,
    signalIds: string[],
    input: DiscoveryReviewInput = {},
  ): { issue: DiscoveryIssue; created: DiscoveryIssue } {
    const issue = this.store.getIssue(issueId);
    if (!issue) throw new RuntimeError("NOT_FOUND", `发现的问题不存在：${issueId}`);
    if (issue.status !== "open") throw new RuntimeError("INVALID_STATE", "仅待审（open）问题可以拆分");
    const selected = [...new Set(signalIds.filter((id) => typeof id === "string" && id.trim()))];
    if (selected.length === 0) throw new RuntimeError("INVALID_COMMAND", "请选择要拆出的证据");
    const active = this.activeSignalsForIssue(issue.id);
    const chosen = active.filter((signal) => selected.includes(signal.id));
    if (chosen.length !== selected.length) throw new RuntimeError("INVALID_COMMAND", "所选证据不属于该问题");
    if (chosen.length >= active.length) throw new RuntimeError("INVALID_COMMAND", "至少保留一条证据在原问题");
    const now = this.now();
    const newId = genId("iss");
    for (const signal of chosen) {
      this.store.saveSignal({ ...signal, issueId: newId, updatedAt: now });
    }
    const createdBase: DiscoveryIssue = {
      schemaVersion: 1,
      id: newId,
      workspaceId: issue.workspaceId,
      scenarioId: issue.scenarioId,
      category: chosen[0]!.category,
      objectKey: chosen[0]!.objectKey,
      status: "open",
      firstSeen: Math.min(...chosen.map((signal) => signal.observedAt)),
      lastSeen: now,
      uniqueRuns: 0,
      sourceRefs: [],
      primarySource: null,
      confidenceReason: "待确认",
      suggestedAction: "await_evidence",
      cycleId: null,
      generation: 0,
      audit: [
        { at: now, actor: "user", action: "split_created", detail: `from=${issue.id}${input.reason?.trim() ? `; ${input.reason.trim().slice(0, 200)}` : ""}` },
      ],
      createdAt: now,
      updatedAt: now,
      revision: 1,
    };
    const created = this.recomputeIssueFrom(createdBase, chosen, now);
    this.store.saveIssue(created);
    const remainingBase: DiscoveryIssue = {
      ...issue,
      audit: [
        ...issue.audit,
        { at: now, actor: "user", action: "split_out", detail: `${newId}${input.reason?.trim() ? `; ${input.reason.trim().slice(0, 200)}` : ""}` },
      ],
    };
    const remaining = this.recomputeIssue(remainingBase, now, { touch: true });
    const remainingSaved = this.store.saveIssue(remaining);
    return { issue: remainingSaved, created };
  }

  /** Mark all signals from a permanently deleted source invalid, recomputing affected issues. */
  setSourceAvailability(sessionId: string, available: boolean): number {
    const now = this.now();
    const signals = this.store.listSignals().filter((signal) => signal.sessionId === sessionId);
    let changed = 0;
    const touchedIssues = new Set<string>();
    for (const signal of signals) {
      if (signal.sourceAvailable === available) continue;
      this.store.saveSignal({ ...signal, sourceAvailable: available, updatedAt: now });
      changed += 1;
      if (signal.issueId) touchedIssues.add(signal.issueId);
    }
    for (const issueId of touchedIssues) {
      const issue = this.store.getIssue(issueId);
      if (!issue) continue;
      const audit: DiscoveryIssueAudit = {
        at: now,
        actor: "system",
        action: available ? "source_restored" : "source_invalid",
        detail: `session=${sessionId}`,
      };
      const recomputed = this.recomputeIssue({ ...issue, audit: [...issue.audit, audit] }, now, { touch: true });
      this.store.saveIssue(recomputed);
    }
    return changed;
  }

  // -------------------------------------------------------------------------
  // Startup recovery: reconcile prepared link/intent with actual cycle existence
  // -------------------------------------------------------------------------

  recoverOnStartup(): DiscoveryRecoveryResult {
    const now = this.now();
    let recovered = 0;
    let failed = 0;
    const seenLinks = new Set<string>();
    const finalizeLinked = (link: DiscoveryLink, cycleId: string): void => {
      const intent = this.store.getIntent(link.intentId);
      if (intent && intent.status !== "committed") {
        this.store.saveIntent({ ...intent, status: "committed", updatedAt: now });
      }
      if (link.status !== "linked" || link.cycleId !== cycleId) {
        this.store.saveLink({ ...link, status: "linked", cycleId, updatedAt: now });
      }
      const issue = this.store.getIssue(link.issueId);
      if (issue && (issue.cycleId !== cycleId || issue.status !== "linked")) {
        const next: DiscoveryIssue = {
          ...issue,
          status: "linked",
          cycleId,
          generation: Math.max(issue.generation, link.generation),
          updatedAt: now,
          revision: issue.revision + 1,
          audit: [
            ...issue.audit,
            { at: now, actor: "system", action: "recovered_link", detail: `cycle=${cycleId}; generation=${link.generation}` },
          ],
        };
        this.store.saveIssue(next);
      }
    };
    const failPrepared = (link: DiscoveryLink, intent: DiscoveryIntent | null, reason: string): void => {
      if (link.status !== "failed") {
        this.store.saveLink({ ...link, status: "failed", error: reason, updatedAt: now });
      }
      const currentIntent = intent ?? this.store.getIntent(link.intentId);
      if (currentIntent && currentIntent.status !== "failed") {
        this.store.saveIntent({ ...currentIntent, status: "failed", error: reason, updatedAt: now });
      }
      const issue = this.store.getIssue(link.issueId);
      if (issue) {
        const next: DiscoveryIssue = {
          ...issue,
          updatedAt: now,
          revision: issue.revision + 1,
          audit: [
            ...issue.audit,
            { at: now, actor: "system", action: "recovery_failed", detail: `generation=${link.generation}; ${reason}` },
          ],
        };
        this.store.saveIssue(next);
      }
    };

    const links = this.store.listLinks();
    for (const link of links) {
      seenLinks.add(`${link.issueId}:${link.generation}`);
      if (link.status === "prepared") {
        const intent = this.store.getIntent(link.intentId);
        const plannedCycleId = intent?.cycleId ?? null;
        const cycle = plannedCycleId ? this.getCycle(plannedCycleId) : null;
        if (intent && cycle) {
          finalizeLinked(link, cycle.id);
          recovered += 1;
        } else {
          failPrepared(link, intent, "创建中断且未找到对应循环");
          failed += 1;
        }
      }
    }
    // Defensive: an intent persisted without a link record (partial write) must not create duplicates.
    for (const intent of this.store.listIntents()) {
      if (intent.status !== "prepared") continue;
      if (seenLinks.has(`${intent.issueId}:${intent.generation}`)) continue;
      const cycle = this.getCycle(intent.cycleId);
      if (cycle) {
        const link: DiscoveryLink = {
          schemaVersion: 1,
          issueId: intent.issueId,
          generation: intent.generation,
          intentId: intent.intentId,
          trigger: intent.trigger,
          status: "linked",
          cycleId: cycle.id,
          createdAt: intent.createdAt,
          updatedAt: now,
        };
        this.store.saveLink(link);
        finalizeLinked(link, cycle.id);
        recovered += 1;
      } else {
        this.store.saveIntent({ ...intent, status: "failed", error: "创建中断且未找到对应循环", updatedAt: now });
        const issue = this.store.getIssue(intent.issueId);
        if (issue) {
          this.store.saveIssue({
            ...issue,
            updatedAt: now,
            revision: issue.revision + 1,
            audit: [...issue.audit, { at: now, actor: "system", action: "recovery_failed", detail: `generation=${intent.generation}` }],
          });
        }
        failed += 1;
      }
    }
    return { recovered, failed };
  }
}

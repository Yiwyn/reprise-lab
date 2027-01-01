// ---------------------------------------------------------------------------
// M7.3 D03 — scenario discovery/automation policy helpers (latest design).
// ---------------------------------------------------------------------------
import {
  DEFAULT_SCENARIO_POLICY_ALLOWED_SOURCES,
  DEFAULT_SCENARIO_POLICY_DAILY_BUDGET,
  DEFAULT_SCENARIO_POLICY_PER_ATTEMPT_BUDGET,
  ScenarioPolicyInputSchema,
  type AutomationBudgetPolicy,
  type Scenario,
  type ScenarioPolicy,
  type ScenarioPolicyInput,
  type ScenarioPolicyMode,
  type ScenarioPolicySource,
  type SessionSource,
} from "@reprise-lab/protocol";

export interface DiscoveryAuthorization {
  record: boolean;
  autoCycle: boolean;
  mode: ScenarioPolicyMode;
  policyRevision: number;
  maxStartsPerUtcDay: number;
  allowedSources: ScenarioPolicySource[];
  enabledAt: number | null;
  reason?: "policy_off" | "before_enabled_at" | "unknown_source" | "source_not_allowed" | "scenario_missing";
}

function sortedSources(sources: ScenarioPolicySource[]): ScenarioPolicySource[] {
  const set = new Set(sources);
  return DEFAULT_SCENARIO_POLICY_ALLOWED_SOURCES.filter((source) => set.has(source));
}

function sameSources(a: ScenarioPolicySource[], b: ScenarioPolicySource[]): boolean {
  return a.length === b.length && a.every((source, index) => source === b[index]);
}

export function defaultScenarioPolicy(now = 0): ScenarioPolicy {
  return {
    schemaVersion: 1,
    mode: "off",
    enabledAt: null,
    policyRevision: 1,
    allowedSources: [...DEFAULT_SCENARIO_POLICY_ALLOWED_SOURCES],
    maxStartsPerUtcDay: 3,
    dailyBudget: { ...DEFAULT_SCENARIO_POLICY_DAILY_BUDGET },
    perAttemptBudget: { ...DEFAULT_SCENARIO_POLICY_PER_ATTEMPT_BUDGET },
    retentionDays: 30,
    autoPostCheck: false,
    updatedAt: now,
  };
}

export function buildScenarioPolicy(
  rawInput: ScenarioPolicyInput,
  existing: ScenarioPolicy | null,
  now: number,
  options: { created: boolean },
): ScenarioPolicy {
  const parsed = ScenarioPolicyInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`场景策略无效：${issue?.path.join(".") ?? "policy"} ${issue?.message ?? "invalid"}`);
  }
  const input = parsed.data;
  const allowedSources = sortedSources(input.allowedSources ?? [...DEFAULT_SCENARIO_POLICY_ALLOWED_SOURCES]);
  const previous = existing;
  const revision = options.created ? 1 : (previous?.policyRevision ?? 0) + 1;
  let enabledAt: number | null = null;
  if (input.mode !== "off") {
    const reusable =
      !options.created &&
      previous !== undefined &&
      previous !== null &&
      previous.mode === input.mode &&
      previous.enabledAt !== null &&
      sameSources(previous.allowedSources, allowedSources);
    enabledAt = reusable ? previous!.enabledAt : now;
  }
  const pack = input.approvedEvaluationPackRef?.trim();
  return {
    schemaVersion: 1,
    mode: input.mode,
    enabledAt,
    policyRevision: revision,
    allowedSources,
    maxStartsPerUtcDay: input.maxStartsPerUtcDay ?? 3,
    dailyBudget: { ...(input.dailyBudget ?? DEFAULT_SCENARIO_POLICY_DAILY_BUDGET) },
    perAttemptBudget: { ...(input.perAttemptBudget ?? DEFAULT_SCENARIO_POLICY_PER_ATTEMPT_BUDGET) },
    ...(pack ? { approvedEvaluationPackRef: pack } : {}),
    retentionDays: input.retentionDays ?? 30,
    autoPostCheck: input.autoPostCheck ?? false,
    updatedAt: now,
  };
}

export function authorizeScenarioDiscovery(
  scenario: Scenario | null | undefined,
  request: { source?: SessionSource | "unknown" | string | null; observedAt: number },
): DiscoveryAuthorization {
  if (!scenario) {
    return {
      record: false,
      autoCycle: false,
      mode: "off",
      policyRevision: 0,
      maxStartsPerUtcDay: 0,
      allowedSources: [],
      enabledAt: null,
      reason: "scenario_missing",
    };
  }
  const policy = scenario.policy;
  const base: Omit<DiscoveryAuthorization, "record" | "reason"> = {
    autoCycle: false,
    mode: policy.mode,
    policyRevision: policy.policyRevision,
    maxStartsPerUtcDay: policy.maxStartsPerUtcDay,
    allowedSources: [...policy.allowedSources],
    enabledAt: policy.enabledAt,
  };
  if (policy.mode === "off") return { ...base, record: false, reason: "policy_off" };
  if (policy.enabledAt === null || request.observedAt < policy.enabledAt) {
    return { ...base, record: false, reason: "before_enabled_at" };
  }
  const source = request.source;
  if (source !== "web" && source !== "api") {
    return { ...base, record: false, reason: "unknown_source" };
  }
  if (!policy.allowedSources.includes(source)) {
    return { ...base, record: false, reason: "source_not_allowed" };
  }
  return {
    ...base,
    record: true,
    autoCycle: (policy.mode === "assist" || policy.mode === "improve") && policy.maxStartsPerUtcDay > 0,
  };
}

export function scenarioPolicyToBudgetPolicy(scenario: Scenario): AutomationBudgetPolicy {
  const policy = scenario.policy;
  return {
    schemaVersion: 1,
    scenarioId: scenario.id,
    revision: policy.policyRevision,
    maxConcurrentAttempts: 1,
    perAttempt: { ...policy.perAttemptBudget },
    daily: { ...policy.dailyBudget },
    quickLimits: { maxSingleTaskMs: 90_000, maxReflectionMs: 45_000, maxTotalMs: 150_000 },
    tokenAccounting: "post_metered",
    providerTokenLimitVerified: false,
    updatedAt: policy.updatedAt,
  };
}

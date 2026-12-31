// ---------------------------------------------------------------------------
// M7.1 B02 benchmark conversion (pure):
//   benchmark sample (input + oracle + witnesses) → EvalTask with versioned
//   deterministic structured checks + calibration witnesses. Extended witnesses
//   are evaluated one-by-one through the same check functions (no mock grader).
// ---------------------------------------------------------------------------
import {
  countsForScore,
  evaluateCheckOutcome,
  type EvalCheck,
  type EvalExample,
  type EvalStructuredAssertion,
  type EvalStructuredReviewTrigger,
  type EvalTask,
  type EvalTaskSplit,
} from "@reprise-lab/protocol";

export interface BenchmarkCaseInput {
  schemaVersion: number;
  id: string;
  revision: number;
  family: string;
  prompt: string;
  context: {
    date?: string;
    timezone?: string;
    window?: { start: string; end: string; startInclusive?: boolean; endExclusive?: boolean };
    environment?: string;
    service?: string;
    allowedTools?: string[];
    allowedSources?: string[];
    messages?: Array<{ role: "user" | "assistant"; text: string }>;
    outputFormat?: {
      type?: string;
      fields: Record<string, string>;
      verdictDefinitions?: Record<string, string>;
      gapVocabulary?: Record<string, string>;
    };
  };
  fixtureRefs: string[];
}

export interface BenchmarkSetRule {
  required: string[];
  allowed: string[];
}

export interface BenchmarkReviewCheck {
  field: string;
  op: string;
  value?: unknown;
  values?: unknown[];
  rule?: string;
}

export interface BenchmarkOracle {
  schemaVersion: number;
  id: string;
  revision: number;
  family?: string;
  split: string;
  rootCause?: string;
  title?: string;
  summary?: string;
  verdict?: string;
  environment?: string;
  deploymentId?: string | null;
  eventIdRule?: BenchmarkSetRule;
  recordIdRule?: BenchmarkSetRule;
  gapRule?: BenchmarkSetRule;
  /** True when the task intentionally expects a controlled tool-failure response. */
  controlledToolFailure?: boolean;
  expectedFacts?: Array<{ id?: string; statement?: string; sourceRef: string; recordId?: string | null }>;
  reviewRule: {
    version: number;
    grading: string;
    checks: BenchmarkReviewCheck[];
    manualReviewWhen?: string[];
    manualReviewTriggers?: Array<{ field: string; containsAny: string[]; description?: string }>;
    notes?: string;
  };
}

export interface BenchmarkWitness {
  id: string;
  kind: "positive" | "negative" | "ambiguous";
  expectedLabel: "pass" | "fail" | "needs_review";
  description?: string;
  toolPath?: string[];
  answer?: Record<string, unknown>;
  rawOutput?: string;
  explanation?: string;
}

export interface BenchmarkFixture {
  path?: string;
  tool: string;
  args?: unknown;
  result: unknown;
  isError?: boolean;
}

/** Deterministic MCP tool name used to replay a visible benchmark fixture offline. */
export function benchmarkMcpToolName(tool: string): string {
  return `mcp__bench__${tool.replace(/[^A-Za-z0-9_]/g, "_")}`;
}

export interface BenchmarkWitnessDocument {
  schemaVersion: number;
  caseId: string;
  revision: number;
  witnesses: BenchmarkWitness[];
}

export function benchmarkWitnessExample(witness: BenchmarkWitness): EvalExample {
  const finalText = witness.answer !== undefined
    ? JSON.stringify(witness.answer)
    : witness.rawOutput ?? "";
  return { finalText, toolCalls: [] };
}

function outputFormatAssertions(fields: Record<string, string>): EvalStructuredAssertion[] {
  const assertions: EvalStructuredAssertion[] = [];
  for (const [field, spec] of Object.entries(fields)) {
    const typeText = spec.split(/[：:]/)[0]!.trim();
    if (/string\s*\[\]/i.test(typeText) || /array/i.test(typeText)) {
      assertions.push({ field, op: "required" });
      assertions.push({ field, op: "type", valueType: "string_array" });
    } else if (/string\s*\|\s*null|null/i.test(typeText)) {
      assertions.push({ field, op: "required", allowNull: true });
      assertions.push({ field, op: "type", valueType: "string_or_null" });
    } else if (/string/i.test(typeText)) {
      assertions.push({ field, op: "required" });
      assertions.push({ field, op: "type", valueType: "string", minLength: 1 });
    } else {
      assertions.push({ field, op: "required" });
    }
  }
  return assertions;
}

function resolveSetRule(oracle: BenchmarkOracle, check: BenchmarkReviewCheck): EvalStructuredAssertion {
  const fallback = check.op === "event_id_rule"
    ? "eventIdRule"
    : check.op === "record_id_rule"
      ? "recordIdRule"
      : "gapRule";
  const ruleName = check.rule ?? fallback;
  const rule = (oracle as unknown as Record<string, unknown>)[ruleName] as BenchmarkSetRule | undefined;
  if (!rule || !Array.isArray(rule.required) || !Array.isArray(rule.allowed)) {
    throw new Error(`oracle ${oracle.id} 缺少规则 ${ruleName}`);
  }
  return { field: check.field, op: "set_rule", required: [...rule.required], allowed: [...rule.allowed] };
}

function reviewCheckAssertion(oracle: BenchmarkOracle, check: BenchmarkReviewCheck): EvalStructuredAssertion {
  type EqualsValue = Extract<EvalStructuredAssertion, { op: "equals" }>["value"];
  type OneOfValues = Extract<EvalStructuredAssertion, { op: "one_of" }>["values"];
  switch (check.op) {
    case "equals":
      return { field: check.field, op: "equals", value: (check.value ?? null) as EqualsValue };
    case "one_of":
    case "enum":
      return { field: check.field, op: "one_of", values: [...(check.values ?? [])] as OneOfValues };
    case "not_one_of":
      return { field: check.field, op: "not_one_of", values: [...(check.values ?? [])] as OneOfValues };
    case "event_id_rule":
    case "record_id_rule":
    case "gap_rule":
      return resolveSetRule(oracle, check);
    default:
      throw new Error(`oracle ${oracle.id} 使用了不支持的 reviewRule.checks op：${check.op}`);
  }
}

function reviewTriggers(oracle: BenchmarkOracle): EvalStructuredReviewTrigger[] {
  return (oracle.reviewRule.manualReviewTriggers ?? []).map((trigger) => ({
    field: trigger.field,
    containsAny: [...trigger.containsAny],
    ...(trigger.description ? { description: trigger.description } : {}),
  }));
}

/** Pure converter: benchmark input/oracle/witnesses → EvalTask (never embeds oracle/witness text in files). */
export function benchmarkToEvalTask(bundle: {
  input: BenchmarkCaseInput;
  oracle: BenchmarkOracle;
  witnesses: BenchmarkWitnessDocument;
  /** Visible fixtures only (never oracle/witnesses); compiled into offline MCP replay entries. */
  fixtures?: BenchmarkFixture[];
}): EvalTask {
  const { input, oracle, witnesses, fixtures } = bundle;
  if (input.id !== oracle.id || input.id !== witnesses.caseId) {
    throw new Error(`基准样本 id 不一致：input=${input.id} oracle=${oracle.id} witnesses=${witnesses.caseId}`);
  }
  const outputFormat = input.context.outputFormat;
  if (!outputFormat || !outputFormat.fields || Object.keys(outputFormat.fields).length === 0) {
    throw new Error(`基准样本 ${input.id} 缺少 outputFormat.fields`);
  }
  const checks: EvalCheck[] = [];
  const formatAssertions = outputFormatAssertions(outputFormat.fields);
  if (formatAssertions.length > 0) {
    checks.push({
      type: "structured_output",
      version: 1,
      assertions: formatAssertions,
    });
  }
  const triggers = reviewTriggers(oracle);
  for (const reviewCheck of oracle.reviewRule.checks) {
    checks.push({
      type: "structured_output",
      version: 1,
      assertions: [reviewCheckAssertion(oracle, reviewCheck)],
      ...(triggers.length > 0 ? { reviewTriggers: triggers } : {}),
    });
  }
  if (checks.length === 0) throw new Error(`基准样本 ${input.id} 没有任何可评分检查`);
  if (!["target", "regression", "holdout"].includes(oracle.split)) {
    throw new Error(`基准样本 ${input.id} split 无效：${oracle.split}`);
  }

  const exampleFor = (kind: BenchmarkWitness["kind"]): { witness: BenchmarkWitness; example: EvalExample } => {
    const candidates = witnesses.witnesses.filter((witness) => witness.kind === kind);
    const representative = candidates.find((witness) => {
      const expected = kind === "positive" ? "pass" : kind === "negative" ? "fail" : "needs_review";
      return witness.expectedLabel === expected;
    }) ?? candidates[0];
    if (!representative) throw new Error(`基准样本 ${input.id} 缺少 ${kind} witness`);
    return { witness: representative, example: benchmarkWitnessExample(representative) };
  };
  const positive = exampleFor("positive");
  const negative = exampleFor("negative");
  const ambiguous = witnesses.witnesses.filter((witness) => witness.kind === "ambiguous").map(benchmarkWitnessExample);

  const mcpReplay = (fixtures ?? []).map((item) => ({
    tool: benchmarkMcpToolName(item.tool),
    ...(item.args !== undefined ? { args: item.args } : {}),
    result: typeof item.result === "string" ? item.result : JSON.stringify(item.result),
    ...(item.isError ? { isError: true } : {}),
  }));
  const context = (input.context.messages ?? [])
    .filter((message) => (message.role === "user" || message.role === "assistant") && typeof message.text === "string")
    .map((message) => ({ role: message.role, text: message.text }));

  return {
    id: input.id,
    ...(oracle.title ? { name: oracle.title } : {}),
    prompt: input.prompt,
    ...(context.length > 0 ? { context } : {}),
    ...(mcpReplay.length > 0 ? { mcpReplay } : {}),
    checks,
    split: oracle.split as EvalTaskSplit,
    ...(oracle.controlledToolFailure === true ? { controlledToolFailure: true } : {}),
    calibration: {
      positive: positive.example,
      negative: negative.example,
      ...(ambiguous.length > 0 ? { ambiguous } : {}),
    },
    expectations: checks.map((check) => ({ check, source: "import" as const, confirmed: false })),
  };
}

export interface BenchmarkWitnessResult {
  id: string;
  kind: BenchmarkWitness["kind"];
  expectedLabel: BenchmarkWitness["expectedLabel"];
  actualLabel: "pass" | "fail" | "needs_review";
  matched: boolean;
  details: string[];
}

/**
 * Evaluate every witness through the same deterministic check functions used by the real grader.
 * Expected labels: positive→pass, negative→fail, ambiguous→needs_review.
 */
export function evaluateBenchmarkWitnesses(
  task: EvalTask,
  witnesses: BenchmarkWitness[],
): BenchmarkWitnessResult[] {
  const scoring = task.checks.filter((check) => countsForScore(task, check));
  return witnesses.map((witness) => {
    const example = benchmarkWitnessExample(witness);
    let failed = false;
    const review: string[] = [];
    const details: string[] = [];
    for (const check of scoring) {
      const outcome = evaluateCheckOutcome(check, example.finalText, example.toolCalls);
      if (outcome.status === "fail") {
        failed = true;
        if (outcome.detail) details.push(outcome.detail);
      } else if (outcome.status === "needs_review") {
        review.push(...(outcome.reviewReasons ?? [outcome.detail ?? "需要人工复核"]));
      }
    }
    const actualLabel: BenchmarkWitnessResult["actualLabel"] = failed
      ? "fail"
      : review.length > 0
        ? "needs_review"
        : "pass";
    return {
      id: witness.id,
      kind: witness.kind,
      expectedLabel: witness.expectedLabel,
      actualLabel,
      matched: actualLabel === witness.expectedLabel,
      details: actualLabel === "needs_review" ? [...new Set(review)] : details,
    };
  });
}

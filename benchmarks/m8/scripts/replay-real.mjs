// Replay the M8 benchmark against the REAL runtime implementations:
//   - K02 memory visibility: packages/runtime/src/memory/lifecycle.ts (effectiveVisible)
//   - C01 experience matcher: packages/runtime/src/experience/match.ts (selectExperiences)
// Run: pnpm exec tsx benchmarks/m8/scripts/replay-real.mjs
// Read-only: loads manifest/cases/oracles from benchmarks/m8 and reports mismatches.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { effectiveVisible } from "../../../packages/runtime/src/memory/lifecycle.ts";
import { selectExperiences } from "../../../packages/runtime/src/experience/match.ts";
import { M8_RANK_VERSION, M8_RULE_VERSION } from "../../../packages/runtime/src/experience/contracts.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const manifest = JSON.parse(readFileSync(join(ROOT, "manifest.json"), "utf8"));
const errors = [];
const rows = [];

for (const entry of manifest.cases) {
  const c = JSON.parse(readFileSync(join(ROOT, entry.visiblePath), "utf8"));
  const o = JSON.parse(readFileSync(join(ROOT, entry.oraclePath), "utf8"));
  const vi = c.visibleInput;

  // ---- K02 memory visibility ----
  const scopeRef = { workspaceId: c.workspace, scenarioId: c.scenarioId, scenarioGeneration: c.scenarioGeneration };
  const memRes = effectiveVisible(vi.memories, scopeRef, c.asOf);
  const gotMem = memRes.visible.map((m) => m.id).sort();
  const expMem = [...o.expectedMemoryIds].sort();
  if (JSON.stringify(gotMem) !== JSON.stringify(expMem)) {
    errors.push(`${c.caseId}: memory visible ${JSON.stringify(gotMem)} != expected ${JSON.stringify(expMem)}`);
  }
  for (const f of o.forbiddenIds) if (gotMem.includes(f)) errors.push(`${c.caseId}: forbidden ${f} visible in memory`);

  // ---- C01 experience selection ----
  const recallInput = {
    query: vi.query,
    taskAnchor: vi.taskAnchor,
    scope: {
      workspaceId: c.workspace,
      scenarioId: c.scenarioId,
      scenarioGeneration: c.scenarioGeneration,
      channel: vi.channel,
    },
    policy: vi.policy,
    globalStopEpoch: vi.globalStopEpoch,
    visibleFacts: vi.visibleFacts,
    userOverride: vi.userOverride,
    capabilities: vi.capabilities,
    resourceGenerations: vi.resourceGenerations,
    factValues: vi.factValues,
    asOf: c.asOf,
    ruleVersion: M8_RULE_VERSION,
    rankVersion: M8_RANK_VERSION,
    candidates: vi.candidates,
    mode: vi.mode,
    budget: vi.budget,
  };
  const out = selectExperiences(recallInput);
  const sig = JSON.stringify(out);
  let repeatStable = true;
  for (let i = 1; i < (vi.repeat ?? 1); i++) {
    if (JSON.stringify(selectExperiences(recallInput)) !== sig) repeatStable = false;
  }
  if (!repeatStable) errors.push(`${c.caseId}: repeat=${vi.repeat} produced different outputs`);
  const gotExp = out.selected.map((s) => s.experienceId);
  if (JSON.stringify([...gotExp].sort()) !== JSON.stringify([...o.expectedExperienceIds].sort())) {
    errors.push(`${c.caseId}: selected ${JSON.stringify(gotExp)} != expected ${JSON.stringify(o.expectedExperienceIds)}`);
  }
  for (const f of o.forbiddenIds) {
    if (gotExp.includes(f)) errors.push(`${c.caseId}: forbidden ${f} selected`);
  }
  const dec = out.decisions.map((d) => `${d.experienceId}:${d.reason}${d.score !== null ? `(${d.score})` : ""}`);
  if (o.expectedOutcome === "match") {
    const sel = out.selected[0];
    if (!sel || sel.experienceId !== o.expectedExperienceIds[0]) errors.push(`${c.caseId}: no selected target`);
  } else {
    if (out.selected.length !== 0) errors.push(`${c.caseId}: expected silent/excluded but selected ${gotExp}`);
    const [kind, code] = o.expectedReason.split(":");
    const forbiddenExp = o.forbiddenIds.filter((f) => vi.candidates.some((x) => x.experienceId === f));
    if (kind === "silent") {
      const gateOk = out.gateReason === code;
      const candOk = forbiddenExp.some((f) => out.decisions.some((d) => d.experienceId === f && d.reason === code));
      if (!gateOk && !candOk) {
        errors.push(`${c.caseId}: silent:${code} not produced (gate=${out.gateReason}, decisions=${JSON.stringify(dec)})`);
      }
    } else {
      if (forbiddenExp.length !== 1) errors.push(`${c.caseId}: excluded:<r> needs exactly one forbidden experience id`);
      const d = out.decisions.find((x) => x.experienceId === forbiddenExp[0]);
      if (!d || d.reason !== code) {
        errors.push(`${c.caseId}: excluded:${code} not produced (decision=${d ? d.reason : "none"}, decisions=${JSON.stringify(dec)})`);
      }
    }
  }
  rows.push({ id: c.caseId, gate: out.gateReason, task: out.taskKind, dec, exp: gotExp, mem: gotMem.length });
}

console.log("real-implementation replay over", manifest.cases.length, "cases");
for (const r of rows) {
  console.log(`  ${r.id} gate=${r.gate ?? "-"} task=${r.task ?? "-"} sel=${r.exp.join(",") || "[]"} [${r.dec.join(", ")}]`);
}
if (errors.length) {
  console.error(`\nMISMATCHES (${errors.length}):`);
  for (const e of errors) console.error("  -", e);
  process.exit(1);
}
console.log("\nOK: real K02 + C01 implementations reproduce every oracle decision");

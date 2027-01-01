import type { ExperimentReceipt } from "@reprise-lab/protocol";
import { zh } from "../../i18n/zh";
import { StatusChip } from "./M8Ui";
import { experimentPairSummary, formatTimestamp } from "./helpers";

/**
 * Paired experiment result with explicit sample denominators. Never shows a single
 * "success rate" that hides counterexamples; every count carries its denominator.
 */
export function PairResultCard({ receipt, testId = "experience-pair-result" }: { receipt: ExperimentReceipt; testId?: string }) {
  const s = experimentPairSummary(receipt);
  const unknown = s.unknown;
  return (
    <div data-testid={testId} className="flex flex-col gap-2 rounded-xl border border-separator bg-surface-secondary/40 p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-semibold text-foreground">{zh.m8ExpReceiptTitle}</span>
        <StatusChip
          testId="experience-pair-decision"
          label={`${zh.m8ExpPairDecision}：${s.decisionLabel}`}
          tone={s.decision === "pass" ? "success" : s.decision === "fail" ? "danger" : "warning"}
        />
        <span className="font-mono text-[10px] text-muted">{receipt.receiptId}</span>
        <span className="text-[10px] text-muted">{`${zh.m8ExpPairEnvironment}：${receipt.environmentClass === "synthetic" ? zh.m8ExpEnvSynthetic : zh.m8ExpEnvAuthorized}`}</span>
      </div>
      <div data-testid="experience-pair-counts" className="grid gap-1.5 sm:grid-cols-2">
        <div className="flex flex-wrap items-center gap-1.5" data-testid="experience-pair-improved">
          <StatusChip label={`${zh.m8ExpPairImproved} ${s.improved}/${s.comparable}`} tone="success" />
          <StatusChip label={`${zh.m8ExpPairEqual} ${s.equal}/${s.comparable}`} tone="default" />
          <StatusChip label={`${zh.m8ExpPairRegressed} ${s.regressed}/${s.comparable}`} tone={s.regressed > 0 ? "danger" : "default"} />
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <StatusChip label={`${zh.m8ExpPairUndecided} ${s.undecided}/${s.comparable}`} tone="warning" />
          <StatusChip label={`${zh.m8ExpPairUnknown} ${unknown}/${s.total}`} tone={unknown > 0 ? "warning" : "default"} />
          <StatusChip label={`${zh.m8ExpPairInvalid} ${s.invalid}/${s.total}`} tone="default" />
          <StatusChip
            label={zh.m8ExpPairCriticalCount.replace("{count}", `${s.criticalRegressions}/${s.comparable}`)}
            tone={s.criticalRegressions > 0 ? "danger" : "default"}
          />
        </div>
      </div>
      <div className="text-[11px] text-muted" data-testid="experience-pair-denominator">
        {zh.m8ExpReceiptCounts
          .replace("{improved}", String(s.improved))
          .replace("{equal}", String(s.equal))
          .replace("{regressed}", String(s.regressed))
          .replace("{undecided}", String(s.undecided))
          .replace("{unknown}", String(unknown))
          .replace("{comparable}", String(s.comparable))
          .replace("{total}", String(s.total))
          .replace("{invalid}", String(s.invalid))}
      </div>
      <div className="text-[11px] text-muted" data-testid="experience-pair-cost">
        {zh.m8ExpPairTokenDelta
          .replace("{a}", String(s.tokenA))
          .replace("{b}", String(s.tokenB))
          .replace("{delta}", String(s.tokenDelta))
          .replace("{ratio}", s.tokenDeltaRatio === null ? zh.m8ExpPairTokenRatioNa : s.tokenDeltaRatio.toFixed(3))}
        {" · "}
        {zh.m8ExpPairLatency.replace("{a}", String(s.latencyAms)).replace("{b}", String(s.latencyBms))}
      </div>
      {Object.keys(receipt.invalidReasons).length > 0 && (
        <div className="text-[11px] text-muted">
          <span className="font-medium">{zh.m8ExpPairInvalidReasons}：</span>
          {Object.entries(receipt.invalidReasons)
            .map(([code, count]) => `${code} ×${count}`)
            .join("、")}
        </div>
      )}
      {s.failureReasons.length > 0 && (
        <div className="text-[11px] text-warning-soft-foreground">
          {zh.m8ExpPairFailureReasons.replace("{reasons}", s.failureReasons.join("、"))}
        </div>
      )}
      <div className="text-[10px] text-muted">
        {`${zh.m8ExpReceiptRef} · ${receipt.experimentId} · ${formatTimestamp(receipt.issuedAt)}`}
      </div>
      <div className="text-[10px] text-muted">{zh.m8ExpPairDenominatorHint}</div>
    </div>
  );
}

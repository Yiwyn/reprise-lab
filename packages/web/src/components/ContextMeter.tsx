import type { UsageInfo } from "@reprise-lab/protocol";
import { zh } from "../i18n/zh";

export function ContextMeter({ usage }: { usage: UsageInfo | null }) {
  if (!usage) return null;
  const percent = usage.contextPercent ?? null;
  const tokens = usage.contextTokens ?? null;
  const window = usage.contextWindow ?? null;
  const hasPercent = percent !== null && typeof window === "number";
  const pct = hasPercent ? Math.max(0, Math.min(100, percent)) : 0;
  const color = pct >= 90 ? "var(--danger)" : pct >= 70 ? "var(--warning)" : "var(--accent)";
  const r = 9;
  const c = 2 * Math.PI * r;
  const label = hasPercent
    ? pct < 10
      ? `${pct.toFixed(1)}%`
      : `${Math.round(pct)}%`
    : tokens !== null && window
      ? `${Math.round((tokens / window) * 100)}%`
      : "--";
  const title =
    tokens !== null && window
      ? `${zh.contextUsageTitle}：${tokens} / ${window} tokens（${label}）`
      : `${zh.contextUsageTitle}：${label}`;
  return (
    <div
      data-testid="context-meter"
      data-percent={hasPercent ? pct.toFixed(2) : ""}
      title={title}
      className="flex items-center gap-1.5 text-[11px] text-[var(--muted)]"
    >
      <svg width="22" height="22" viewBox="0 0 22 22" className="shrink-0 -rotate-90" aria-hidden="true">
        <circle cx="11" cy="11" r={r} fill="none" stroke="var(--border)" strokeWidth="3" />
        <circle
          cx="11"
          cy="11"
          r={r}
          fill="none"
          stroke={color}
          strokeWidth="3"
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - pct / 100)}
        />
      </svg>
      <span className="tabular-nums">{label}</span>
    </div>
  );
}

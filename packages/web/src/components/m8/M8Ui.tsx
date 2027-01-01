import { useMemo, useRef, type ReactNode } from "react";
import { Chip } from "@heroui/react";
import { AlertBox } from "../ui";
import { zh } from "../../i18n/zh";
import { describeError, newRequestId, type ChipTone } from "./helpers";

/**
 * One requestId per submit intent: created lazily on first use, reused on retries of
 * the same submit, and reset after success/dismiss (or when the intent changes).
 */
export function useStableRequestId(prefix: string): { take: () => string; reset: () => void } {
  const ref = useRef<string | null>(null);
  return useMemo(
    () => ({
      take: () => {
        if (!ref.current) ref.current = newRequestId(prefix);
        return ref.current;
      },
      reset: () => {
        ref.current = null;
      },
    }),
    [prefix],
  );
}

/** Standard error banner: specific reason-code headline, server message and next-step hint. */
export function M8ErrorAlert({ err, testId, className }: { err: unknown; testId?: string; className?: string }) {
  const d = describeError(err);
  const head = d.headline ?? d.message;
  const extraMessage = d.headline && d.message && d.message !== d.headline ? d.message : null;
  return (
    <AlertBox status="danger" testId={testId} className={className}>
      <span className="block font-medium">{head}</span>
      {extraMessage && <span className="block">{extraMessage}</span>}
      {d.hint && <span className="block text-xs opacity-90">{d.hint}</span>}
    </AlertBox>
  );
}

export function StatusChip({
  label,
  tone = "default",
  testId,
}: {
  label: string;
  tone?: ChipTone;
  testId?: string;
}) {
  return (
    <span data-testid={testId}>
      <Chip color={tone} variant="soft" size="sm">
        {label}
      </Chip>
    </span>
  );
}

export function Field({
  label,
  htmlFor,
  hint,
  children,
  className,
}: {
  label: string;
  htmlFor?: string;
  hint?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`flex min-w-0 flex-col gap-1.5 ${className ?? ""}`}>
      <label htmlFor={htmlFor} className="text-xs font-medium text-muted">
        {label}
      </label>
      {children}
      {hint && <span className="text-[11px] leading-relaxed text-muted">{hint}</span>}
    </div>
  );
}

/** A small inline section heading used inside detail panels. */
export function SectionHeading({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <h4 data-testid={testId} className="text-xs font-semibold uppercase tracking-wide text-muted">
      {children}
    </h4>
  );
}

export function EmptyState({
  title,
  hint,
  testId,
}: {
  title: string;
  hint: string;
  testId?: string;
}) {
  return (
    <div
      data-testid={testId}
      className="rounded-2xl border border-dashed border-border bg-surface px-4 py-8 text-center"
    >
      <div className="text-sm font-medium text-foreground">{title}</div>
      <div className="mx-auto mt-1 max-w-xl text-xs leading-relaxed text-muted">{hint}</div>
    </div>
  );
}

export const DETAIL_SECTION_ORDER = [
  zh.m8ExpSecWhat,
  zh.m8ExpSecAvoid,
  zh.m8ExpSecMethod,
  zh.m8ExpSecTrust,
  zh.m8ExpSecPair,
  zh.m8ExpSecImpact,
  zh.m8ExpSecActions,
] as const;

export function daysFromNow(days: number): number {
  return Date.now() + days * 24 * 60 * 60 * 1000;
}

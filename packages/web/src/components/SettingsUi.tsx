import type { ReactNode } from "react";

/** Card + row + segmented primitives shared by the magpie-style settings pages (ADR-014). */

export function SettingsCard({
  title,
  hint,
  children,
  testId,
  className,
}: {
  title?: ReactNode;
  hint?: ReactNode;
  children: ReactNode;
  testId?: string;
  className?: string;
}) {
  return (
    <section
      data-testid={testId}
      className={`overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--panel)] shadow-[0_1px_2px_rgba(0,0,0,0.03)] ${className ?? ""}`}
    >
      {(title !== undefined || hint !== undefined) && (
        <div className="border-b border-[var(--border)] px-4 py-3">
          {title !== undefined && <h2 className="text-sm font-semibold text-[var(--text)]">{title}</h2>}
          {hint !== undefined && <p className="mt-1 text-xs leading-relaxed text-[var(--muted)]">{hint}</p>}
        </div>
      )}
      <div className="px-4 py-1">{children}</div>
    </section>
  );
}

export function SettingsRow({
  label,
  hint,
  children,
  testId,
  stacked = false,
}: {
  label: ReactNode;
  hint?: ReactNode;
  children?: ReactNode;
  testId?: string;
  stacked?: boolean;
}) {
  return (
    <div
      data-testid={testId}
      className={`flex gap-3 border-b border-[var(--border)] py-3 last:border-b-0 ${
        stacked ? "flex-col items-stretch" : "flex-col sm:flex-row sm:items-center sm:justify-between"
      }`}
    >
      <div className="min-w-0">
        <div className="text-sm text-[var(--text)]">{label}</div>
        {hint !== undefined && <div className="mt-0.5 text-xs leading-relaxed text-[var(--muted)]">{hint}</div>}
      </div>
      {children !== undefined && (
        <div className={stacked ? "min-w-0" : "flex shrink-0 flex-wrap items-center gap-2 sm:justify-end"}>{children}</div>
      )}
    </div>
  );
}

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  testId?: string;
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: T;
  options: SegmentedOption<T>[];
  onChange: (value: T) => void;
  ariaLabel?: string;
}) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className="inline-flex flex-wrap items-center gap-0.5 rounded-xl border border-[var(--border)] bg-[var(--panel-2)] p-0.5"
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            data-testid={option.testId}
            aria-pressed={active}
            onClick={() => onChange(option.value)}
            className={`rounded-[10px] px-2.5 py-1 text-xs transition-colors ${
              active
                ? "bg-[var(--panel)] font-medium text-[var(--text)] shadow-sm ring-1 ring-[var(--border)]"
                : "text-[var(--muted)] hover:text-[var(--text)]"
            }`}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

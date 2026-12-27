import { Button, Card } from "@heroui/react";
import type { ReactNode } from "react";

/** Card + row + segmented primitives shared by the settings pages (ADR-014 / ADR-017, built on HeroUI). */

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
    <Card data-testid={testId} className={`gap-0 overflow-hidden p-0 ${className ?? ""}`}>
      {(title !== undefined || hint !== undefined) && (
        <Card.Header className="gap-1 border-b border-separator px-5 py-4">
          {title !== undefined && <Card.Title className="text-sm font-semibold">{title}</Card.Title>}
          {hint !== undefined && (
            <Card.Description className="text-xs leading-relaxed text-muted">{hint}</Card.Description>
          )}
        </Card.Header>
      )}
      <Card.Content className="gap-0 px-5 py-1">{children}</Card.Content>
    </Card>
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
      className={`flex gap-3 border-b border-separator py-3.5 last:border-b-0 ${
        stacked ? "flex-col items-stretch" : "flex-col sm:flex-row sm:items-center sm:justify-between"
      }`}
    >
      <div className="min-w-0">
        <div className="text-sm font-medium text-foreground">{label}</div>
        {hint !== undefined && <div className="mt-0.5 text-xs leading-relaxed text-muted">{hint}</div>}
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
      className="inline-flex flex-wrap items-center gap-1 rounded-xl bg-surface-secondary p-1"
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <Button
            key={option.value}
            type="button"
            size="sm"
            variant={active ? "secondary" : "ghost"}
            data-testid={option.testId}
            aria-pressed={active}
            onPress={() => onChange(option.value)}
            className={`h-7 min-w-0 px-2.5 text-xs ${active ? "bg-surface font-medium shadow-field" : "text-muted"}`}
          >
            {option.label}
          </Button>
        );
      })}
    </div>
  );
}

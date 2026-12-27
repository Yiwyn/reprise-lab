import { Alert, Checkbox, ListBox, Select, Spinner } from "@heroui/react";
import type { ReactNode } from "react";

/**
 * Small shared adapters over HeroUI v3 components (ADR-017).
 * Pages use HeroUI directly for layout/actions and these helpers for repeated
 * form/banner patterns so every screen shares the same visual language.
 */

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export function SelectField({
  value,
  options,
  onChange,
  placeholder,
  ariaLabel,
  testId,
  id,
  className,
  isDisabled,
  variant = "secondary",
}: {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  testId?: string;
  id?: string;
  className?: string;
  isDisabled?: boolean;
  variant?: "primary" | "secondary";
}) {
  const hasEmptyOption = options.some((o) => o.value === "");
  const selectedKey = value === "" && !hasEmptyOption ? null : value;
  return (
    <Select
      id={id}
      data-testid={testId}
      aria-label={ariaLabel ?? placeholder}
      className={className}
      fullWidth
      variant={variant}
      isDisabled={isDisabled}
      placeholder={placeholder}
      selectedKey={selectedKey}
      onSelectionChange={(key) => {
        onChange(key === null ? "" : String(key));
      }}
    >
      <Select.Trigger data-testid={testId ? `${testId}-trigger` : undefined}>
        <Select.Value />
        <Select.Indicator />
      </Select.Trigger>
      <Select.Popover>
        <ListBox>
          {options.map((option) => (
            <ListBox.Item
              key={option.value}
              id={option.value}
              textValue={option.label}
              isDisabled={option.disabled}
            >
              {option.label}
              <ListBox.ItemIndicator />
            </ListBox.Item>
          ))}
        </ListBox>
      </Select.Popover>
    </Select>
  );
}

export function AlertBox({
  status = "danger",
  testId,
  children,
  className,
}: {
  status?: "default" | "accent" | "success" | "warning" | "danger";
  testId?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Alert status={status} data-testid={testId} className={className ?? "w-full"}>
      <Alert.Indicator />
      <Alert.Content>
        <Alert.Description className="whitespace-pre-wrap break-words text-sm">{children}</Alert.Description>
      </Alert.Content>
    </Alert>
  );
}

export function CheckboxField({
  isSelected,
  onChange,
  children,
  testId,
  isDisabled,
  className,
}: {
  isSelected: boolean;
  onChange: (selected: boolean) => void;
  children: ReactNode;
  testId?: string;
  isDisabled?: boolean;
  className?: string;
}) {
  return (
    <Checkbox
      isSelected={isSelected}
      onChange={onChange}
      isDisabled={isDisabled}
      data-testid={testId}
      className={className}
    >
      <Checkbox.Content>
        <Checkbox.Control>
          <Checkbox.Indicator />
        </Checkbox.Control>
        {children}
      </Checkbox.Content>
    </Checkbox>
  );
}

export function LoadingState({ label, className }: { label: string; className?: string }) {
  return (
    <div className={`flex items-center justify-center gap-2.5 text-sm text-muted ${className ?? ""}`}>
      <Spinner size="sm" />
      <span>{label}</span>
    </div>
  );
}

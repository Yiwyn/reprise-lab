import { useState, type FormEvent } from "react";
import { zh } from "../i18n/zh";

export function TokenGate({ onSubmit }: { onSubmit: (token: string) => void }) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const token = value.trim();
    if (!token) {
      setError("请输入访问令牌");
      return;
    }
    setError(null);
    onSubmit(token);
  };

  return (
    <div className="flex h-full items-center justify-center px-4">
      <form onSubmit={submit} className="w-full max-w-sm rounded-2xl border border-[var(--border)] bg-[var(--panel)] p-6">
        <h1 className="text-base font-medium">{zh.tokenTitle}</h1>
        <p className="mt-1 text-xs text-[var(--muted)]">{zh.tokenHint}</p>
        <input
          type="password"
          data-testid="token-input"
          autoFocus
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            if (error) setError(null);
          }}
          placeholder={zh.tokenPlaceholder}
          className="mt-4 w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm outline-none focus:border-[var(--accent)]"
        />
        {error && <div className="mt-2 text-xs text-[var(--danger)]">{error}</div>}
        <button
          type="submit"
          data-testid="token-submit"
          className="mt-4 w-full rounded-lg bg-[var(--accent)] px-3 py-2 text-sm font-medium text-white"
        >
          {zh.tokenSubmit}
        </button>
      </form>
    </div>
  );
}

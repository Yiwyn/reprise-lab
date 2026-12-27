import { useState } from "react";
import type { PermissionDecision, PermissionRequest } from "@reprise-lab/protocol";
import { zh } from "../i18n/zh";

export function PermissionCard({
  request,
  onRespond,
}: {
  request: PermissionRequest;
  onRespond: (requestId: string, decision: PermissionDecision) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const respond = async (decision: PermissionDecision) => {
    setBusy(true);
    setError(null);
    try {
      await onRespond(request.requestId, decision);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  let argsText = "";
  try {
    argsText = JSON.stringify(request.args, null, 2) ?? "";
  } catch {
    argsText = String(request.args);
  }

  return (
    <div data-testid="permission-card" className="rounded-xl border-2 border-[var(--warning)] bg-[var(--warning-soft)] p-3 shadow-sm">
      <div className="text-sm font-medium text-[var(--text)]">{zh.permissionTitle}</div>
      <div className="mt-1 text-sm text-[var(--text)]">
        <span className="font-medium">{request.summary ?? request.tool}</span>
        {request.summary && <span className="ml-2 font-mono text-xs text-[var(--muted)]">{request.tool}</span>}
      </div>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="mt-1 text-xs text-[var(--muted)] underline-offset-2 hover:underline"
      >
        {open ? "▾" : "▸"} {zh.toolArgs}
      </button>
      {open && (
        <pre className="mt-1 max-h-48 overflow-auto rounded bg-[var(--panel)] p-2 font-mono text-xs">{argsText}</pre>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="permission-allow"
          disabled={busy}
          onClick={() => void respond("allow")}
          className="rounded-lg bg-[var(--accent)] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
        >
          {busy ? zh.permissionSubmitting : zh.permissionAllow}
        </button>
        <button
          type="button"
          data-testid="permission-allow-session"
          disabled={busy}
          onClick={() => void respond("allow_session")}
          className="rounded-lg border border-[var(--accent)] px-3 py-1.5 text-sm font-medium text-[var(--accent)] disabled:opacity-50"
        >
          {zh.permissionAllowSession}
        </button>
        <button
          type="button"
          data-testid="permission-deny"
          disabled={busy}
          onClick={() => void respond("deny")}
          className="rounded-lg border border-[var(--danger)] px-3 py-1.5 text-sm font-medium text-[var(--danger)] disabled:opacity-50"
        >
          {zh.permissionDeny}
        </button>
        <span className="ml-1 text-xs text-[var(--muted)]">{zh.permissionHint}</span>
      </div>
      {error && <div className="mt-2 text-xs text-[var(--danger)]">{error}</div>}
    </div>
  );
}

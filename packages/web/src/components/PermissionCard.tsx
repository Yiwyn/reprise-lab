import { useState } from "react";
import { Button, Card } from "@heroui/react";
import { ChevronDown, ChevronRight, ShieldAlert } from "lucide-react";
import type { PermissionDecision, PermissionRequest } from "@reprise-lab/protocol";
import { zh } from "../i18n/zh";
import { AlertBox } from "./ui";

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
    <Card
      data-testid="permission-card"
      className="gap-2.5 border border-warning/40 bg-warning-soft p-4 shadow-none"
    >
      <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
        <ShieldAlert size={16} className="text-warning-soft-foreground" />
        {zh.permissionTitle}
      </div>
      <div className="text-sm text-foreground">
        <span className="font-medium">{request.summary ?? request.tool}</span>
        {request.summary && <span className="ml-2 font-mono text-xs text-muted">{request.tool}</span>}
      </div>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        aria-expanded={open}
        onPress={() => setOpen((v) => !v)}
        className="h-7 w-fit justify-start gap-1 px-1.5 text-xs text-muted"
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        {zh.toolArgs}
      </Button>
      {open && (
        <pre className="max-h-48 overflow-auto rounded-xl border border-separator bg-overlay p-2.5 font-mono text-xs text-foreground">
          {argsText}
        </pre>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="primary"
          data-testid="permission-allow"
          isDisabled={busy}
          onPress={() => void respond("allow")}
        >
          {busy ? zh.permissionSubmitting : zh.permissionAllow}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="permission-allow-session"
          isDisabled={busy}
          onPress={() => void respond("allow_session")}
        >
          {zh.permissionAllowSession}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="danger-soft"
          data-testid="permission-deny"
          isDisabled={busy}
          onPress={() => void respond("deny")}
        >
          {zh.permissionDeny}
        </Button>
        <span className="ml-1 text-xs text-muted">{zh.permissionHint}</span>
      </div>
      {error && <AlertBox status="danger">{error}</AlertBox>}
    </Card>
  );
}

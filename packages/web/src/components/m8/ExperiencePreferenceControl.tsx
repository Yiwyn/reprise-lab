import { useEffect, useRef, useState } from "react";
import { Button } from "@heroui/react";
import { api } from "../../api";
import { zh } from "../../i18n/zh";
import { describeError, newRequestId } from "./helpers";

/**
 * "下一轮不用" — sets a one-turn preference (`skip_next`) bound to the next accepted user
 * turn only, visible as a chip near the composer and reversible before it is consumed.
 * No hidden re-ask / model call.
 */
export function ExperiencePreferenceControl({
  sessionId,
  enabled,
  userTurnCount,
}: {
  sessionId: string;
  enabled: boolean;
  userTurnCount: number;
}) {
  const [preference, setPreference] = useState<"skip_next" | null>(null);
  const [revision, setRevision] = useState<number | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const prevTurnsRef = useRef<number>(userTurnCount);

  // Session switch: the preference belongs to the previous session.
  useEffect(() => {
    setPreference(null);
    setRevision(undefined);
    setError(null);
    setNotice(null);
    prevTurnsRef.current = userTurnCount;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // Once the next user turn is submitted the server binds and consumes the preference.
  useEffect(() => {
    if (userTurnCount > prevTurnsRef.current && preference === "skip_next") {
      setPreference(null);
      setRevision(undefined);
      setNotice(null);
    }
    prevTurnsRef.current = userTurnCount;
  }, [userTurnCount, preference]);

  const send = async (next: "skip_next" | "reset") => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.putExperiencePreference(sessionId, {
        preference: next,
        requestId: newRequestId("exp-pref"),
        ...(revision !== undefined ? { expectedRevision: revision } : {}),
      });
      setPreference(res.preference);
      setRevision(res.revision);
      setNotice(next === "skip_next" ? zh.m8PreferenceOn : zh.m8PreferenceOff);
    } catch (err) {
      const d = describeError(err);
      setError(d.headline ?? d.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-testid="experience-preference" className="flex flex-wrap items-center justify-end gap-2 text-[11px]">
      {preference === "skip_next" ? (
        <span
          data-testid="experience-preference-chip"
          className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-accent/50 bg-accent-soft px-2.5 py-1 text-accent-soft-foreground shadow-surface"
        >
          <span className="break-words">{zh.m8PreferencePending}</span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="experience-preference-undo"
            isDisabled={busy || !enabled}
            onPress={() => void send("reset")}
            className="h-5 min-w-0 rounded-full px-2 text-[11px]"
          >
            {busy ? zh.m8PreferenceSaving : zh.m8PreferenceUndo}
          </Button>
        </span>
      ) : (
        <span title={zh.m8PreferenceHint}>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="experience-preference-skip"
            aria-label={`${zh.m8PreferenceButton}。${zh.m8PreferenceHint}`}
            isDisabled={busy || !enabled}
            onPress={() => void send("skip_next")}
            className="h-6 rounded-full px-2 text-[11px] font-normal text-muted"
          >
            {busy ? zh.m8PreferenceSaving : zh.m8PreferenceButton}
          </Button>
        </span>
      )}
      <span aria-live="polite" className="sr-only">
        {notice ?? ""}
      </span>
      {error && (
        <span data-testid="experience-preference-error" role="alert" className="text-danger">
          {zh.m8PreferenceError.replace("{message}", error)}
        </span>
      )}
    </div>
  );
}

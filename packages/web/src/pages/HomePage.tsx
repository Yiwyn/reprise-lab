import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Button } from "@heroui/react";
import { MessageSquarePlus, Sparkles } from "lucide-react";
import { api } from "../api";
import { zh } from "../i18n/zh";
import { getSelectedScenarioId } from "../scenarioPref";
import { AlertBox, LoadingState } from "../components/ui";

export function HomePage() {
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .listSessions()
      .then((list) => {
        if (cancelled) return;
        if (list.length > 0) {
          navigate(`/sessions/${list[0].id}`, { replace: true });
        } else {
          setChecked(true);
        }
      })
      .catch(() => {
        if (!cancelled) setChecked(true);
      });
    return () => {
      cancelled = true;
    };
  }, [navigate]);

  const create = async () => {
    if (creating) return;
    setCreating(true);
    setError(null);
    try {
      const scenarioId = getSelectedScenarioId() || undefined;
      const info = await api.createSession(scenarioId ? { scenarioId } : {});
      navigate(`/sessions/${info.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  if (!checked) {
    return <LoadingState label={zh.loading} className="flex-1" />;
  }

  return (
    <div className="flex flex-1 flex-col items-center justify-center bg-background px-6 text-center">
      <span className="mb-5 flex h-14 w-14 items-center justify-center rounded-3xl bg-accent-soft text-accent-soft-foreground">
        <Sparkles size={26} />
      </span>
      <h1 className="text-2xl font-semibold tracking-tight text-foreground">{zh.welcomeTitle}</h1>
      <p className="mt-2 max-w-md text-sm leading-relaxed text-muted">{zh.welcomeHint}</p>
      <Button type="button" variant="primary" size="lg" data-testid="welcome-new-session" isDisabled={creating} onPress={() => void create()} className="mt-6 gap-2">
        <MessageSquarePlus size={17} />
        {creating ? "…" : zh.startNewSession}
      </Button>
      {error && (
        <div className="mt-4 w-full max-w-md text-left">
          <AlertBox status="danger">{error}</AlertBox>
        </div>
      )}
    </div>
  );
}

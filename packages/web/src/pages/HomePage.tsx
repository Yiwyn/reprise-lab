import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Button } from "@heroui/react";
import { MessageSquarePlus, Sparkles } from "lucide-react";
import { api } from "../api";
import { zh } from "../i18n/zh";
import { LoadingState } from "../components/ui";
import { getSelectedScenarioId } from "../scenarioPref";
import { filterSessionsByScenario } from "../state/sessionFilter";

export function HomePage() {
  const navigate = useNavigate();
  const [checked, setChecked] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .listSessions()
      .then((list) => {
        if (cancelled) return;
        // Skip empty leftovers created through the API; only redirect to sessions with messages
        // that belong to the scenario currently selected in the sidebar. Legacy sessions without
        // a scenario are never auto-opened since a scenario is required to chat.
        const selectedScenario = getSelectedScenarioId();
        const latest = selectedScenario
          ? filterSessionsByScenario(list, selectedScenario).find((s) => s.entryCount > 0)
          : undefined;
        if (latest) {
          navigate(`/sessions/${latest.id}`, { replace: true });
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
      <Button
        type="button"
        variant="primary"
        size="lg"
        data-testid="welcome-new-session"
        onPress={() => navigate("/new")}
        className="mt-6 gap-2"
      >
        <MessageSquarePlus size={17} />
        {zh.startNewSession}
      </Button>
    </div>
  );
}

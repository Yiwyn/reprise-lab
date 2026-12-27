import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../api";
import { zh } from "../i18n/zh";
import { getSelectedScenarioId } from "../scenarioPref";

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
    return <div className="flex flex-1 items-center justify-center text-sm text-[var(--muted)]">{zh.loading}</div>;
  }

  return (
    <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
      <h1 className="text-xl font-medium">{zh.welcomeTitle}</h1>
      <p className="mt-2 max-w-md text-sm text-[var(--muted)]">{zh.welcomeHint}</p>
      <button
        type="button"
        data-testid="welcome-new-session"
        onClick={() => void create()}
        disabled={creating}
        className="mt-6 rounded-lg bg-[var(--accent)] px-5 py-2 text-sm font-medium text-white disabled:opacity-50"
      >
        {creating ? "…" : zh.startNewSession}
      </button>
      {error && <div className="mt-3 text-sm text-[var(--danger)]">{error}</div>}
    </div>
  );
}

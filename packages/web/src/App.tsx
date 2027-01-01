import { useCallback, useEffect, useState, type ReactNode } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { Button } from "@heroui/react";
import type { RuntimeConfig } from "@reprise-lab/protocol";
import { ApiError, api, setToken } from "./api";
import { Sidebar } from "./components/Sidebar";
import { TokenGate } from "./components/TokenGate";
import { LoadingState } from "./components/ui";
import { zh } from "./i18n/zh";
import { ApiServerPage } from "./pages/ApiServerPage";
import { ArchivePage } from "./pages/ArchivePage";
import { ChatPage } from "./pages/ChatPage";
import { EvalsPage } from "./pages/EvalsPage";
import { HomePage } from "./pages/HomePage";
import { McpPage } from "./pages/McpPage";
import { MemoryPage } from "./pages/MemoryPage";
import { ModelsPage } from "./pages/ModelsPage";
import { ReplayPage } from "./pages/ReplayPage";
import { ScenariosPage } from "./pages/ScenariosPage";
import { SettingsPage } from "./pages/SettingsPage";
import { SkillsPage } from "./pages/SkillsPage";
import { useSessionStore } from "./state/sessionStore";
import { applyUiPrefs, loadUiPrefs } from "./uiPrefs";
import { wsClient } from "./ws";

function ErrorScreen({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <div className="text-base font-semibold text-foreground">{zh.loadErrorTitle}</div>
      <div className="max-w-md break-words text-sm text-muted">{message}</div>
      <Button type="button" variant="primary" onPress={onRetry}>
        {zh.retry}
      </Button>
    </div>
  );
}

export function App() {
  const [config, setConfig] = useState<RuntimeConfig | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [sidebarOpen, setSidebarOpen] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const cfg = await api.getConfig();
      setConfig(cfg);
      setAuthRequired(false);
      wsClient.connect();
    } catch (err) {
      if (err instanceof ApiError && (err.code === "UNAUTHORIZED" || err.status === 401)) {
        setAuthRequired(true);
        setConfig(null);
      } else {
        setLoadError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const mq = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
    const onChange = () => {
      const prefs = loadUiPrefs();
      if (prefs.theme === "system") applyUiPrefs(prefs);
    };
    mq?.addEventListener?.("change", onChange);
    return () => mq?.removeEventListener?.("change", onChange);
  }, []);

  useEffect(() => {
    wsClient.setUnauthorizedHandler(() => {
      setAuthRequired(true);
      setConfig(null);
    });
    const off = wsClient.onConnection((status) => {
      useSessionStore.getState().setConnection(status);
    });
    return () => {
      off();
      wsClient.setUnauthorizedHandler(undefined);
    };
  }, []);

  if (loading) {
    return <LoadingState label={zh.loading} className="h-full" />;
  }
  if (authRequired) {
    return (
      <TokenGate
        onSubmit={(token) => {
          setToken(token);
          void load();
        }}
      />
    );
  }
  if (loadError || !config) {
    return <ErrorScreen message={loadError ?? zh.loadErrorTitle} onRetry={() => void load()} />;
  }

  const isAdmin = config?.accessRole === "admin";
  const adminOnly = (element: ReactNode) => (isAdmin ? element : <Navigate to="/" replace />);

  return (
    <BrowserRouter>
      <div className="flex h-full bg-background text-foreground">
        {sidebarOpen && <Sidebar isAdmin={isAdmin} />}
        <main className="flex min-w-0 flex-1 flex-col bg-background">
          <Routes>
            <Route path="/" element={<HomePage />} />
            <Route
              path="/new"
              element={
                <ChatPage
                  config={config}
                  onToggleSidebar={() => setSidebarOpen((v) => !v)}
                />
              }
            />
            <Route
              path="/sessions/:id"
              element={
                <ChatPage
                  config={config}
                  onToggleSidebar={() => setSidebarOpen((v) => !v)}
                />
              }
            />
            <Route
              path="/replay/:id"
              element={<ReplayPage onToggleSidebar={() => setSidebarOpen((v) => !v)} />}
            />
            <Route
              path="/settings"
              element={adminOnly(
                <SettingsPage
                  config={config}
                  onConfigChange={setConfig}
                  onToggleSidebar={() => setSidebarOpen((v) => !v)}
                />,
              )}
            />
            <Route
              path="/settings/models"
              element={adminOnly(<ModelsPage onToggleSidebar={() => setSidebarOpen((v) => !v)} />)}
            />
            <Route
              path="/settings/permissions"
              element={adminOnly(
                <SettingsPage
                  config={config}
                  onConfigChange={setConfig}
                  onToggleSidebar={() => setSidebarOpen((v) => !v)}
                />,
              )}
            />
            <Route path="/settings/skills" element={adminOnly(<SkillsPage onToggleSidebar={() => setSidebarOpen((v) => !v)} />)} />
            <Route path="/settings/mcp" element={adminOnly(<McpPage onToggleSidebar={() => setSidebarOpen((v) => !v)} />)} />
            <Route path="/settings/scenarios" element={adminOnly(<ScenariosPage onToggleSidebar={() => setSidebarOpen((v) => !v)} />)} />
            <Route path="/settings/api-server" element={adminOnly(<ApiServerPage onToggleSidebar={() => setSidebarOpen((v) => !v)} />)} />
            <Route path="/settings/archive" element={adminOnly(<ArchivePage onToggleSidebar={() => setSidebarOpen((v) => !v)} />)} />
            <Route path="/memory" element={adminOnly(<MemoryPage onToggleSidebar={() => setSidebarOpen((v) => !v)} />)} />
            <Route path="/evals" element={adminOnly(<EvalsPage onToggleSidebar={() => setSidebarOpen((v) => !v)} />)} />
            <Route path="/evals/issues" element={adminOnly(<EvalsPage onToggleSidebar={() => setSidebarOpen((v) => !v)} />)} />
            <Route path="/evals/runs" element={adminOnly(<EvalsPage onToggleSidebar={() => setSidebarOpen((v) => !v)} />)} />
            <Route path="/evals/diagnoses" element={adminOnly(<EvalsPage onToggleSidebar={() => setSidebarOpen((v) => !v)} />)} />
            <Route path="/evals/cycles/:cycleId/:stage?" element={adminOnly(<EvalsPage onToggleSidebar={() => setSidebarOpen((v) => !v)} />)} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </main>
      </div>
    </BrowserRouter>
  );
}

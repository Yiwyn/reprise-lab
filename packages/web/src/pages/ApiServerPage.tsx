import { useCallback, useEffect, useState } from "react";
import { Button, Card, Chip, Input, Label } from "@heroui/react";
import { ChevronRight, Copy, KeyRound, RefreshCw } from "lucide-react";
import type { ApiServerKeyUpdateResult, ApiServerSettings } from "@reprise-lab/protocol";
import { api } from "../api";
import { SettingsLayout } from "../components/SettingsLayout";
import { AlertBox, LoadingState } from "../components/ui";
import { zh } from "../i18n/zh";

export function ApiServerPage({ onToggleSidebar }: { onToggleSidebar: () => void }) {
  const [settings, setSettings] = useState<ApiServerSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [customKey, setCustomKey] = useState("");
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  // Usage-example cards are collapsed by default; keyed by example id.
  const [openExamples, setOpenExamples] = useState<Record<string, boolean>>({});

  const load = useCallback(async () => {
    try {
      const data = await api.getApiServerSettings();
      setSettings(data);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const baseUrl = `${window.location.origin}/v1`;

  const copy = async (text: string, target: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(target);
      window.setTimeout(() => setCopied((cur) => (cur === target ? null : cur)), 1500);
    } catch {
      // clipboard unavailable (non-secure context) — user can copy manually
    }
  };

  const applyResult = (result: ApiServerKeyUpdateResult) => {
    // Ordinary access keys do not replace the admin credential this page is authenticated with,
    // so the browser token must not be swapped for the newly revealed ordinary key.
    setSettings({
      authEnabled: result.authEnabled,
      keySource: result.keySource,
      envOverride: result.envOverride,
      keyPreview: result.keyPreview,
      adminSource: result.adminSource,
      adminPreview: result.adminPreview,
    });
  };

  const runUpdate = async (action: () => Promise<ApiServerKeyUpdateResult>, onDone: (result: ApiServerKeyUpdateResult) => void) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await action();
      applyResult(result);
      onDone(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const saveCustom = async () => {
    if (busy || !settings || settings.envOverride) return;
    const key = customKey.trim();
    if (key.length < 8 || key.length > 256 || /\s/.test(key)) {
      setError(zh.apiServerKeyInvalid);
      return;
    }
    await runUpdate(
      () => api.updateApiServerKey({ action: "set", key }),
      (result) => {
        setRevealedKey(result.key);
        setCustomKey("");
      },
    );
  };

  const generate = async () => {
    if (busy || !settings || settings.envOverride) return;
    if (settings.authEnabled && !window.confirm(zh.apiServerGenerateConfirm)) return;
    await runUpdate(
      () => api.updateApiServerKey({ action: "generate" }),
      (result) => setRevealedKey(result.key),
    );
  };

  const disable = async () => {
    if (busy || !settings || settings.envOverride) return;
    if (!window.confirm(zh.apiServerDisableConfirm)) return;
    await runUpdate(
      () => api.updateApiServerKey({ action: "disable" }),
      () => setRevealedKey(null),
    );
  };

  const sourceLabel = settings
    ? settings.keySource === "env"
      ? zh.apiServerSourceEnv
      : settings.keySource === "config"
        ? zh.apiServerSourceConfig
        : zh.apiServerSourceNone
    : zh.apiServerSourceNone;
  const adminSourceLabel = settings
    ? settings.adminSource === "env"
      ? zh.apiServerAdminSourceEnv
      : settings.adminSource === "local"
        ? zh.apiServerAdminSourceLocal
        : zh.apiServerAdminSourceNone
    : zh.apiServerAdminSourceNone;

  const authHeader = `-H "Authorization: Bearer $API_SERVER_KEY"`;
  const examples: Array<{
    id: string;
    title: string;
    desc: string;
    code?: string;
    params?: Array<{ name: string; required?: boolean; desc: string }>;
  }> = [
    {
      id: "models",
      title: zh.apiServerExampleModelsTitle,
      desc: zh.apiServerExampleModelsDesc,
      code: `curl ${baseUrl}/models \\
  ${authHeader}`,
    },
    {
      id: "chat",
      title: zh.apiServerExampleChatTitle,
      desc: zh.apiServerExampleChatDesc,
      code: `# 必须指定场景；model 可省略（使用场景模型或全局默认模型）
curl ${baseUrl}/chat/completions \\
  ${authHeader} \\
  -H "Content-Type: application/json" \\
  -d '{"scenario_id":"crm","messages":[{"role":"user","content":"你好"}]}'

# 也可以用请求头 X-Scenario-Id 指定场景
curl ${baseUrl}/chat/completions \\
  ${authHeader} \\
  -H "X-Scenario-Id: crm" \\
  -H "Content-Type: application/json" \\
  -d '{"messages":[{"role":"user","content":"你好"}]}'`,
    },
    {
      id: "stream",
      title: zh.apiServerExampleStreamTitle,
      desc: zh.apiServerExampleStreamDesc,
      code: `curl -N ${baseUrl}/chat/completions \\
  ${authHeader} \\
  -H "Content-Type: application/json" \\
  -d '{"scenario_id":"crm","stream":true,"stream_options":{"include_usage":true},"messages":[{"role":"user","content":"你好"}]}'`,
    },
    {
      id: "continue",
      title: zh.apiServerExampleContinueTitle,
      desc: zh.apiServerExampleContinueDesc,
      code: `curl ${baseUrl}/chat/completions \\
  ${authHeader} \\
  -H "Content-Type: application/json" \\
  -d '{"scenario_id":"crm","conversation_id":"<conversation_id>","messages":[{"role":"user","content":"继续刚才的话题"}]}'`,
    },
    {
      id: "params",
      title: zh.apiServerExampleParamsTitle,
      desc: zh.apiServerExampleParamsDesc,
      params: [
        { name: "scenario_id", required: true, desc: zh.apiServerParamScenarioDesc },
        { name: "model", desc: zh.apiServerParamModelDesc },
        { name: "messages / input", required: true, desc: zh.apiServerParamMessagesDesc },
        { name: "conversation_id", desc: zh.apiServerParamConversationDesc },
        { name: "permission_mode", desc: zh.apiServerParamPermissionDesc },
        { name: "stream", desc: zh.apiServerParamStreamDesc },
      ],
    },
    {
      id: "run",
      title: zh.apiServerExampleRunTitle,
      desc: zh.apiServerExampleRunDesc,
      code: `# 立即返回 202 与 run 对象（id 形如 run_xxxx）；必须指定场景
curl ${baseUrl}/runs \\
  ${authHeader} \\
  -H "Content-Type: application/json" \\
  -d '{"scenario_id":"crm","input":"帮我看一下 README","permission_mode":"auto_allow"}'`,
    },
    {
      id: "run-continue",
      title: zh.apiServerExampleRunContinueTitle,
      desc: zh.apiServerExampleRunContinueDesc,
      code: `# 第一轮：返回 202 与 run 对象，响应内含 conversation_id（响应头 X-Conversation-Id）
RUN1=$(curl -s ${baseUrl}/runs \\
  ${authHeader} \\
  -H "Content-Type: application/json" \\
  -d '{"scenario_id":"crm","input":"帮我看下工单 A"}')
CONV_ID=$(echo "$RUN1" | sed -n 's/.*"conversation_id":"\\([^"]*\\)".*/\\1/p')

# 第二轮：带上 conversation_id 继续同一会话（每轮都必须带一致的 scenario_id）
curl ${baseUrl}/runs \\
  ${authHeader} \\
  -H "Content-Type: application/json" \\
  -d "{\\"scenario_id\\":\\"crm\\",\\"conversation_id\\":\\"$CONV_ID\\",\\"input\\":\\"再看下工单 B\\"}"`,
    },
    {
      id: "run-lifecycle",
      title: zh.apiServerExampleRunLifecycleTitle,
      desc: zh.apiServerExampleRunLifecycleDesc,
      code: `# 查询状态 / 订阅 SSE 事件流（断线重连用 Last-Event-ID 或 ?after=<seq>）/ 取消
curl ${baseUrl}/runs/<run_id> \\
  ${authHeader}
curl -N ${baseUrl}/runs/<run_id>/events \\
  ${authHeader}
curl -X POST ${baseUrl}/runs/<run_id>/cancel \\
  ${authHeader}`,
    },
  ];

  return (
    <SettingsLayout
      testId="api-server-page"
      title={zh.apiServerTitle}
      onToggleSidebar={onToggleSidebar}
      maxWidth="max-w-3xl"
      actions={
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="api-server-refresh"
          isDisabled={busy}
          onPress={() => void load()}
          className="gap-1.5"
        >
          <RefreshCw size={14} />
          {zh.apiServerRefresh}
        </Button>
      }
    >
      {error && (
        <AlertBox status="danger" testId="api-server-error">
          {error}
        </AlertBox>
      )}
      {loading && !settings ? (
        <LoadingState label={zh.apiServerLoading} className="py-10" />
      ) : (
        settings && (
          <>
            <Card className="gap-3 p-5">
              <h2 className="text-sm font-semibold text-foreground">{zh.apiServerEndpoints}</h2>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="text-muted">{zh.apiServerBaseUrl}:</span>
                <code
                  data-testid="api-server-base-url"
                  className="rounded-lg bg-surface-secondary px-2.5 py-1 font-mono text-foreground"
                >
                  {baseUrl}
                </code>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="api-server-copy-base"
                  onPress={() => void copy(baseUrl, "base")}
                  className="gap-1"
                >
                  <Copy size={13} />
                  {copied === "base" ? zh.apiServerCopied : zh.apiServerCopy}
                </Button>
              </div>
              <div className="text-xs leading-relaxed text-muted" data-testid="api-server-endpoints">
                {zh.apiServerEndpointsList}
              </div>
            </Card>

            <Card data-testid="api-server-key-section" className="gap-3 p-5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-accent-soft text-accent-soft-foreground">
                  <KeyRound size={15} />
                </span>
                <h2 className="text-sm font-semibold text-foreground">{zh.apiServerAuthSection}</h2>
                <span data-testid="api-server-auth-status">
                  <Chip color={settings.authEnabled ? "accent" : "default"} variant="soft" size="sm">
                    {settings.authEnabled ? zh.apiServerAuthEnabled : zh.apiServerAuthDisabled}
                  </Chip>
                </span>
              </div>

              <div className="grid gap-2 rounded-xl bg-surface-secondary px-3.5 py-3 text-xs sm:grid-cols-2">
                <div className="font-medium text-foreground sm:col-span-2">{zh.apiServerOrdinarySection}</div>
                <div>
                  <span className="text-muted">{zh.apiServerPreview}: </span>
                  <code data-testid="api-server-key-preview" className="font-mono text-foreground">
                    {settings.keyPreview ?? "—"}
                  </code>
                </div>
                <div>
                  <span className="text-muted">{zh.apiServerKeySource}: </span>
                  <span data-testid="api-server-key-source" className="text-foreground">
                    {sourceLabel}
                  </span>
                </div>
                <div className="text-muted sm:col-span-2">
                  {zh.apiServerConfigFile}: <span className="font-mono">{zh.apiServerConfigFileValue}</span>
                </div>
              </div>

              <div className="grid gap-2 rounded-xl bg-surface-secondary px-3.5 py-3 text-xs sm:grid-cols-2">
                <div className="font-medium text-foreground sm:col-span-2">{zh.apiServerAdminSection}</div>
                <div>
                  <span className="text-muted">{zh.apiServerPreview}: </span>
                  <code data-testid="api-server-admin-preview" className="font-mono text-foreground">
                    {settings.adminPreview ?? "—"}
                  </code>
                </div>
                <div>
                  <span className="text-muted">{zh.apiServerKeySource}: </span>
                  <span data-testid="api-server-admin-source" className="text-foreground">
                    {adminSourceLabel}
                  </span>
                </div>
                <div className="text-muted sm:col-span-2">{zh.apiServerAdminNote}</div>
              </div>

              {settings.envOverride && (
                <AlertBox status="default" testId="api-server-env-note">
                  {zh.apiServerEnvNote}
                </AlertBox>
              )}

              {revealedKey && (
                <Card
                  data-testid="api-server-revealed"
                  className="gap-2.5 border border-accent/30 bg-accent-soft p-4 shadow-none"
                >
                  <div className="text-sm font-medium text-foreground">{zh.apiServerRevealedTitle}</div>
                  <div className="flex flex-wrap items-center gap-2">
                    <code
                      data-testid="api-server-revealed-key"
                      className="break-all rounded-lg bg-surface px-2.5 py-1.5 font-mono text-xs text-foreground"
                    >
                      {revealedKey}
                    </code>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="api-server-copy-key"
                      onPress={() => void copy(revealedKey, "key")}
                      className="gap-1"
                    >
                      <Copy size={13} />
                      {copied === "key" ? zh.apiServerCopied : zh.apiServerCopy}
                    </Button>
                  </div>
                  <div className="text-xs text-muted">{zh.apiServerRevealedHint}</div>
                </Card>
              )}

              {!settings.envOverride && (
                <form
                  className="flex flex-col gap-3"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void saveCustom();
                  }}
                >
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="api-server-key-input" className="text-xs text-muted">
                      {zh.apiServerSetLabel}
                    </Label>
                    <Input
                      id="api-server-key-input"
                      type="password"
                      autoComplete="new-password"
                      fullWidth
                      data-testid="api-server-key-input"
                      placeholder={zh.apiServerSetPlaceholder}
                      value={customKey}
                      onChange={(e) => setCustomKey(e.target.value)}
                    />
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button type="submit" size="sm" variant="primary" data-testid="api-server-save-key" isDisabled={busy}>
                      {busy ? zh.apiServerSaving : zh.apiServerSetSave}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="api-server-generate-key"
                      isDisabled={busy}
                      onPress={() => void generate()}
                    >
                      {zh.apiServerGenerate}
                    </Button>
                    {settings.keySource === "config" && (
                      <Button
                        type="button"
                        size="sm"
                        variant="danger-soft"
                        data-testid="api-server-disable-auth"
                        isDisabled={busy}
                        onPress={() => void disable()}
                      >
                        {zh.apiServerDisable}
                      </Button>
                    )}
                  </div>
                </form>
              )}
            </Card>

            <Card className="gap-3 p-5">
              <h2 className="text-sm font-semibold text-foreground">{zh.apiServerCurlTitle}</h2>
              <p className="text-xs text-muted">{zh.apiServerCurlHint}</p>
              <div data-testid="api-server-examples" className="flex flex-col gap-2">
                {examples.map((example) => {
                  const open = Boolean(openExamples[example.id]);
                  const copyKey = `example:${example.id}`;
                  return (
                    <div
                      key={example.id}
                      data-testid={`api-server-example-${example.id}`}
                      className="rounded-xl border border-separator bg-surface"
                    >
                      <button
                        type="button"
                        data-testid={`api-server-example-toggle-${example.id}`}
                        aria-expanded={open}
                        onClick={() => setOpenExamples((prev) => ({ ...prev, [example.id]: !prev[example.id] }))}
                        className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left"
                      >
                        <ChevronRight
                          size={14}
                          className={`shrink-0 text-muted transition-transform ${open ? "rotate-90" : ""}`}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block text-xs font-medium text-foreground">{example.title}</span>
                          <span className="block text-[11px] text-muted">{example.desc}</span>
                        </span>
                      </button>
                      {open && (
                        <div className="flex flex-col gap-2 px-3.5 pb-3.5">
                          {example.code && (
                            <div className="relative">
                              <pre
                                data-testid={`api-server-example-code-${example.id}`}
                                className="scrollbar-thin overflow-x-auto rounded-xl bg-surface-secondary p-3.5 pr-16 font-mono text-[11px] leading-relaxed text-foreground"
                              >
                                {example.code}
                              </pre>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                data-testid={`api-server-example-copy-${example.id}`}
                                onPress={() => void copy(example.code ?? "", copyKey)}
                                className="absolute right-2 top-2 gap-1"
                              >
                                <Copy size={12} />
                                {copied === copyKey ? zh.apiServerCopied : zh.apiServerCopy}
                              </Button>
                            </div>
                          )}
                          {example.params && (
                            <ul className="flex flex-col gap-2">
                              {example.params.map((param) => (
                                <li
                                  key={param.name}
                                  data-testid="api-server-param"
                                  className="rounded-xl bg-surface-secondary px-3 py-2 text-xs"
                                >
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <code className="font-mono text-foreground">{param.name}</code>
                                    <Chip color={param.required ? "accent" : "default"} variant="soft" size="sm">
                                      {param.required ? zh.apiServerParamRequired : zh.apiServerParamOptional}
                                    </Chip>
                                  </div>
                                  <div className="mt-1 leading-relaxed text-muted">{param.desc}</div>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </Card>
          </>
        )
      )}
    </SettingsLayout>
  );
}

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Button, Card, Chip, Input, Label, TextArea } from "@heroui/react";
import { Activity, ChevronRight, Pencil, Plus, RefreshCw, RotateCw, Save, Trash2, X } from "lucide-react";
import type {
  CreateMcpServerInput,
  McpProbeResult,
  McpScope,
  McpServerConfigInput,
  McpServerStatus,
  McpStatus,
} from "@reprise-lab/protocol";
import { api } from "../api";
import { SettingsLayout } from "../components/SettingsLayout";
import { AlertBox, CheckboxField, LoadingState, SelectField } from "../components/ui";
import { zh } from "../i18n/zh";

function stateLabel(state: McpServerStatus["state"]): string {
  switch (state) {
    case "connected":
      return zh.mcpStateConnected;
    case "connecting":
      return zh.mcpStateConnecting;
    case "failed":
      return zh.mcpStateFailed;
    case "disconnected":
      return zh.mcpStateDisconnected;
    default:
      return zh.mcpStateDisabled;
  }
}

function stateColor(state: McpServerStatus["state"]): "success" | "warning" | "danger" | "default" {
  switch (state) {
    case "connected":
      return "success";
    case "connecting":
      return "warning";
    case "failed":
      return "danger";
    default:
      return "default";
  }
}

function permissionLabel(permission: "allow" | "ask" | "deny" | undefined): string {
  return permission === "allow" ? zh.mcpPermissionAllow : permission === "deny" ? zh.mcpPermissionDeny : zh.mcpPermissionAsk;
}

function permissionColor(permission: "allow" | "ask" | "deny" | undefined): "success" | "danger" | "warning" {
  if (permission === "allow") return "success";
  if (permission === "deny") return "danger";
  return "warning";
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---- form <-> config conversion (ADR-018) ----------------------------------

interface McpFormState {
  name: string;
  scope: McpScope;
  transport: "stdio" | "http";
  description: string;
  timeout: string;
  enabled: boolean;
  command: string;
  args: string;
  cwd: string;
  env: string;
  url: string;
  headers: string;
  forwardHeaders: string;
  headersFromRequest: string;
}

function emptyForm(scope: McpScope): McpFormState {
  return {
    name: "",
    scope,
    transport: "stdio",
    description: "",
    timeout: "",
    enabled: true,
    command: "",
    args: "",
    cwd: "",
    env: "",
    url: "",
    headers: "",
    forwardHeaders: "",
    headersFromRequest: "",
  };
}

function formFromServer(server: McpServerStatus): McpFormState {
  const config = server.config;
  const lines = (map: Record<string, string> | undefined, sep: "=" | ": ") =>
    map
      ? Object.entries(map)
          .map(([k, v]) => `${k}${sep}${v}`)
          .join("\n")
      : "";
  return {
    name: server.name,
    scope: config?.scope ?? server.source,
    transport: config?.transport ?? server.transport,
    description: config?.description ?? "",
    timeout: config?.timeout !== undefined ? String(config.timeout) : "",
    enabled: server.enabled,
    command: config?.command ?? "",
    args: (config?.args ?? []).join("\n"),
    cwd: config?.cwd ?? "",
    env: lines(config?.env, "="),
    url: config?.url ?? "",
    headers: lines(config?.headers, ": "),
    forwardHeaders: (config?.forwardHeaders ?? []).join("\n"),
    headersFromRequest: lines(config?.headersFromRequest, ": "),
  };
}

/** Parse "KEY=VALUE" or "Name: Value" lines; blank lines and # comments are ignored. */
function parsePairs(text: string, sep: "=" | ":", label: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf(sep);
    const key = idx > 0 ? line.slice(0, idx).trim() : "";
    if (idx <= 0 || !key) throw new Error(`${label}：格式不正确 "${line}"`);
    out[key] = line.slice(idx + 1).trim();
  }
  return out;
}

function splitLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** Convert the page-side form into an API payload (shared by save and probe). */
function buildConfigFields(form: McpFormState): McpServerConfigInput {
  const timeoutText = form.timeout.trim();
  const timeout = timeoutText ? Number(timeoutText) : undefined;
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) {
    throw new Error("超时必须是大于 0 的秒数");
  }
  const common = {
    scope: form.scope,
    enabled: form.enabled,
    ...(form.description.trim() ? { description: form.description.trim() } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
  };
  if (form.transport === "http") {
    const headers = parsePairs(form.headers, ":", zh.mcpFormHeaders);
    const forwardHeaders = splitLines(form.forwardHeaders);
    const headersFromRequest = parsePairs(form.headersFromRequest, ":", zh.mcpFormHeadersFromRequest);
    if (!form.url.trim()) throw new Error("HTTP 服务器需要填写 URL");
    return {
      ...common,
      transport: "http",
      url: form.url.trim(),
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(forwardHeaders.length > 0 ? { forwardHeaders } : {}),
      ...(Object.keys(headersFromRequest).length > 0 ? { headersFromRequest } : {}),
    };
  }
  const command = form.command.trim();
  if (!command) throw new Error("stdio 服务器需要填写命令");
  const env = parsePairs(form.env, "=", zh.mcpFormEnv);
  const args = splitLines(form.args);
  return {
    ...common,
    transport: "stdio",
    command,
    ...(args.length > 0 ? { args } : {}),
    ...(form.cwd.trim() ? { cwd: form.cwd.trim() } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
  };
}

export function McpPage({ onToggleSidebar }: { onToggleSidebar: () => void }) {
  const [status, setStatus] = useState<McpStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  // Page-side configuration form (create or edit)
  const [formOpen, setFormOpen] = useState(false);
  const [editingName, setEditingName] = useState<string | null>(null);
  const [form, setForm] = useState<McpFormState>(() => emptyForm("project"));
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<McpProbeResult | null>(null);
  // Server-card tool lists are collapsed by default; keyed by server name.
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});

  const load = useCallback(async (silent = false) => {
    try {
      const next = await api.getMcpStatus();
      setStatus(next);
      if (!silent) setError(null);
    } catch (err) {
      if (!silent) setError(errorText(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const timer = window.setInterval(() => void load(true), 2500);
    return () => window.clearInterval(timer);
  }, [load]);

  const toggleEnabled = async (server: McpServerStatus) => {
    if (busy) return;
    setBusy(server.name);
    setError(null);
    try {
      const next = await api.setMcpEnabled(server.name, !server.enabled);
      setStatus(next);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const reconnect = async (server: McpServerStatus) => {
    if (busy) return;
    setBusy(server.name);
    setError(null);
    try {
      const next = await api.reconnectMcp(server.name);
      setStatus(next);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const reloadConfig = async () => {
    if (reloading) return;
    setReloading(true);
    setError(null);
    try {
      const next = await api.reloadMcp();
      setStatus(next);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setReloading(false);
    }
  };

  const openCreate = () => {
    setEditingName(null);
    setForm(emptyForm("project"));
    setFormError(null);
    setNotice(null);
    setConfirmDelete(null);
    setProbeResult(null);
    setFormOpen(true);
  };

  const openEdit = (server: McpServerStatus) => {
    setEditingName(server.name);
    setForm(formFromServer(server));
    setFormError(null);
    setNotice(null);
    setConfirmDelete(null);
    setProbeResult(null);
    setFormOpen(true);
  };

  const closeForm = () => {
    if (saving || probing) return;
    setFormOpen(false);
    setEditingName(null);
    setFormError(null);
    setProbeResult(null);
  };

  const updateForm = (patch: Partial<McpFormState>) => {
    setForm((prev) => ({ ...prev, ...patch }));
    setProbeResult(null);
  };

  const probe = async () => {
    if (probing || saving) return;
    setProbing(true);
    setProbeResult(null);
    setFormError(null);
    try {
      const fields = buildConfigFields(form);
      const name = form.name.trim();
      const result = await api.probeMcp({ ...(name ? { name } : {}), ...fields });
      setProbeResult(result);
    } catch (err) {
      setFormError(errorText(err));
    } finally {
      setProbing(false);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setFormError(null);
    try {
      const fields = buildConfigFields(form);
      if (editingName) {
        const next = await api.updateMcpServer(editingName, fields);
        setStatus(next);
        setNotice(`${zh.mcpSaved}：${editingName}`);
      } else {
        const name = form.name.trim();
        if (!name) throw new Error("请填写服务器名称");
        const input: CreateMcpServerInput = { name, ...fields };
        const next = await api.createMcpServer(input);
        setStatus(next);
        setNotice(`${zh.mcpCreated}${name}`);
      }
      setFormOpen(false);
      setEditingName(null);
      setError(null);
    } catch (err) {
      setFormError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const deleteServer = async (name: string) => {
    if (busy) return;
    setBusy(name);
    setError(null);
    setNotice(null);
    try {
      const next = await api.deleteMcpServer(name);
      setStatus(next);
      if (editingName === name) {
        setFormOpen(false);
        setEditingName(null);
      }
      setConfirmDelete(null);
      setNotice(`${zh.mcpDeleted}${name}`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <SettingsLayout
      testId="mcp-page"
      title={zh.mcpTitle}
      onToggleSidebar={onToggleSidebar}
      maxWidth="max-w-3xl"
      actions={
        <>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="mcp-reload-config"
            isDisabled={reloading}
            onPress={() => void reloadConfig()}
            className="gap-1.5"
          >
            <RefreshCw size={14} />
            {reloading ? zh.mcpReloadingConfig : zh.mcpReloadConfig}
          </Button>
          <Button type="button" size="sm" variant="ghost" data-testid="mcp-refresh" onPress={() => void load()}>
            {zh.mcpRefresh}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="primary"
            data-testid="mcp-new"
            onPress={openCreate}
            className="gap-1.5"
          >
            <Plus size={14} />
            {zh.mcpAddServer}
          </Button>
        </>
      }
    >
      {!formOpen && <p className="text-xs leading-relaxed text-muted">{zh.mcpHint}</p>}

      {formOpen && (
        <form data-testid="mcp-form" onSubmit={(e) => void submit(e)} className="w-full">
          <Card className="gap-3 p-4">
            <div className="flex items-center justify-between gap-2">
              <div data-testid="mcp-form-title" className="text-sm font-semibold text-foreground">
                {editingName ? `${zh.mcpFormEditTitle}：${editingName}` : zh.mcpFormNewTitle}
              </div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                isIconOnly
                aria-label={zh.mcpFormCancel}
                data-testid="mcp-form-close"
                isDisabled={saving || probing}
                onPress={closeForm}
              >
                <X size={14} />
              </Button>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="mcp-form-name" className="text-xs text-muted">
                  {zh.mcpFormName}
                </Label>
                <Input
                  id="mcp-form-name"
                  data-testid="mcp-form-name"
                  fullWidth
                  variant="secondary"
                  value={form.name}
                  disabled={Boolean(editingName)}
                  onChange={(e) => updateForm({ name: e.target.value })}
                  placeholder={zh.mcpFormNamePlaceholder}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="mcp-form-description" className="text-xs text-muted">
                  {zh.mcpFormDescription}
                </Label>
                <Input
                  id="mcp-form-description"
                  data-testid="mcp-form-description"
                  fullWidth
                  variant="secondary"
                  value={form.description}
                  onChange={(e) => updateForm({ description: e.target.value })}
                  placeholder="例如：CRM 业务系统 MCP"
                />
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <div className="flex flex-col gap-1.5">
                <Label className="text-xs text-muted">{zh.mcpFormTransport}</Label>
                <SelectField
                  testId="mcp-form-transport"
                  ariaLabel={zh.mcpFormTransport}
                  value={form.transport}
                  onChange={(value) => updateForm({ transport: value === "http" ? "http" : "stdio" })}
                  options={[
                    { value: "stdio", label: zh.mcpTransportStdio },
                    { value: "http", label: zh.mcpTransportHttp },
                  ]}
                />
              </div>
              <div className="flex flex-col gap-1.5 sm:col-span-2">
                <Label className="text-xs text-muted">{zh.mcpFormScope}</Label>
                <SelectField
                  testId="mcp-form-scope"
                  ariaLabel={zh.mcpFormScope}
                  value={form.scope}
                  onChange={(value) => updateForm({ scope: value === "global" ? "global" : "project" })}
                  options={[
                    { value: "project", label: zh.mcpFormScopeProject },
                    { value: "global", label: zh.mcpFormScopeGlobal },
                  ]}
                />
              </div>
            </div>

            {form.transport === "stdio" ? (
              <>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="mcp-form-command" className="text-xs text-muted">
                      {zh.mcpFormCommand}
                    </Label>
                    <Input
                      id="mcp-form-command"
                      data-testid="mcp-form-command"
                      fullWidth
                      variant="secondary"
                      value={form.command}
                      onChange={(e) => updateForm({ command: e.target.value })}
                      placeholder={zh.mcpFormCommandPlaceholder}
                      className="font-mono"
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="mcp-form-timeout" className="text-xs text-muted">
                      {zh.mcpFormTimeout}
                    </Label>
                    <Input
                      id="mcp-form-timeout"
                      data-testid="mcp-form-timeout"
                      fullWidth
                      variant="secondary"
                      type="number"
                      min={1}
                      value={form.timeout}
                      onChange={(e) => updateForm({ timeout: e.target.value })}
                      placeholder="60"
                    />
                  </div>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="mcp-form-args" className="text-xs text-muted">
                    {zh.mcpFormArgs}
                  </Label>
                  <TextArea
                    id="mcp-form-args"
                    data-testid="mcp-form-args"
                    fullWidth
                    variant="secondary"
                    value={form.args}
                    onChange={(e) => updateForm({ args: e.target.value })}
                    placeholder={zh.mcpFormArgsPlaceholder}
                    rows={3}
                    className="resize-y font-mono text-xs"
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="mcp-form-cwd" className="text-xs text-muted">
                    {zh.mcpFormCwd}
                  </Label>
                  <Input
                    id="mcp-form-cwd"
                    data-testid="mcp-form-cwd"
                    fullWidth
                    variant="secondary"
                    value={form.cwd}
                    onChange={(e) => updateForm({ cwd: e.target.value })}
                    placeholder={zh.mcpFormCwdPlaceholder}
                    className="font-mono"
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="mcp-form-env" className="text-xs text-muted">
                    {zh.mcpFormEnv}
                  </Label>
                  <TextArea
                    id="mcp-form-env"
                    data-testid="mcp-form-env"
                    fullWidth
                    variant="secondary"
                    value={form.env}
                    onChange={(e) => updateForm({ env: e.target.value })}
                    placeholder={zh.mcpFormEnvPlaceholder}
                    rows={3}
                    className="resize-y font-mono text-xs"
                  />
                </div>
              </>
            ) : (
              <>
                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="flex flex-col gap-1.5 sm:col-span-2">
                    <Label htmlFor="mcp-form-url" className="text-xs text-muted">
                      {zh.mcpFormUrl}
                    </Label>
                    <Input
                      id="mcp-form-url"
                      data-testid="mcp-form-url"
                      fullWidth
                      variant="secondary"
                      value={form.url}
                      onChange={(e) => updateForm({ url: e.target.value })}
                      placeholder={zh.mcpFormUrlPlaceholder}
                      className="font-mono"
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="mcp-form-timeout-http" className="text-xs text-muted">
                      {zh.mcpFormTimeout}
                    </Label>
                    <Input
                      id="mcp-form-timeout-http"
                      data-testid="mcp-form-timeout"
                      fullWidth
                      variant="secondary"
                      type="number"
                      min={1}
                      value={form.timeout}
                      onChange={(e) => updateForm({ timeout: e.target.value })}
                      placeholder="60"
                    />
                  </div>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="mcp-form-headers" className="text-xs text-muted">
                    {zh.mcpFormHeaders}
                  </Label>
                  <TextArea
                    id="mcp-form-headers"
                    data-testid="mcp-form-headers"
                    fullWidth
                    variant="secondary"
                    value={form.headers}
                    onChange={(e) => updateForm({ headers: e.target.value })}
                    placeholder={zh.mcpFormHeadersPlaceholder}
                    rows={3}
                    className="resize-y font-mono text-xs"
                  />
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="mcp-form-forward-headers" className="text-xs text-muted">
                      {zh.mcpFormForwardHeaders}
                    </Label>
                    <TextArea
                      id="mcp-form-forward-headers"
                      data-testid="mcp-form-forward-headers"
                      fullWidth
                      variant="secondary"
                      value={form.forwardHeaders}
                      onChange={(e) => updateForm({ forwardHeaders: e.target.value })}
                      placeholder={zh.mcpFormForwardHeadersPlaceholder}
                      rows={3}
                      className="resize-y font-mono text-xs"
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="mcp-form-headers-from-request" className="text-xs text-muted">
                      {zh.mcpFormHeadersFromRequest}
                    </Label>
                    <TextArea
                      id="mcp-form-headers-from-request"
                      data-testid="mcp-form-headers-from-request"
                      fullWidth
                      variant="secondary"
                      value={form.headersFromRequest}
                      onChange={(e) => updateForm({ headersFromRequest: e.target.value })}
                      placeholder={zh.mcpFormHeadersFromRequestPlaceholder}
                      rows={3}
                      className="resize-y font-mono text-xs"
                    />
                  </div>
                </div>
              </>
            )}

            <div className="text-xs leading-relaxed text-muted">{zh.mcpFormSecretHint}</div>
            <CheckboxField testId="mcp-form-enabled" isSelected={form.enabled} onChange={(v) => updateForm({ enabled: v })}>
              {zh.mcpFormEnabled}
            </CheckboxField>

            {formError && (
              <AlertBox status="danger" testId="mcp-form-error">
                {formError}
              </AlertBox>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" size="sm" variant="primary" data-testid="mcp-form-save" isDisabled={saving || probing} className="gap-1.5">
                <Save size={13} />
                {saving ? zh.mcpFormSaving : zh.mcpFormSave}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="mcp-form-probe"
                isDisabled={saving || probing}
                onPress={() => void probe()}
                className="gap-1.5"
              >
                <Activity size={13} />
                {probing ? zh.mcpProbeTesting : zh.mcpProbe}
              </Button>
              <Button type="button" size="sm" variant="ghost" data-testid="mcp-form-cancel" isDisabled={saving || probing} onPress={closeForm}>
                {zh.mcpFormCancel}
              </Button>
              <span className="text-[11px] text-muted">{zh.mcpProbeHint}</span>
            </div>
            {probeResult && (
              <div
                data-testid="mcp-probe-result"
                data-ok={probeResult.ok ? "true" : "false"}
                className={`flex flex-col gap-2 rounded-xl border px-3 py-2.5 text-xs ${
                  probeResult.ok
                    ? "border-border bg-surface-secondary text-foreground"
                    : "border-danger bg-danger-soft text-danger-soft-foreground"
                }`}
              >
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span data-testid="mcp-probe-message" className="font-medium">
                    {probeResult.ok ? zh.mcpProbeSuccess : zh.mcpProbeFailed}：{probeResult.message}
                  </span>
                  <span className="text-muted">
                    {zh.mcpProbeLatency} {probeResult.latencyMs} ms
                  </span>
                </div>
                {probeResult.ok && probeResult.tools.length > 0 && (
                  <ul data-testid="mcp-probe-tools" className="flex flex-col gap-1.5">
                    {probeResult.tools.map((tool) => (
                      <li
                        key={tool.name}
                        data-testid="mcp-probe-tool"
                        className="rounded-lg border border-separator bg-surface px-2.5 py-1.5"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="break-all font-mono text-[11px] text-foreground">{tool.name}</span>
                          <Chip color={permissionColor(tool.permission)} variant="soft" size="sm">
                            {permissionLabel(tool.permission)}
                          </Chip>
                        </div>
                        {tool.description && (
                          <div className="mt-0.5 break-words text-[11px] text-muted">{tool.description}</div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </Card>
        </form>
      )}

      {!formOpen && (
        <>
      {notice && (
        <AlertBox status="success" testId="mcp-notice">
          {notice}
        </AlertBox>
      )}
      {error && (
        <AlertBox status="danger" testId="mcp-error">
          {error}
        </AlertBox>
      )}
      {status && status.errors.length > 0 && (
        <AlertBox status="danger" testId="mcp-config-errors">
          <div className="font-medium">{zh.mcpErrors}</div>
          <ul className="mt-1 list-disc pl-4">
            {status.errors.map((e, i) => (
              <li key={i} className="break-all">
                {e}
              </li>
            ))}
          </ul>
        </AlertBox>
      )}
      {!status && !error && <LoadingState label={zh.mcpLoading} className="py-10" />}
      {status && status.servers.length === 0 && (
        <div className="rounded-2xl border border-dashed border-separator bg-surface px-4 py-10 text-center text-sm text-muted">
          {zh.mcpEmpty}
        </div>
      )}
      {status?.servers.map((server) => {
        const config = server.config;
        const target =
          server.transport === "http"
            ? config?.url
            : [config?.command, ...(config?.args ?? [])].filter(Boolean).join(" ");
        return (
          <Card
            key={server.name}
            data-testid="mcp-server-card"
            data-server={server.name}
            data-state={server.state}
            className="gap-3 p-4"
          >
            <div className="flex flex-wrap items-start gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="mr-1 font-mono text-sm font-semibold text-foreground">{server.name}</span>
                  <Chip color="default" variant="soft" size="sm">
                    {server.transport === "http" ? zh.mcpTransportHttp : zh.mcpTransportStdio}
                  </Chip>
                  <Chip color="default" variant="soft" size="sm">
                    {server.source === "project" ? zh.mcpSourceProject : zh.mcpSourceGlobal}
                  </Chip>
                  <span data-testid="mcp-state">
                    <Chip color={stateColor(server.state)} variant="soft" size="sm">
                      {stateLabel(server.state)}
                    </Chip>
                  </span>
                </div>
                {config?.description && (
                  <div className="mt-1.5 break-words text-sm text-foreground">{config.description}</div>
                )}
                {target && <div className="mt-1 break-all font-mono text-[11px] text-muted">{target}</div>}
                {server.error && (
                  <div data-testid="mcp-server-error" className="mt-1.5 break-words text-xs text-danger">
                    {server.error}
                  </div>
                )}
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="mcp-edit"
                  isDisabled={!config || busy === server.name}
                  onPress={() => openEdit(server)}
                  className="gap-1"
                >
                  <Pencil size={13} />
                  {zh.mcpEdit}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="mcp-reconnect"
                  isDisabled={busy === server.name || !server.enabled}
                  onPress={() => void reconnect(server)}
                  className="gap-1"
                >
                  <RotateCw size={13} />
                  {busy === server.name ? zh.mcpStateConnecting : zh.mcpReconnect}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={server.enabled ? "outline" : "primary"}
                  data-testid="mcp-toggle"
                  isDisabled={busy === server.name}
                  onPress={() => void toggleEnabled(server)}
                >
                  {server.enabled ? zh.mcpDisable : zh.mcpEnable}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="mcp-delete"
                  isDisabled={busy === server.name}
                  onPress={() => setConfirmDelete(confirmDelete === server.name ? null : server.name)}
                  className="gap-1 text-danger"
                >
                  <Trash2 size={13} />
                  {zh.mcpDelete}
                </Button>
              </div>
            </div>

            {confirmDelete === server.name && (
              <div className="flex flex-wrap items-center gap-2 rounded-xl border border-danger/30 bg-danger-soft px-3 py-2 text-sm">
                <span className="text-foreground">
                  确认删除 MCP 服务器 <span className="font-mono font-semibold">{server.name}</span>？将从 mcp.json 中移除该配置并断开连接。
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="danger"
                  data-testid="mcp-delete-confirm"
                  isDisabled={busy === server.name}
                  onPress={() => void deleteServer(server.name)}
                >
                  {busy === server.name ? zh.mcpDeleting : zh.mcpDeleteConfirm}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="mcp-delete-cancel"
                  onPress={() => setConfirmDelete(null)}
                >
                  {zh.mcpFormCancel}
                </Button>
              </div>
            )}

            <div>
              <button
                type="button"
                data-testid="mcp-tools-toggle"
                aria-expanded={Boolean(expandedTools[server.name])}
                onClick={() => setExpandedTools((prev) => ({ ...prev, [server.name]: !prev[server.name] }))}
                className="flex items-center gap-1 text-[11px] font-medium uppercase tracking-wide text-muted hover:text-foreground"
              >
                <ChevronRight
                  size={12}
                  className={`transition-transform ${expandedTools[server.name] ? "rotate-90" : ""}`}
                />
                {zh.mcpTools}
                <span className="normal-case">（{server.tools.length}）</span>
              </button>
              {expandedTools[server.name] &&
                (server.tools.length === 0 ? (
                  <div className="mt-1 text-xs text-muted">{zh.mcpNoTools}</div>
                ) : (
                  <ul className="mt-1.5 flex flex-col gap-1.5">
                    {server.tools.map((tool) => (
                      <li
                        key={tool.name}
                        data-testid="mcp-tool"
                        className="rounded-xl border border-separator bg-surface-secondary px-3 py-2"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="break-all font-mono text-xs text-foreground">{tool.name}</span>
                          <Chip color={permissionColor(tool.permission)} variant="soft" size="sm">
                            {permissionLabel(tool.permission)}
                          </Chip>
                        </div>
                        {tool.description && (
                          <div className="mt-0.5 break-words text-xs text-muted">{tool.description}</div>
                        )}
                      </li>
                    ))}
                  </ul>
                ))}
            </div>
          </Card>
        );
      })}
        </>
      )}
    </SettingsLayout>
  );
}

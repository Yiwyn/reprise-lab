import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  DiscoveredModel,
  ModelCatalog,
  ModelDetail,
  ModelInput,
  ModelProbeResult,
  ModelProviderInfo,
  ModelProviderInput,
  ModelUpdateInput,
} from "@reprise-lab/protocol";
import { api } from "../api";
import { SettingsLayout } from "../components/SettingsLayout";
import { SettingsCard } from "../components/SettingsUi";
import { zh } from "../i18n/zh";

const inputClass =
  "w-full rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2.5 py-1.5 text-sm text-[var(--text)] outline-none focus:border-[var(--accent)] disabled:opacity-60";

const PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const KNOWN_APIS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
  "azure-openai-responses",
  "openai-codex-responses",
  "google-vertex",
  "bedrock-converse-stream",
  "mistral-conversations",
];

interface ModelFormState {
  mode: "create" | "edit";
  provider: string;
  newProvider: boolean;
  id: string;
  name: string;
  api: string;
  baseUrl: string;
  reasoning: boolean;
  imageInput: boolean;
  contextWindow: string;
  maxTokens: string;
  costInput: string;
  costOutput: string;
  costCacheRead: string;
  costCacheWrite: string;
  headersText: string;
  providerName: string;
  providerBaseUrl: string;
  providerApi: string;
  providerApiKey: string;
  builtinOnly: boolean;
}

interface ProviderFormState {
  mode: "create" | "edit";
  id: string;
  builtin: boolean;
  name: string;
  baseUrl: string;
  api: string;
  apiKey: string;
  clearApiKey: boolean;
  headersText: string;
  apiKeySet: boolean;
  apiKeyLabel: string;
}

function parseHeaders(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const idx = line.indexOf(":");
    if (idx <= 0) throw new Error(zh.modelsHeadersInvalid);
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (!key) throw new Error(zh.modelsHeadersInvalid);
    out[key] = value;
  }
  return out;
}

function formatHeaders(headers: Record<string, string>): string {
  return Object.entries(headers)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n");
}

function parsePositiveInt(value: string): number {
  const n = Number(value.trim());
  if (!Number.isInteger(n) || n <= 0) throw new Error(zh.modelsNumberInvalid);
  return n;
}

function parseCost(value: string): number {
  const n = value.trim() === "" ? 0 : Number(value.trim());
  if (!Number.isFinite(n) || n < 0) throw new Error(zh.modelsNumberInvalid);
  return n;
}

function apiKeySummary(p: ModelProviderInfo): string {
  if (!p.apiKeySet) return zh.modelsProviderKeyNone;
  if (p.apiKeySource === "literal") return zh.modelsProviderKeyLiteral;
  const label = p.apiKeySource === "env" ? zh.modelsProviderKeyEnv : zh.modelsProviderKeyCommand;
  return `${label}：${p.apiKeyRef ?? ""}`;
}

function authLabel(p: ModelProviderInfo): string {
  const base = p.authConfigured ? zh.modelsProviderAuthOk : zh.modelsProviderAuthMissing;
  return p.authSource ? `${base}（${p.authSource}）` : base;
}

function contextSourceLabel(source: "provider" | "catalog" | "default"): string {
  if (source === "provider") return zh.modelsContextSourceProvider;
  if (source === "catalog") return zh.modelsContextSourceCatalog;
  return zh.modelsContextSourceDefault;
}

function formatContextHint(contextWindow: number | string, maxTokens: number | string, source: "provider" | "catalog" | "default"): string {
  return `${zh.modelsContextShort} ${contextWindow} · ${zh.modelsMaxTokensShort} ${maxTokens} · ${zh.modelsDefaultFromCatalog}：${contextSourceLabel(source)}`;
}

interface ProbeUiState {
  target: string;
  kind: "test" | "models";
  loading: boolean;
  result?: ModelProbeResult;
  error?: string;
}

interface FormDiscoveredState {
  provider: string;
  loading: boolean;
  result?: ModelProbeResult;
  error?: string;
}

function badgeClass(tone: "ok" | "warn" | "muted" | "accent"): string {
  if (tone === "ok") return "rounded-md bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] text-[var(--accent)]";
  if (tone === "warn") return "rounded-md bg-[var(--danger-soft)] px-1.5 py-0.5 text-[10px] text-[var(--danger)]";
  if (tone === "accent") return "rounded-md bg-[var(--accent)] px-1.5 py-0.5 text-[10px] text-white";
  return "rounded-md bg-[var(--panel-2)] px-1.5 py-0.5 text-[10px] text-[var(--muted)]";
}

function DiscoveredModelsPanel({
  providerId,
  loading,
  error,
  result,
  onAdd,
  onClose,
}: {
  providerId: string;
  loading?: boolean;
  error?: string;
  result?: ModelProbeResult;
  onAdd: (model: DiscoveredModel) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const models = (result?.models ?? []).filter((m) => {
    const query = q.trim().toLowerCase();
    if (!query) return true;
    return `${m.id} ${m.name ?? ""}`.toLowerCase().includes(query);
  });
  return (
    <SettingsCard
      testId="discovered-models-panel"
      title={`${zh.modelsDiscoveredTitle} · ${providerId}`}
      hint={result ? `${result.message} · ${zh.modelsProbeLatency} ${result.latencyMs} ms` : zh.modelsProviderProbeHint}
    >
      <div className="flex flex-col gap-2 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <input
            data-testid="discovered-models-search"
            className="w-56 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-1 text-xs outline-none focus:border-[var(--accent)]"
            placeholder={zh.modelsDiscoveredSearchPlaceholder}
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <span className="text-xs text-[var(--muted)]">{models.length}</span>
          <span className="flex-1" />
          <button type="button" data-testid="discovered-models-close" onClick={onClose} className="rounded-lg border border-[var(--border)] px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--panel-2)]">
            {zh.modelsDiscoveredClose}
          </button>
        </div>
        {loading ? (
          <div className="py-3 text-xs text-[var(--muted)]">{zh.modelsProbeFetching}</div>
        ) : error ? (
          <div data-testid="discovered-models-error" className="rounded-lg border border-[var(--danger)] bg-[var(--danger-soft)] px-2.5 py-1.5 text-xs text-[var(--danger)]">
            {zh.modelsProbeFailed}：{error}
          </div>
        ) : result && !result.ok ? (
          <div data-testid="discovered-models-error" className="rounded-lg border border-[var(--danger)] bg-[var(--danger-soft)] px-2.5 py-1.5 text-xs text-[var(--danger)]">
            {zh.modelsProbeFailed}：{result.message}
          </div>
        ) : result && result.models.length === 0 ? (
          <div className="py-3 text-xs text-[var(--muted)]">{zh.modelsDiscoveredEmpty}</div>
        ) : (
          <div className="scrollbar-thin max-h-80 divide-y divide-[var(--border)] overflow-y-auto rounded-xl border border-[var(--border)]">
            {models.map((m) => (
              <div key={m.id} data-testid="discovered-model-row" data-model-id={m.id} className="flex flex-wrap items-center gap-2 px-2.5 py-2 text-xs">
                <div className="min-w-0">
                  <div className="truncate font-mono text-[var(--text)]">{m.id}</div>
                  {m.name && m.name !== m.id && <div className="truncate text-[11px] text-[var(--muted)]">{m.name}</div>}
                </div>
                <span className="rounded-md bg-[var(--panel-2)] px-1.5 py-0.5 text-[10px] text-[var(--muted)]">
                  {zh.modelsContextShort} {m.contextWindow}
                </span>
                <span className="rounded-md bg-[var(--panel-2)] px-1.5 py-0.5 text-[10px] text-[var(--muted)]">
                  {zh.modelsMaxTokensShort} {m.maxTokens}
                </span>
                <span
                  className={`rounded-md px-1.5 py-0.5 text-[10px] ${
                    m.contextSource === "provider"
                      ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                      : "bg-[var(--panel-2)] text-[var(--muted)]"
                  }`}
                  title={contextSourceLabel(m.contextSource)}
                >
                  {contextSourceLabel(m.contextSource)}
                </span>
                <span className="flex-1" />
                <button
                  type="button"
                  data-testid="discovered-model-add"
                  onClick={() => onAdd(m)}
                  className="rounded-lg bg-[var(--accent)] px-2 py-1 text-[11px] font-medium text-white"
                >
                  {zh.modelsDiscoveredAdd}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </SettingsCard>
  );
}

export function ModelsPage({ onToggleSidebar }: { onToggleSidebar: () => void }) {
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState("");
  const [providerFilter, setProviderFilter] = useState("");
  const [modelForm, setModelForm] = useState<ModelFormState | null>(null);
  const [providerForm, setProviderForm] = useState<ProviderFormState | null>(null);
  const [probeState, setProbeState] = useState<ProbeUiState | null>(null);
  const [providerFormProbe, setProviderFormProbe] = useState<{ loading: boolean; result?: ModelProbeResult; error?: string } | null>(null);
  const [formDiscovered, setFormDiscovered] = useState<FormDiscoveredState | null>(null);
  const [contextSource, setContextSource] = useState<string | null>(null);
  const [autoFillLoading, setAutoFillLoading] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await api.getModelCatalog();
      setCatalog(data);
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

  const providers = catalog?.providers ?? [];
  const models = catalog?.models ?? [];

  const filteredModels = useMemo(() => {
    const q = search.trim().toLowerCase();
    return models.filter((m) => {
      if (providerFilter && m.provider !== providerFilter) return false;
      if (!q) return true;
      return `${m.ref} ${m.name} ${m.baseUrl} ${m.api}`.toLowerCase().includes(q);
    });
  }, [models, providerFilter, search]);

  const activeProviders = useMemo(
    () => providers.filter((p) => p.configured || p.modelCount > 0 || p.authConfigured),
    [providers],
  );
  const otherProviders = useMemo(
    () => providers.filter((p) => !p.configured && p.modelCount === 0 && !p.authConfigured),
    [providers],
  );
  const builtinProviderIds = useMemo(() => new Set(providers.filter((p) => p.builtin).map((p) => p.id)), [providers]);
  const providerFormEffectiveBuiltin =
    providerForm !== null &&
    (providerForm.mode === "edit" ? providerForm.builtin : builtinProviderIds.has(providerForm.id.trim()));

  const updateModelForm = (patch: Partial<ModelFormState>) =>
    setModelForm((prev) => (prev ? { ...prev, ...patch } : prev));
  const updateProviderForm = (patch: Partial<ProviderFormState>) =>
    setProviderForm((prev) => (prev ? { ...prev, ...patch } : prev));

  const startCreateModel = () => {
    setProviderForm(null);
    setError(null);
    setContextSource(null);
    setFormDiscovered(null);
    const preferred = providerFilter || activeProviders[0]?.id || providers[0]?.id || "";
    setModelForm({
      mode: "create",
      provider: preferred,
      newProvider: preferred === "",
      id: "",
      name: "",
      api: "",
      baseUrl: "",
      reasoning: false,
      imageInput: false,
      contextWindow: "128000",
      maxTokens: "16384",
      costInput: "0",
      costOutput: "0",
      costCacheRead: "0",
      costCacheWrite: "0",
      headersText: "",
      providerName: "",
      providerBaseUrl: "",
      providerApi: "openai-completions",
      providerApiKey: "",
      builtinOnly: false,
    });
  };

  const startEditModel = (m: ModelDetail) => {
    setProviderForm(null);
    setError(null);
    setContextSource(null);
    setFormDiscovered(null);
    setModelForm({
      mode: "edit",
      provider: m.provider,
      newProvider: false,
      id: m.id,
      name: m.name,
      api: m.api,
      baseUrl: m.baseUrl,
      reasoning: m.reasoning,
      imageInput: m.input.includes("image"),
      contextWindow: String(m.contextWindow),
      maxTokens: String(m.maxTokens),
      costInput: String(m.cost.input),
      costOutput: String(m.cost.output),
      costCacheRead: String(m.cost.cacheRead),
      costCacheWrite: String(m.cost.cacheWrite),
      headersText: formatHeaders(m.headers),
      providerName: "",
      providerBaseUrl: "",
      providerApi: "",
      providerApiKey: "",
      builtinOnly: m.builtin && !m.configured,
    });
  };

  const saveModel = async () => {
    if (!modelForm || busy) return;
    setBusy(true);
    setError(null);
    try {
      const provider = modelForm.provider.trim();
      const id = modelForm.id.trim();
      if (!provider) throw new Error(zh.modelsProviderRequired);
      if (!id) throw new Error(zh.modelsIdRequired);
      const contextWindow = parsePositiveInt(modelForm.contextWindow);
      const maxTokens = parsePositiveInt(modelForm.maxTokens);
      const cost = {
        input: parseCost(modelForm.costInput),
        output: parseCost(modelForm.costOutput),
        cacheRead: parseCost(modelForm.costCacheRead),
        cacheWrite: parseCost(modelForm.costCacheWrite),
      };
      const headers = parseHeaders(modelForm.headersText);
      const inputList: ("text" | "image")[] = modelForm.imageInput ? ["text", "image"] : ["text"];
      if (modelForm.mode === "create") {
        if (modelForm.newProvider) {
          if (!PROVIDER_ID_PATTERN.test(provider)) throw new Error(zh.modelsProviderIdInvalid);
        }
        const providerConfig: ModelProviderInput = {};
        if (modelForm.providerName.trim()) providerConfig.name = modelForm.providerName.trim();
        if (modelForm.providerBaseUrl.trim()) providerConfig.baseUrl = modelForm.providerBaseUrl.trim();
        if (modelForm.providerApi.trim()) providerConfig.api = modelForm.providerApi.trim();
        if (modelForm.providerApiKey.trim()) providerConfig.apiKey = modelForm.providerApiKey.trim();
        if (modelForm.newProvider && (!providerConfig.baseUrl || !providerConfig.api)) {
          throw new Error(zh.modelsProviderEndpointRequired);
        }
        const input: ModelInput = {
          provider,
          id,
          ...(modelForm.name.trim() ? { name: modelForm.name.trim() } : {}),
          ...(modelForm.api.trim() ? { api: modelForm.api.trim() } : {}),
          ...(modelForm.baseUrl.trim() ? { baseUrl: modelForm.baseUrl.trim() } : {}),
          reasoning: modelForm.reasoning,
          input: inputList,
          contextWindow,
          maxTokens,
          cost,
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
          ...(modelForm.newProvider ? { providerConfig } : {}),
        };
        await api.createModel(input);
      } else {
        const input: ModelUpdateInput = {
          name: modelForm.name.trim() ? modelForm.name.trim() : null,
          api: modelForm.api.trim() ? modelForm.api.trim() : null,
          baseUrl: modelForm.baseUrl.trim() ? modelForm.baseUrl.trim() : null,
          reasoning: modelForm.reasoning,
          input: inputList,
          contextWindow,
          maxTokens,
          cost,
          headers: Object.keys(headers).length > 0 ? headers : null,
        };
        await api.updateModel(modelForm.provider, modelForm.id, input);
      }
      setModelForm(null);
      setContextSource(null);
      setFormDiscovered(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const runProviderProbe = async (providerId: string, kind: "test" | "models") => {
    const target = `provider:${providerId}`;
    setProbeState({ target, kind, loading: true });
    try {
      const result = await api.probeModels({ provider: providerId });
      setProbeState({ target, kind, loading: false, result });
    } catch (err) {
      setProbeState({ target, kind, loading: false, error: err instanceof Error ? err.message : String(err) });
    }
  };

  const openModelFormWithDiscovered = (providerId: string, model: DiscoveredModel) => {
    setProviderForm(null);
    setError(null);
    setFormDiscovered(null);
    setModelForm({
      mode: "create",
      provider: providerId,
      newProvider: false,
      id: model.id,
      name: model.name ?? "",
      api: "",
      baseUrl: "",
      reasoning: model.reasoning ?? false,
      imageInput: model.input?.includes("image") ?? false,
      contextWindow: String(model.contextWindow),
      maxTokens: String(model.maxTokens),
      costInput: String(model.cost?.input ?? 0),
      costOutput: String(model.cost?.output ?? 0),
      costCacheRead: String(model.cost?.cacheRead ?? 0),
      costCacheWrite: String(model.cost?.cacheWrite ?? 0),
      headersText: "",
      providerName: "",
      providerBaseUrl: "",
      providerApi: "",
      providerApiKey: "",
      builtinOnly: false,
    });
    setContextSource(formatContextHint(model.contextWindow, model.maxTokens, model.contextSource));
  };

  const fetchModelsForForm = async () => {
    if (!modelForm || modelForm.mode !== "create" || modelForm.newProvider) return;
    const providerId = modelForm.provider.trim();
    if (!providerId) return;
    setFormDiscovered({ provider: providerId, loading: true });
    try {
      const result = await api.probeModels({ provider: providerId });
      setFormDiscovered({ provider: providerId, loading: false, result });
    } catch (err) {
      setFormDiscovered({ provider: providerId, loading: false, error: err instanceof Error ? err.message : String(err) });
    }
  };

  const pickDiscoveredForForm = (id: string) => {
    if (!modelForm || !formDiscovered?.result) return;
    const model = formDiscovered.result.models.find((m) => m.id === id);
    if (!model) return;
    updateModelForm({
      id: model.id,
      name: model.name ?? "",
      contextWindow: String(model.contextWindow),
      maxTokens: String(model.maxTokens),
      reasoning: model.reasoning ?? modelForm.reasoning,
      imageInput: model.input ? model.input.includes("image") : modelForm.imageInput,
      costInput: String(model.cost?.input ?? modelForm.costInput),
      costOutput: String(model.cost?.output ?? modelForm.costOutput),
      costCacheRead: String(model.cost?.cacheRead ?? modelForm.costCacheRead),
      costCacheWrite: String(model.cost?.cacheWrite ?? modelForm.costCacheWrite),
    });
    setContextSource(formatContextHint(model.contextWindow, model.maxTokens, model.contextSource));
  };

  const autoFillContext = async () => {
    if (!modelForm || autoFillLoading) return;
    const provider = modelForm.provider.trim();
    const id = modelForm.id.trim();
    if (!provider) {
      setError(zh.modelsProviderRequired);
      return;
    }
    if (!id) {
      setError(zh.modelsIdRequired);
      return;
    }
    const fromProbe = (list: DiscoveredModel[] | undefined) => list?.find((m) => m.id === id);
    const discovered =
      fromProbe(formDiscovered?.result?.models) ?? fromProbe(probeState?.result?.models);
    if (discovered) {
      updateModelForm({
        ...(modelForm.name.trim() ? {} : { name: discovered.name ?? "" }),
        contextWindow: String(discovered.contextWindow),
        maxTokens: String(discovered.maxTokens),
        reasoning: discovered.reasoning ?? modelForm.reasoning,
        imageInput: discovered.input ? discovered.input.includes("image") : modelForm.imageInput,
        ...(discovered.cost
          ? {
              costInput: String(discovered.cost.input),
              costOutput: String(discovered.cost.output),
              costCacheRead: String(discovered.cost.cacheRead),
              costCacheWrite: String(discovered.cost.cacheWrite),
            }
          : {}),
      });
      setContextSource(formatContextHint(discovered.contextWindow, discovered.maxTokens, discovered.contextSource));
      return;
    }
    setAutoFillLoading(true);
    setError(null);
    try {
      const defaults = await api.getModelDefaults({ provider, id });
      updateModelForm({
        ...(modelForm.name.trim() ? {} : { name: defaults.name ?? "" }),
        contextWindow: String(defaults.contextWindow),
        maxTokens: String(defaults.maxTokens),
        ...(defaults.reasoning !== undefined ? { reasoning: defaults.reasoning } : {}),
        ...(defaults.input ? { imageInput: defaults.input.includes("image") } : {}),
        ...(defaults.cost
          ? {
              costInput: String(defaults.cost.input),
              costOutput: String(defaults.cost.output),
              costCacheRead: String(defaults.cost.cacheRead),
              costCacheWrite: String(defaults.cost.cacheWrite),
            }
          : {}),
      });
      setContextSource(formatContextHint(defaults.contextWindow, defaults.maxTokens, defaults.source));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAutoFillLoading(false);
    }
  };

  const probeProviderForm = async () => {
    if (!providerForm || busy) return;
    let headers: Record<string, string> | undefined;
    try {
      const parsed = parseHeaders(providerForm.headersText);
      if (Object.keys(parsed).length > 0) headers = parsed;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    setProviderFormProbe({ loading: true });
    try {
      const id = providerForm.id.trim();
      const result = await api.probeModels({
        ...(PROVIDER_ID_PATTERN.test(id) ? { provider: id } : {}),
        ...(providerForm.baseUrl.trim() ? { baseUrl: providerForm.baseUrl.trim() } : {}),
        ...(providerForm.api.trim() ? { api: providerForm.api.trim() } : {}),
        ...(!providerForm.clearApiKey && providerForm.apiKey.trim() ? { apiKey: providerForm.apiKey.trim() } : {}),
        ...(headers ? { headers } : {}),
      });
      setProviderFormProbe({ loading: false, result });
    } catch (err) {
      setProviderFormProbe({ loading: false, error: err instanceof Error ? err.message : String(err) });
    }
  };

  const removeModel = async (m: ModelDetail) => {
    if (busy) return;
    if (!window.confirm(`${zh.modelsDeleteConfirm}\n${m.ref}`)) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteModel(m.provider, m.id);
      if (modelForm?.mode === "edit" && modelForm.provider === m.provider && modelForm.id === m.id) setModelForm(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const setDefault = async (m: ModelDetail) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const cfg = await api.updateSettings({ defaultModel: m.ref });
      setCatalog((prev) => (prev ? { ...prev, defaultModel: cfg.defaultModel } : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const startCreateProvider = () => {
    setModelForm(null);
    setError(null);
    setProviderFormProbe(null);
    setProviderForm({
      mode: "create",
      id: "",
      builtin: false,
      name: "",
      baseUrl: "",
      api: "openai-completions",
      apiKey: "",
      clearApiKey: false,
      headersText: "",
      apiKeySet: false,
      apiKeyLabel: zh.modelsProviderKeyNone,
    });
  };

  const startEditProvider = (p: ModelProviderInfo) => {
    setModelForm(null);
    setError(null);
    setProviderFormProbe(null);
    setProviderForm({
      mode: "edit",
      id: p.id,
      builtin: p.builtin,
      name: p.name ?? "",
      baseUrl: p.baseUrl ?? "",
      api: p.api ?? "",
      apiKey: "",
      clearApiKey: false,
      headersText: formatHeaders(p.headers),
      apiKeySet: p.apiKeySet,
      apiKeyLabel: apiKeySummary(p),
    });
  };

  const saveProvider = async () => {
    if (!providerForm || busy) return;
    setBusy(true);
    setError(null);
    try {
      const id = providerForm.id.trim();
      if (!PROVIDER_ID_PATTERN.test(id)) throw new Error(zh.modelsProviderIdInvalid);
      const headers = parseHeaders(providerForm.headersText);
      const input: ModelProviderInput = {
        name: providerForm.name.trim() ? providerForm.name.trim() : null,
        baseUrl: providerForm.baseUrl.trim() ? providerForm.baseUrl.trim() : null,
        api: providerForm.api.trim() ? providerForm.api.trim() : null,
        headers,
        ...(providerForm.clearApiKey
          ? { apiKey: null }
          : providerForm.apiKey.trim()
            ? { apiKey: providerForm.apiKey.trim() }
            : {}),
      };
      if (providerForm.mode === "create" && !builtinProviderIds.has(id) && (!input.baseUrl || !input.api)) {
        throw new Error(zh.modelsProviderEndpointRequired);
      }
      await api.updateModelProvider(id, input);
      setProviderForm(null);
      setProviderFormProbe(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const removeProvider = async (p: ModelProviderInfo) => {
    if (busy) return;
    if (!window.confirm(`${zh.modelsProviderDeleteConfirm}\n${p.id}`)) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteModelProvider(p.id);
      if (providerForm?.mode === "edit" && providerForm.id === p.id) setProviderForm(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const shareClass =
    "rounded-lg border border-[var(--border)] px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--panel-2)] disabled:opacity-50";
  const primaryClass = "rounded-lg bg-[var(--accent)] px-2.5 py-1 text-xs font-medium text-white disabled:opacity-50";

  const renderProviderCard = (p: ModelProviderInfo) => (
    <div
      key={p.id}
      data-testid="provider-card"
      data-provider={p.id}
      className="flex flex-col gap-1.5 rounded-xl border border-[var(--border)] bg-[var(--panel)] p-3"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-sm font-medium">{p.id}</span>
        {p.name && <span className="text-xs text-[var(--muted)]">{p.name}</span>}
        <span className={badgeClass(p.builtin ? "muted" : "ok")}>{p.builtin ? zh.modelsProviderBuiltin : zh.modelsProviderCustom}</span>
        {p.configured && <span className={badgeClass("accent")}>{zh.modelsProviderConfigured}</span>}
        <span className={badgeClass(p.authConfigured ? "ok" : "warn")} data-testid="provider-auth">
          {authLabel(p)}
        </span>
        <span className="text-[11px] text-[var(--muted)]">
          {zh.modelsProviderModels}: {p.modelCount}
        </span>
        <span className="flex-1" />
        <button
          type="button"
          data-testid="provider-test"
          disabled={busy || (probeState?.target === `provider:${p.id}` && probeState.loading)}
          onClick={() => void runProviderProbe(p.id, "test")}
          className={shareClass}
        >
          {probeState?.target === `provider:${p.id}` && probeState.loading && probeState.kind === "test"
            ? zh.modelsProbeTesting
            : zh.modelsProbeTest}
        </button>
        <button
          type="button"
          data-testid="provider-fetch-models"
          disabled={busy || (probeState?.target === `provider:${p.id}` && probeState.loading)}
          onClick={() => void runProviderProbe(p.id, "models")}
          className={shareClass}
        >
          {probeState?.target === `provider:${p.id}` && probeState.loading && probeState.kind === "models"
            ? zh.modelsProbeFetching
            : zh.modelsProbeFetch}
        </button>
        <button type="button" data-testid="provider-edit" disabled={busy} onClick={() => startEditProvider(p)} className={shareClass}>
          {zh.modelsProviderEdit}
        </button>
        {p.configured && (
          <button
            type="button"
            data-testid="provider-delete"
            disabled={busy}
            onClick={() => void removeProvider(p)}
            className={shareClass}
          >
            {zh.modelsProviderDelete}
          </button>
        )}
      </div>
      {probeState?.target === `provider:${p.id}` && (
        <div
          data-testid="provider-probe-result"
          className={`rounded-lg border px-2.5 py-1.5 text-xs ${
            probeState.error || (probeState.result && !probeState.result.ok)
              ? "border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--danger)]"
              : probeState.result?.ok
                ? "border-[var(--border)] bg-[var(--panel-2)] text-[var(--text)]"
                : "border-[var(--border)] bg-[var(--panel-2)] text-[var(--muted)]"
          }`}
        >
          {probeState.loading ? (
            probeState.kind === "test" ? zh.modelsProbeTesting : zh.modelsProbeFetching
          ) : probeState.error ? (
            `${zh.modelsProbeFailed}：${probeState.error}`
          ) : probeState.result ? (
            <>
              <span className="font-medium">{probeState.result.ok ? zh.modelsProbeTest : zh.modelsProbeFailed}：{probeState.result.message}</span>
              <span className="ml-2 text-[var(--muted)]">
                {zh.modelsProbeLatency} {probeState.result.latencyMs} ms
                {probeState.result.status !== null ? ` · ${zh.modelsProbeStatus} ${probeState.result.status}` : ""}
                {probeState.result.ok ? ` · ${zh.modelsProbeModelsFound} ${probeState.result.models.length}` : ""}
              </span>
              {probeState.result.endpoint && (
                <span className="ml-2 break-all font-mono text-[10px] text-[var(--muted)]">
                  {probeState.result.endpoint}
                </span>
              )}
            </>
          ) : null}
        </div>
      )}
      <div className="grid gap-x-4 gap-y-0.5 text-xs text-[var(--muted)] sm:grid-cols-2">
        <div className="truncate">
          baseUrl: {p.baseUrl ?? (p.builtin ? zh.modelsProviderInherit : zh.modelsProviderNoBaseUrl)}
        </div>
        <div className="truncate">api: {p.api ?? (p.builtin ? zh.modelsProviderInherit : zh.modelsProviderNoBaseUrl)}</div>
        <div className="truncate" data-testid="provider-api-key-state">
          apiKey: {apiKeySummary(p)}
        </div>
        {Object.keys(p.headers).length > 0 && (
          <div className="truncate" title={Object.entries(p.headers).map(([k, v]) => `${k}: ${v}`).join("\n")}>
            {zh.modelsProviderHeaders}: {Object.keys(p.headers).join(", ")}
          </div>
        )}
      </div>
    </div>
  );

  const probeProviderId = probeState?.target.startsWith("provider:") ? probeState.target.slice("provider:".length) : null;

  return (
    <SettingsLayout
      testId="models-page"
      title={zh.modelsTitle}
      onToggleSidebar={onToggleSidebar}
      maxWidth="max-w-5xl"
      actions={
        <>
          <button type="button" data-testid="models-refresh" disabled={busy} onClick={() => void load()} className={shareClass}>
            {zh.modelsRefresh}
          </button>
          <button type="button" data-testid="model-add" disabled={busy} onClick={startCreateModel} className={primaryClass}>
            ＋ {zh.modelsNew}
          </button>
        </>
      }
    >
          <p className="text-xs leading-relaxed text-[var(--muted)]">{zh.modelsHint}</p>

          {error && (
            <div
              data-testid="models-error"
              className="rounded-lg border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-sm text-[var(--danger)]"
            >
              {error}
            </div>
          )}

          {catalog?.error && (
            <div
              data-testid="models-config-error"
              className="whitespace-pre-wrap rounded-lg border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 font-mono text-xs text-[var(--danger)]"
            >
              {catalog.error}
            </div>
          )}

          <datalist id="model-api-options">
            {KNOWN_APIS.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>

          {loading && !catalog ? (
            <div className="text-sm text-[var(--muted)]">{zh.modelsLoading}</div>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-[var(--border)] bg-[var(--panel)] px-4 py-3 text-xs">
                <span className="text-[var(--muted)]">{zh.modelsDefaultModel}:</span>
                <span data-testid="models-default-model" className="font-mono text-[var(--text)]">
                  {catalog?.defaultModel ?? zh.modelsDefaultNone}
                </span>
              </div>

              {probeState && probeState.kind === "models" && probeProviderId && (
                <DiscoveredModelsPanel
                  providerId={probeProviderId}
                  loading={probeState.loading}
                  error={probeState.error}
                  result={probeState.result}
                  onAdd={(model) => openModelFormWithDiscovered(probeProviderId, model)}
                  onClose={() => setProbeState(null)}
                />
              )}

              {/* ---------------- Model form ---------------- */}
              {modelForm && (
                <div
                  data-testid="model-form"
                  className="flex flex-col gap-3 rounded-2xl border border-[var(--border)] bg-[var(--panel)] p-4 shadow-[0_1px_2px_rgba(0,0,0,0.03)]"
                >
                  <div className="text-sm font-medium">{modelForm.mode === "edit" ? zh.modelsEditTitle : zh.modelsCreateTitle}</div>
                  {modelForm.builtinOnly && (
                    <div data-testid="model-override-hint" className="text-xs text-[var(--muted)]">
                      {zh.modelsOverrideHint}
                    </div>
                  )}
                  {modelForm.mode === "create" &&
                    !modelForm.newProvider &&
                    (() => {
                      const selected = providers.find((p) => p.id === modelForm.provider);
                      return selected && selected.builtin && !selected.configured ? (
                        <div data-testid="model-provider-hint" className="text-[11px] text-[var(--muted)]">
                          {zh.modelsProviderBuiltinHint}
                        </div>
                      ) : null;
                    })()}
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                      {zh.modelsProviderLabel}
                      <select
                        data-testid="model-form-provider"
                        className={inputClass}
                        disabled={modelForm.mode === "edit"}
                        value={modelForm.mode === "edit" ? modelForm.provider : modelForm.newProvider ? "__new__" : modelForm.provider}
                        onChange={(e) => {
                          const value = e.target.value;
                          if (value === "__new__") updateModelForm({ newProvider: true, provider: "" });
                          else updateModelForm({ newProvider: false, provider: value });
                        }}
                      >
                        {modelForm.mode === "edit" && !providers.some((p) => p.id === modelForm.provider) && (
                          <option value={modelForm.provider}>{modelForm.provider}</option>
                        )}
                        {providers.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.id}
                            {p.builtin && !p.configured ? `（${zh.modelsProviderBuiltin}）` : ""}
                          </option>
                        ))}
                        {modelForm.mode === "create" && <option value="__new__">{zh.modelsProviderNew}</option>}
                      </select>
                    </label>
                    {modelForm.mode === "create" && modelForm.newProvider ? (
                      <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                        Provider ID
                        <input
                          data-testid="model-form-new-provider"
                          className={inputClass}
                          value={modelForm.provider}
                          placeholder="my-gateway"
                          onChange={(e) => updateModelForm({ provider: e.target.value })}
                        />
                      </label>
                    ) : (
                      <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                        {zh.modelsModelIdLabel}
                        <input
                          data-testid="model-form-id"
                          className={inputClass}
                          value={modelForm.id}
                          disabled={modelForm.mode === "edit"}
                          placeholder="gpt-4o-mini"
                          onChange={(e) => updateModelForm({ id: e.target.value })}
                        />
                      </label>
                    )}
                  </div>
                  {modelForm.mode === "create" && !modelForm.newProvider && (
                    <div
                      data-testid="model-form-discover"
                      className="flex flex-col gap-2 rounded-xl border border-[var(--border)] bg-[var(--panel-2)] p-3"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          data-testid="model-form-fetch-models"
                          disabled={formDiscovered?.loading || !modelForm.provider}
                          onClick={() => void fetchModelsForForm()}
                          className={shareClass}
                        >
                          {formDiscovered?.loading ? zh.modelsFetchModelsLoading : zh.modelsFetchModelsButton}
                        </button>
                        <span className="text-[11px] text-[var(--muted)]">{zh.modelsFetchModelsHint}</span>
                      </div>
                      {formDiscovered?.error && (
                        <div data-testid="model-form-discover-error" className="text-xs text-[var(--danger)]">
                          {zh.modelsFetchModelsFailed}：{formDiscovered.error}
                        </div>
                      )}
                      {formDiscovered?.result && !formDiscovered.result.ok && (
                        <div data-testid="model-form-discover-error" className="text-xs text-[var(--danger)]">
                          {zh.modelsFetchModelsFailed}：{formDiscovered.result.message}
                        </div>
                      )}
                      {formDiscovered?.result?.ok && (
                        <select
                          data-testid="model-form-discovered-select"
                          className={inputClass}
                          value=""
                          onChange={(e) => {
                            if (e.target.value) pickDiscoveredForForm(e.target.value);
                          }}
                        >
                          <option value="">
                            {formDiscovered.result.models.length === 0
                              ? zh.modelsDiscoveredEmpty
                              : `${zh.modelsFetchModelsPlaceholder}（${formDiscovered.result.models.length}）`}
                          </option>
                          {formDiscovered.result.models.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.id} · {zh.modelsContextShort} {m.contextWindow} · {zh.modelsMaxTokensShort} {m.maxTokens}
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                  )}
                  {modelForm.mode === "create" && modelForm.newProvider && (
                    <div className="flex flex-col gap-3">
                      <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                        {zh.modelsModelIdLabel}
                        <input
                          data-testid="model-form-id"
                          className={inputClass}
                          value={modelForm.id}
                          placeholder="gpt-4o-mini"
                          onChange={(e) => updateModelForm({ id: e.target.value })}
                        />
                      </label>
                      <div className="grid gap-3 sm:grid-cols-2">
                        <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                          {zh.modelsProviderNameLabel}
                          <input
                            data-testid="model-form-provider-name"
                            className={inputClass}
                            value={modelForm.providerName}
                            onChange={(e) => updateModelForm({ providerName: e.target.value })}
                          />
                        </label>
                        <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                          {zh.modelsProviderBaseUrlLabel}
                          <input
                            data-testid="model-form-provider-base-url"
                            className={inputClass}
                            value={modelForm.providerBaseUrl}
                            placeholder="https://api.example.com/v1"
                            onChange={(e) => updateModelForm({ providerBaseUrl: e.target.value })}
                          />
                        </label>
                        <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                          {zh.modelsProviderApiLabel}
                          <input
                            data-testid="model-form-provider-api"
                            className={inputClass}
                            list="model-api-options"
                            value={modelForm.providerApi}
                            onChange={(e) => updateModelForm({ providerApi: e.target.value })}
                          />
                        </label>
                        <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                          {zh.modelsProviderApiKeyLabel}
                          <input
                            data-testid="model-form-provider-api-key"
                            type="password"
                            className={inputClass}
                            value={modelForm.providerApiKey}
                            placeholder={zh.modelsProviderApiKeyPlaceholder}
                            onChange={(e) => updateModelForm({ providerApiKey: e.target.value })}
                          />
                        </label>
                      </div>
                    </div>
                  )}
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                      {zh.modelsModelNameLabel}
                      <input
                        data-testid="model-form-name"
                        className={inputClass}
                        value={modelForm.name}
                        onChange={(e) => updateModelForm({ name: e.target.value })}
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                      {zh.modelsApiLabel}
                      <input
                        data-testid="model-form-api"
                        className={inputClass}
                        list="model-api-options"
                        value={modelForm.api}
                        placeholder={zh.modelsProviderInherit}
                        onChange={(e) => updateModelForm({ api: e.target.value })}
                      />
                    </label>
                  </div>
                  <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                    {zh.modelsBaseUrlLabel}
                    <input
                      data-testid="model-form-base-url"
                      className={inputClass}
                      value={modelForm.baseUrl}
                      placeholder={zh.modelsProviderInherit}
                      onChange={(e) => updateModelForm({ baseUrl: e.target.value })}
                    />
                  </label>
                  <div className="flex flex-col gap-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs text-[var(--muted)]">
                        {zh.modelsContextWindowLabel} / {zh.modelsMaxTokensLabel}
                      </span>
                      <button
                        type="button"
                        data-testid="model-form-autofill-context"
                        disabled={autoFillLoading}
                        onClick={() => void autoFillContext()}
                        className={shareClass}
                      >
                        {autoFillLoading ? zh.modelsAutoFillLoading : zh.modelsAutoFillContext}
                      </button>
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                        {zh.modelsContextWindowLabel}
                        <input
                          data-testid="model-form-context-window"
                          type="number"
                          min={1}
                          className={inputClass}
                          value={modelForm.contextWindow}
                          onChange={(e) => {
                            updateModelForm({ contextWindow: e.target.value });
                            setContextSource(null);
                          }}
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                        {zh.modelsMaxTokensLabel}
                        <input
                          data-testid="model-form-max-tokens"
                          type="number"
                          min={1}
                          className={inputClass}
                          value={modelForm.maxTokens}
                          onChange={(e) => {
                            updateModelForm({ maxTokens: e.target.value });
                            setContextSource(null);
                          }}
                        />
                      </label>
                    </div>
                    {contextSource && (
                      <div data-testid="model-form-context-source" className="text-[11px] text-[var(--muted)]">
                        {contextSource}
                      </div>
                    )}
                  </div>
                  <div className="grid gap-3 sm:grid-cols-4">
                    <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                      {zh.modelsCostInputLabel}
                      <input
                        data-testid="model-form-cost-input"
                        type="number"
                        min={0}
                        step="any"
                        className={inputClass}
                        value={modelForm.costInput}
                        onChange={(e) => updateModelForm({ costInput: e.target.value })}
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                      {zh.modelsCostOutputLabel}
                      <input
                        data-testid="model-form-cost-output"
                        type="number"
                        min={0}
                        step="any"
                        className={inputClass}
                        value={modelForm.costOutput}
                        onChange={(e) => updateModelForm({ costOutput: e.target.value })}
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                      {zh.modelsCostCacheReadLabel}
                      <input
                        data-testid="model-form-cost-cache-read"
                        type="number"
                        min={0}
                        step="any"
                        className={inputClass}
                        value={modelForm.costCacheRead}
                        onChange={(e) => updateModelForm({ costCacheRead: e.target.value })}
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                      {zh.modelsCostCacheWriteLabel}
                      <input
                        data-testid="model-form-cost-cache-write"
                        type="number"
                        min={0}
                        step="any"
                        className={inputClass}
                        value={modelForm.costCacheWrite}
                        onChange={(e) => updateModelForm({ costCacheWrite: e.target.value })}
                      />
                    </label>
                  </div>
                  <div className="flex flex-wrap gap-4">
                    <label className="flex items-center gap-2 text-xs text-[var(--text)]">
                      <input
                        type="checkbox"
                        data-testid="model-form-reasoning"
                        checked={modelForm.reasoning}
                        onChange={(e) => updateModelForm({ reasoning: e.target.checked })}
                      />
                      {zh.modelsReasoningLabel}
                    </label>
                    <label className="flex items-center gap-2 text-xs text-[var(--text)]">
                      <input
                        type="checkbox"
                        data-testid="model-form-image"
                        checked={modelForm.imageInput}
                        onChange={(e) => updateModelForm({ imageInput: e.target.checked })}
                      />
                      {zh.modelsImageInputLabel}
                    </label>
                  </div>
                  <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                    {zh.modelsHeadersLabel}
                    <textarea
                      data-testid="model-form-headers"
                      className={`${inputClass} min-h-16 font-mono`}
                      placeholder={zh.modelsHeadersPlaceholder}
                      value={modelForm.headersText}
                      onChange={(e) => updateModelForm({ headersText: e.target.value })}
                    />
                  </label>
                  <div className="flex gap-2">
                    <button type="button" data-testid="model-save" disabled={busy} onClick={() => void saveModel()} className={primaryClass}>
                      {busy ? zh.modelsSaving : zh.modelsSave}
                    </button>
                    <button type="button" data-testid="model-cancel" onClick={() => setModelForm(null)} className={shareClass}>
                      {zh.modelsCancel}
                    </button>
                  </div>
                </div>
              )}

              {/* ---------------- Models ---------------- */}
              <SettingsCard title={`${zh.modelsTitle}（${filteredModels.length}）`} testId="models-list-card">
                <div className="flex flex-wrap items-center gap-2 py-3">
                  <span className="flex-1" />
                  <input
                    data-testid="model-search"
                    className="w-52 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2 py-1 text-xs outline-none focus:border-[var(--accent)]"
                    placeholder={zh.modelsSearchPlaceholder}
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                  <select
                    data-testid="model-filter-provider"
                    className="rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2 py-1 text-xs outline-none focus:border-[var(--accent)]"
                    value={providerFilter}
                    onChange={(e) => setProviderFilter(e.target.value)}
                  >
                    <option value="">{zh.modelsFilterAll}</option>
                    {providers
                      .filter((p) => p.configured || p.modelCount > 0 || p.authConfigured)
                      .map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.id}
                        </option>
                      ))}
                  </select>
                </div>
                {filteredModels.length === 0 ? (
                  <div data-testid="models-empty" className="rounded-xl border border-dashed border-[var(--border)] px-3 py-6 text-center text-xs text-[var(--muted)]">
                    {zh.modelsEmpty}
                  </div>
                ) : (
                  <div className="flex flex-col gap-2">
                    {filteredModels.map((m) => {
                      const isDefault = catalog?.defaultModel === m.ref;
                      return (
                        <div
                          key={m.ref}
                          data-testid="model-row"
                          data-ref={m.ref}
                          className="flex flex-col gap-1.5 rounded-xl border border-[var(--border)] bg-[var(--panel)] p-3"
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-sm font-medium">{m.name}</span>
                            <span className="font-mono text-xs text-[var(--muted)]" data-testid="model-ref">
                              {m.ref}
                            </span>
                            {isDefault && (
                              <span data-testid="model-badge-default" className={badgeClass("accent")}>
                                {zh.modelsBadgeDefault}
                              </span>
                            )}
                            <span
                              data-testid="model-badge-available"
                              className={badgeClass(m.available ? "ok" : "warn")}
                            >
                              {m.available ? zh.modelsBadgeAvailable : zh.modelsBadgeUnavailable}
                            </span>
                            {m.configured && <span className={badgeClass("muted")}>{zh.modelsBadgeConfigured}</span>}
                            {m.builtin && <span className={badgeClass("muted")}>{zh.modelsBadgeBuiltin}</span>}
                            {m.builtin && m.configured && (
                              <span className={badgeClass("muted")}>{zh.modelsBadgeOverride}</span>
                            )}
                            <span className="flex-1" />
                            {m.available && !isDefault && (
                              <button
                                type="button"
                                data-testid="model-set-default"
                                disabled={busy}
                                onClick={() => void setDefault(m)}
                                className={shareClass}
                              >
                                {zh.modelsSetDefault}
                              </button>
                            )}
                            <button
                              type="button"
                              data-testid="model-edit"
                              disabled={busy}
                              onClick={() => startEditModel(m)}
                              className={shareClass}
                            >
                              {zh.modelsEdit}
                            </button>
                            {m.configured && (
                              <button
                                type="button"
                                data-testid="model-delete"
                                disabled={busy}
                                onClick={() => void removeModel(m)}
                                className={shareClass}
                              >
                                {zh.modelsDelete}
                              </button>
                            )}
                          </div>
                          <div className="grid gap-x-4 gap-y-0.5 text-xs text-[var(--muted)] sm:grid-cols-2">
                            <div className="truncate">
                              api: {m.api} · baseUrl: {m.baseUrl}
                            </div>
                            <div className="truncate">
                              ctx: {m.contextWindow} · max: {m.maxTokens} · input: {m.input.join("/")} · reasoning:{" "}
                              {m.reasoning ? "yes" : "no"}
                            </div>
                            <div className="truncate">
                              cost/M: in {m.cost.input} · out {m.cost.output} · cacheR {m.cost.cacheRead} · cacheW{" "}
                              {m.cost.cacheWrite}
                            </div>
                            {Object.keys(m.headers).length > 0 && (
                              <div
                                className="truncate"
                                title={Object.entries(m.headers)
                                  .map(([k, v]) => `${k}: ${v}`)
                                  .join("\n")}
                              >
                                headers: {Object.keys(m.headers).join(", ")}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </SettingsCard>

              {/* ---------------- Providers ---------------- */}
              <SettingsCard title={`Provider（${providers.length}）`} testId="providers-card">
                <div className="flex flex-wrap items-center gap-2 py-3">
                  <span className="flex-1" />
                  <button type="button" data-testid="provider-add" disabled={busy} onClick={startCreateProvider} className={shareClass}>
                    ＋ {zh.modelsProviderNewButton}
                  </button>
                </div>

                {providerForm && (
                  <div
                    data-testid="provider-form"
                    className="flex flex-col gap-3 rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4"
                  >
                    <div className="text-sm font-medium">
                      {providerForm.mode === "edit" ? `${zh.modelsProviderEdit}：${providerForm.id}` : zh.modelsProviderNewButton}
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                        Provider ID
                        <input
                          data-testid="provider-form-id"
                          className={inputClass}
                          value={providerForm.id}
                          disabled={providerForm.mode === "edit"}
                          placeholder="my-gateway"
                          onChange={(e) => updateProviderForm({ id: e.target.value })}
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                        {zh.modelsProviderNameLabel}
                        <input
                          data-testid="provider-form-name"
                          className={inputClass}
                          value={providerForm.name}
                          placeholder={providerFormEffectiveBuiltin ? zh.modelsProviderInherit : ""}
                          onChange={(e) => updateProviderForm({ name: e.target.value })}
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                        {zh.modelsProviderBaseUrlLabel}
                        <input
                          data-testid="provider-form-base-url"
                          className={inputClass}
                          value={providerForm.baseUrl}
                          placeholder={providerFormEffectiveBuiltin ? zh.modelsProviderInherit : "https://api.example.com/v1"}
                          onChange={(e) => updateProviderForm({ baseUrl: e.target.value })}
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                        {zh.modelsProviderApiLabel}
                        <input
                          data-testid="provider-form-api"
                          className={inputClass}
                          list="model-api-options"
                          value={providerForm.api}
                          placeholder={providerFormEffectiveBuiltin ? zh.modelsProviderInherit : "openai-completions"}
                          onChange={(e) => updateProviderForm({ api: e.target.value })}
                        />
                      </label>
                    </div>
                    <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                      {zh.modelsProviderApiKeyLabel}
                      <input
                        data-testid="provider-form-api-key"
                        type="password"
                        autoComplete="new-password"
                        className={inputClass}
                        value={providerForm.apiKey}
                        disabled={providerForm.clearApiKey}
                        placeholder={providerForm.apiKeySet ? zh.modelsProviderApiKeyKeep : zh.modelsProviderApiKeyPlaceholder}
                        onChange={(e) => updateProviderForm({ apiKey: e.target.value })}
                      />
                    </label>
                    <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--muted)]">
                      <span data-testid="provider-form-key-state">apiKey: {providerForm.apiKeyLabel}</span>
                      {providerForm.apiKeySet && (
                        <label className="flex items-center gap-1.5 text-[var(--text)]">
                          <input
                            type="checkbox"
                            data-testid="provider-form-clear-key"
                            checked={providerForm.clearApiKey}
                            onChange={(e) => updateProviderForm({ clearApiKey: e.target.checked })}
                          />
                          {zh.modelsProviderClearKey}
                        </label>
                      )}
                    </div>
                    <div className="flex flex-col gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          data-testid="provider-form-probe"
                          disabled={busy || providerFormProbe?.loading}
                          onClick={() => void probeProviderForm()}
                          className={shareClass}
                        >
                          {providerFormProbe?.loading ? zh.modelsProbeTesting : zh.modelsProbeTest}
                        </button>
                        <span className="text-[11px] text-[var(--muted)]">{zh.modelsProviderFormProbeHint}</span>
                      </div>
                      {providerFormProbe && !providerFormProbe.loading && (
                        <div
                          data-testid="provider-form-probe-result"
                          className={`rounded-lg border px-2.5 py-1.5 text-xs ${
                            providerFormProbe.error || (providerFormProbe.result && !providerFormProbe.result.ok)
                              ? "border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--danger)]"
                              : "border-[var(--border)] bg-[var(--panel-2)] text-[var(--text)]"
                          }`}
                        >
                          {providerFormProbe.error ? (
                            `${zh.modelsProbeFailed}：${providerFormProbe.error}`
                          ) : providerFormProbe.result ? (
                            <>
                              <span className="font-medium">
                                {providerFormProbe.result.ok ? zh.modelsProbeTest : zh.modelsProbeFailed}：{providerFormProbe.result.message}
                              </span>
                              <span className="ml-2 text-[var(--muted)]">
                                {zh.modelsProbeLatency} {providerFormProbe.result.latencyMs} ms
                                {providerFormProbe.result.status !== null ? ` · ${zh.modelsProbeStatus} ${providerFormProbe.result.status}` : ""}
                              </span>
                            </>
                          ) : null}
                        </div>
                      )}
                    </div>
                    <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                      {zh.modelsHeadersLabel}
                      <textarea
                        data-testid="provider-form-headers"
                        className={`${inputClass} min-h-16 font-mono`}
                        placeholder={zh.modelsHeadersPlaceholder}
                        value={providerForm.headersText}
                        onChange={(e) => updateProviderForm({ headersText: e.target.value })}
                      />
                    </label>
                    <div className="flex gap-2">
                      <button type="button" data-testid="provider-save" disabled={busy} onClick={() => void saveProvider()} className={primaryClass}>
                        {busy ? zh.modelsSaving : zh.modelsSave}
                      </button>
                      <button type="button" data-testid="provider-cancel" onClick={() => setProviderForm(null)} className={shareClass}>
                        {zh.modelsCancel}
                      </button>
                    </div>
                  </div>
                )}

                <div className="flex flex-col gap-2">
                  {activeProviders.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-[var(--border)] px-3 py-6 text-center text-xs text-[var(--muted)]">
                      {zh.modelsEmpty}
                    </div>
                  ) : (
                    activeProviders.map(renderProviderCard)
                  )}
                </div>

                {otherProviders.length > 0 && (
                  <details data-testid="providers-more" className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-3">
                    <summary className="cursor-pointer text-xs text-[var(--muted)]">
                      {zh.modelsProviderOtherBuiltins}（{otherProviders.length}）
                    </summary>
                    <div className="mt-2 flex flex-col gap-2">{otherProviders.map(renderProviderCard)}</div>
                  </details>
                )}
              </SettingsCard>
            </>
          )}
    </SettingsLayout>
  );
}

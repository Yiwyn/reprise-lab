import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Button, Card, Chip, Input, Label, TextArea } from "@heroui/react";
import type { DiscoveredModel, ModelCatalog, ModelDetail, ModelInput, ModelProbeResult, ModelProviderInfo, ModelProviderInput, ModelUpdateInput } from "@reprise-lab/protocol";
import { api } from "../api";
import { SettingsLayout } from "../components/SettingsLayout";
import { SettingsCard } from "../components/SettingsUi";
import { AlertBox, CheckboxField, SelectField } from "../components/ui";
import { zh } from "../i18n/zh";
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
        if (!line)
            continue;
        const idx = line.indexOf(":");
        if (idx <= 0)
            throw new Error(zh.modelsHeadersInvalid);
        const key = line.slice(0, idx).trim();
        const value = line.slice(idx + 1).trim();
        if (!key)
            throw new Error(zh.modelsHeadersInvalid);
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
    if (!Number.isInteger(n) || n <= 0)
        throw new Error(zh.modelsNumberInvalid);
    return n;
}
function parseCost(value: string): number {
    const n = value.trim() === "" ? 0 : Number(value.trim());
    if (!Number.isFinite(n) || n < 0)
        throw new Error(zh.modelsNumberInvalid);
    return n;
}
function apiKeySummary(p: ModelProviderInfo): string {
    if (!p.apiKeySet)
        return zh.modelsProviderKeyNone;
    if (p.apiKeySource === "literal")
        return zh.modelsProviderKeyLiteral;
    const label = p.apiKeySource === "env" ? zh.modelsProviderKeyEnv : zh.modelsProviderKeyCommand;
    return `${label}：${p.apiKeyRef ?? ""}`;
}
function authLabel(p: ModelProviderInfo): string {
    const base = p.authConfigured ? zh.modelsProviderAuthOk : zh.modelsProviderAuthMissing;
    return p.authSource ? `${base}（${p.authSource}）` : base;
}
function contextSourceLabel(source: "provider" | "catalog" | "default"): string {
    if (source === "provider")
        return zh.modelsContextSourceProvider;
    if (source === "catalog")
        return zh.modelsContextSourceCatalog;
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
function Badge({ tone, testId, children }: { tone: "ok" | "warn" | "muted" | "accent"; testId?: string; children: ReactNode }) {
    const color = tone === "ok" ? "success" : tone === "warn" ? "danger" : tone === "accent" ? "accent" : "default";
    return (
      <span data-testid={testId}>
        <Chip color={color} variant="soft" size="sm">{children}</Chip>
      </span>
    );
}
function DiscoveredModelsPanel({ providerId, loading, error, result, onAdd, onClose, }: {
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
        if (!query)
            return true;
        return `${m.id} ${m.name ?? ""}`.toLowerCase().includes(query);
    });
    return (<SettingsCard testId="discovered-models-panel" title={`${zh.modelsDiscoveredTitle} · ${providerId}`} hint={result ? `${result.message} · ${zh.modelsProbeLatency} ${result.latencyMs} ms` : zh.modelsProviderProbeHint}>
      <div className="flex flex-col gap-2 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <Input data-testid="discovered-models-search" placeholder={zh.modelsDiscoveredSearchPlaceholder} value={q} onChange={(e) => setQ(e.target.value)} className="w-56 text-xs"/>
          <span className="text-xs text-muted">{models.length}</span>
          <span className="flex-1"/>
          <Button type="button" data-testid="discovered-models-close" onPress={onClose} variant="outline" size="sm">
            {zh.modelsDiscoveredClose}
          </Button>
        </div>
        {loading ? (<div className="py-3 text-xs text-muted">{zh.modelsProbeFetching}</div>) : error ? (<AlertBox status="danger" testId="discovered-models-error">{zh.modelsProbeFailed}：{error}</AlertBox>) : result && !result.ok ? (<AlertBox status="danger" testId="discovered-models-error">{zh.modelsProbeFailed}：{result.message}</AlertBox>) : result && result.models.length === 0 ? (<div className="py-3 text-xs text-muted">{zh.modelsDiscoveredEmpty}</div>) : (<div className="scrollbar-thin max-h-80 divide-y divide-separator overflow-y-auto rounded-xl border border-border">
            {models.map((m) => (<div key={m.id} data-testid="discovered-model-row" data-model-id={m.id} className="flex flex-wrap items-center gap-2 px-2.5 py-2 text-xs">
                <div className="min-w-0">
                  <div className="truncate font-mono text-foreground">{m.id}</div>
                  {m.name && m.name !== m.id && <div className="truncate text-[11px] text-muted">{m.name}</div>}
                </div>
                <span className="rounded-md bg-surface-secondary px-1.5 py-0.5 text-[10px] text-muted">
                  {zh.modelsContextShort} {m.contextWindow}
                </span>
                <span className="rounded-md bg-surface-secondary px-1.5 py-0.5 text-[10px] text-muted">
                  {zh.modelsMaxTokensShort} {m.maxTokens}
                </span>
                <span className={`rounded-md px-1.5 py-0.5 text-[10px] ${m.contextSource === "provider"
                    ? "bg-accent-soft text-accent"
                    : "bg-surface-secondary text-muted"}`} title={contextSourceLabel(m.contextSource)}>
                  {contextSourceLabel(m.contextSource)}
                </span>
                <span className="flex-1"/>
                <Button type="button" data-testid="discovered-model-add" onPress={() => onAdd(m)} variant="primary" size="sm">
                  {zh.modelsDiscoveredAdd}
                </Button>
              </div>))}
          </div>)}
      </div>
    </SettingsCard>);
}
export function ModelsPage({ onToggleSidebar }: {
    onToggleSidebar: () => void;
}) {
    const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [search, setSearch] = useState("");
    const [providerFilter, setProviderFilter] = useState("");
    const [modelForm, setModelForm] = useState<ModelFormState | null>(null);
    const [providerForm, setProviderForm] = useState<ProviderFormState | null>(null);
    const [probeState, setProbeState] = useState<ProbeUiState | null>(null);
    const [providerFormProbe, setProviderFormProbe] = useState<{
        loading: boolean;
        result?: ModelProbeResult;
        error?: string;
    } | null>(null);
    const [formDiscovered, setFormDiscovered] = useState<FormDiscoveredState | null>(null);
    const [contextSource, setContextSource] = useState<string | null>(null);
    const [autoFillLoading, setAutoFillLoading] = useState(false);
    const load = useCallback(async () => {
        try {
            const data = await api.getModelCatalog();
            setCatalog(data);
            setError(null);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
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
            if (providerFilter && m.provider !== providerFilter)
                return false;
            if (!q)
                return true;
            return `${m.ref} ${m.name} ${m.baseUrl} ${m.api}`.toLowerCase().includes(q);
        });
    }, [models, providerFilter, search]);
    const activeProviders = useMemo(() => providers.filter((p) => p.configured || p.modelCount > 0 || p.authConfigured), [providers]);
    const otherProviders = useMemo(() => providers.filter((p) => !p.configured && p.modelCount === 0 && !p.authConfigured), [providers]);
    const builtinProviderIds = useMemo(() => new Set(providers.filter((p) => p.builtin).map((p) => p.id)), [providers]);
    const providerFormEffectiveBuiltin = providerForm !== null &&
        (providerForm.mode === "edit" ? providerForm.builtin : builtinProviderIds.has(providerForm.id.trim()));
    const updateModelForm = (patch: Partial<ModelFormState>) => setModelForm((prev) => (prev ? { ...prev, ...patch } : prev));
    const updateProviderForm = (patch: Partial<ProviderFormState>) => setProviderForm((prev) => (prev ? { ...prev, ...patch } : prev));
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
        if (!modelForm || busy)
            return;
        setBusy(true);
        setError(null);
        try {
            const provider = modelForm.provider.trim();
            const id = modelForm.id.trim();
            if (!provider)
                throw new Error(zh.modelsProviderRequired);
            if (!id)
                throw new Error(zh.modelsIdRequired);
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
                    if (!PROVIDER_ID_PATTERN.test(provider))
                        throw new Error(zh.modelsProviderIdInvalid);
                }
                const providerConfig: ModelProviderInput = {};
                if (modelForm.providerName.trim())
                    providerConfig.name = modelForm.providerName.trim();
                if (modelForm.providerBaseUrl.trim())
                    providerConfig.baseUrl = modelForm.providerBaseUrl.trim();
                if (modelForm.providerApi.trim())
                    providerConfig.api = modelForm.providerApi.trim();
                if (modelForm.providerApiKey.trim())
                    providerConfig.apiKey = modelForm.providerApiKey.trim();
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
            }
            else {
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
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(false);
        }
    };
    const runProviderProbe = async (providerId: string, kind: "test" | "models") => {
        const target = `provider:${providerId}`;
        setProbeState({ target, kind, loading: true });
        try {
            const result = await api.probeModels({ provider: providerId });
            setProbeState({ target, kind, loading: false, result });
        }
        catch (err) {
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
        if (!modelForm || modelForm.mode !== "create" || modelForm.newProvider)
            return;
        const providerId = modelForm.provider.trim();
        if (!providerId)
            return;
        setFormDiscovered({ provider: providerId, loading: true });
        try {
            const result = await api.probeModels({ provider: providerId });
            setFormDiscovered({ provider: providerId, loading: false, result });
        }
        catch (err) {
            setFormDiscovered({ provider: providerId, loading: false, error: err instanceof Error ? err.message : String(err) });
        }
    };
    const pickDiscoveredForForm = (id: string) => {
        if (!modelForm || !formDiscovered?.result)
            return;
        const model = formDiscovered.result.models.find((m) => m.id === id);
        if (!model)
            return;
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
        if (!modelForm || autoFillLoading)
            return;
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
        const discovered = fromProbe(formDiscovered?.result?.models) ?? fromProbe(probeState?.result?.models);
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
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setAutoFillLoading(false);
        }
    };
    const probeProviderForm = async () => {
        if (!providerForm || busy)
            return;
        let headers: Record<string, string> | undefined;
        try {
            const parsed = parseHeaders(providerForm.headersText);
            if (Object.keys(parsed).length > 0)
                headers = parsed;
        }
        catch (err) {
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
        }
        catch (err) {
            setProviderFormProbe({ loading: false, error: err instanceof Error ? err.message : String(err) });
        }
    };
    const removeModel = async (m: ModelDetail) => {
        if (busy)
            return;
        if (!window.confirm(`${zh.modelsDeleteConfirm}\n${m.ref}`))
            return;
        setBusy(true);
        setError(null);
        try {
            await api.deleteModel(m.provider, m.id);
            if (modelForm?.mode === "edit" && modelForm.provider === m.provider && modelForm.id === m.id)
                setModelForm(null);
            await load();
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(false);
        }
    };
    const setDefault = async (m: ModelDetail) => {
        if (busy)
            return;
        setBusy(true);
        setError(null);
        try {
            const cfg = await api.updateSettings({ defaultModel: m.ref });
            setCatalog((prev) => (prev ? { ...prev, defaultModel: cfg.defaultModel } : prev));
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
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
        if (!providerForm || busy)
            return;
        setBusy(true);
        setError(null);
        try {
            const id = providerForm.id.trim();
            if (!PROVIDER_ID_PATTERN.test(id))
                throw new Error(zh.modelsProviderIdInvalid);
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
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(false);
        }
    };
    const removeProvider = async (p: ModelProviderInfo) => {
        if (busy)
            return;
        if (!window.confirm(`${zh.modelsProviderDeleteConfirm}\n${p.id}`))
            return;
        setBusy(true);
        setError(null);
        try {
            await api.deleteModelProvider(p.id);
            if (providerForm?.mode === "edit" && providerForm.id === p.id)
                setProviderForm(null);
            await load();
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(false);
        }
    };
    const renderProviderCard = (p: ModelProviderInfo) => (<Card key={p.id} data-testid="provider-card" data-provider={p.id} className="gap-2 p-4">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-sm font-medium">{p.id}</span>
        {p.name && <span className="text-xs text-muted">{p.name}</span>}
        <Badge tone={p.builtin ? "muted" : "ok"}>{p.builtin ? zh.modelsProviderBuiltin : zh.modelsProviderCustom}</Badge>
        {p.configured && <Badge tone="accent">{zh.modelsProviderConfigured}</Badge>}
        <Badge tone={p.authConfigured ? "ok" : "warn"} testId="provider-auth">
          {authLabel(p)}
        </Badge>
        <span className="text-[11px] text-muted">
          {zh.modelsProviderModels}: {p.modelCount}
        </span>
        <span className="flex-1"/>
        <Button type="button" data-testid="provider-test" isDisabled={busy || (probeState?.target === `provider:${p.id}` && probeState.loading)} onPress={() => void runProviderProbe(p.id, "test")} variant="outline" size="sm">
          {probeState?.target === `provider:${p.id}` && probeState.loading && probeState.kind === "test"
            ? zh.modelsProbeTesting
            : zh.modelsProbeTest}
        </Button>
        <Button type="button" data-testid="provider-fetch-models" isDisabled={busy || (probeState?.target === `provider:${p.id}` && probeState.loading)} onPress={() => void runProviderProbe(p.id, "models")} variant="outline" size="sm">
          {probeState?.target === `provider:${p.id}` && probeState.loading && probeState.kind === "models"
            ? zh.modelsProbeFetching
            : zh.modelsProbeFetch}
        </Button>
        <Button type="button" data-testid="provider-edit" isDisabled={busy} onPress={() => startEditProvider(p)} variant="outline" size="sm">
          {zh.modelsProviderEdit}
        </Button>
        {p.configured && (<Button type="button" data-testid="provider-delete" isDisabled={busy} onPress={() => void removeProvider(p)} variant="outline" size="sm">
            {zh.modelsProviderDelete}
          </Button>)}
      </div>
      {probeState?.target === `provider:${p.id}` && (<div data-testid="provider-probe-result" className={`rounded-lg border px-2.5 py-1.5 text-xs ${probeState.error || (probeState.result && !probeState.result.ok)
                ? "border-danger bg-danger-soft text-danger-soft-foreground"
                : probeState.result?.ok
                    ? "border-border bg-surface-secondary text-foreground"
                    : "border-border bg-surface-secondary text-muted"}`}>
          {probeState.loading ? (probeState.kind === "test" ? zh.modelsProbeTesting : zh.modelsProbeFetching) : probeState.error ? (`${zh.modelsProbeFailed}：${probeState.error}`) : probeState.result ? (<>
              <span className="font-medium">{probeState.result.ok ? zh.modelsProbeTest : zh.modelsProbeFailed}：{probeState.result.message}</span>
              <span className="ml-2 text-muted">
                {zh.modelsProbeLatency} {probeState.result.latencyMs} ms
                {probeState.result.status !== null ? ` · ${zh.modelsProbeStatus} ${probeState.result.status}` : ""}
                {probeState.result.ok ? ` · ${zh.modelsProbeModelsFound} ${probeState.result.models.length}` : ""}
              </span>
              {probeState.result.endpoint && (<span className="ml-2 break-all font-mono text-[10px] text-muted">
                  {probeState.result.endpoint}
                </span>)}
            </>) : null}
        </div>)}
      <div className="grid gap-x-4 gap-y-0.5 text-xs text-muted sm:grid-cols-2">
        <div className="truncate">
          baseUrl: {p.baseUrl ?? (p.builtin ? zh.modelsProviderInherit : zh.modelsProviderNoBaseUrl)}
        </div>
        <div className="truncate">api: {p.api ?? (p.builtin ? zh.modelsProviderInherit : zh.modelsProviderNoBaseUrl)}</div>
        <div className="truncate" data-testid="provider-api-key-state">
          apiKey: {apiKeySummary(p)}
        </div>
        {Object.keys(p.headers).length > 0 && (<div className="truncate" title={Object.entries(p.headers).map(([k, v]) => `${k}: ${v}`).join("\n")}>
            {zh.modelsProviderHeaders}: {Object.keys(p.headers).join(", ")}
          </div>)}
      </div>
    </Card>);
    const probeProviderId = probeState?.target.startsWith("provider:") ? probeState.target.slice("provider:".length) : null;
    const modelFormProviderOptions = modelForm ? [
      ...(modelForm.mode === "edit" && !providers.some((p) => p.id === modelForm.provider) ? [{ value: modelForm.provider, label: modelForm.provider }] : []),
      ...providers.map((p) => ({ value: p.id, label: `${p.id}${p.builtin && !p.configured ? `（${zh.modelsProviderBuiltin}）` : ""}` })),
      ...(modelForm.mode === "create" ? [{ value: "__new__", label: zh.modelsProviderNew }] : []),
    ] : [];
    return (<SettingsLayout testId="models-page" title={zh.modelsTitle} onToggleSidebar={onToggleSidebar} maxWidth="max-w-5xl" actions={<>
          <Button type="button" size="sm" variant="ghost" data-testid="models-refresh" isDisabled={busy} onPress={() => void load()}>
            {zh.modelsRefresh}
          </Button>
          <Button type="button" size="sm" variant="primary" data-testid="model-add" isDisabled={busy} onPress={startCreateModel}>
            ＋ {zh.modelsNew}
          </Button>
        </>}>
          <p className="text-xs leading-relaxed text-muted">{zh.modelsHint}</p>

          {error && <AlertBox status="danger" testId="models-error">{error}</AlertBox>}

          {catalog?.error && (
            <AlertBox status="danger" testId="models-config-error">
              <span className="whitespace-pre-wrap font-mono text-xs">{catalog.error}</span>
            </AlertBox>
          )}

          <datalist id="model-api-options">
            {KNOWN_APIS.map((name) => (<option key={name} value={name}/>))}
          </datalist>

          {loading && !catalog ? (<div className="text-sm text-muted">{zh.modelsLoading}</div>) : (<>
              <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-border bg-surface px-4 py-3 text-xs">
                <span className="text-muted">{zh.modelsDefaultModel}:</span>
                <span data-testid="models-default-model" className="font-mono text-foreground">
                  {catalog?.defaultModel ?? zh.modelsDefaultNone}
                </span>
              </div>

              {probeState && probeState.kind === "models" && probeProviderId && (<DiscoveredModelsPanel providerId={probeProviderId} loading={probeState.loading} error={probeState.error} result={probeState.result} onAdd={(model) => openModelFormWithDiscovered(probeProviderId, model)} onClose={() => setProbeState(null)}/>)}

              {/* ---------------- Model form ---------------- */}
              {modelForm && (<Card data-testid="model-form" className="gap-3 p-4">
                  <div className="text-sm font-medium">{modelForm.mode === "edit" ? zh.modelsEditTitle : zh.modelsCreateTitle}</div>
                  {modelForm.builtinOnly && (<div data-testid="model-override-hint" className="text-xs text-muted">
                      {zh.modelsOverrideHint}
                    </div>)}
                  {modelForm.mode === "create" &&
                    !modelForm.newProvider &&
                    (() => {
                        const selected = providers.find((p) => p.id === modelForm.provider);
                        return selected && selected.builtin && !selected.configured ? (<div data-testid="model-provider-hint" className="text-[11px] text-muted">
                          {zh.modelsProviderBuiltinHint}
                        </div>) : null;
                    })()}
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="flex flex-col gap-1.5">
                      <Label className="text-xs text-muted">{zh.modelsProviderLabel}</Label>
                      <SelectField
                        testId="model-form-provider"
                        ariaLabel={zh.modelsProviderLabel}
                        value={modelForm.mode === "edit" ? modelForm.provider : modelForm.newProvider ? "__new__" : modelForm.provider}
                        isDisabled={modelForm.mode === "edit"}
                        onChange={(value) => {
                          if (value === "__new__") updateModelForm({ newProvider: true, provider: "" });
                          else updateModelForm({ newProvider: false, provider: value });
                        }}
                        options={modelFormProviderOptions}
                      />
                    </div>
                    {modelForm.mode === "create" && modelForm.newProvider ? (<label className="flex flex-col gap-1 text-xs text-muted">
                        Provider ID
                        <Input data-testid="model-form-new-provider" value={modelForm.provider} placeholder="my-gateway" onChange={(e) => updateModelForm({ provider: e.target.value })} fullWidth/>
                      </label>) : (<label className="flex flex-col gap-1 text-xs text-muted">
                        {zh.modelsModelIdLabel}
                        <Input data-testid="model-form-id" value={modelForm.id} disabled={modelForm.mode === "edit"} placeholder="gpt-4o-mini" onChange={(e) => updateModelForm({ id: e.target.value })} fullWidth/>
                      </label>)}
                  </div>
                  {modelForm.mode === "create" && !modelForm.newProvider && (<div data-testid="model-form-discover" className="flex flex-col gap-2 rounded-xl border border-border bg-surface-secondary p-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <Button type="button" data-testid="model-form-fetch-models" isDisabled={formDiscovered?.loading || !modelForm.provider} onPress={() => void fetchModelsForForm()} variant="outline" size="sm">
                          {formDiscovered?.loading ? zh.modelsFetchModelsLoading : zh.modelsFetchModelsButton}
                        </Button>
                        <span className="text-[11px] text-muted">{zh.modelsFetchModelsHint}</span>
                      </div>
                      {formDiscovered?.error && (<div data-testid="model-form-discover-error" className="text-xs text-danger-soft-foreground">
                          {zh.modelsFetchModelsFailed}：{formDiscovered.error}
                        </div>)}
                      {formDiscovered?.result && !formDiscovered.result.ok && (<div data-testid="model-form-discover-error" className="text-xs text-danger-soft-foreground">
                          {zh.modelsFetchModelsFailed}：{formDiscovered.result.message}
                        </div>)}
                      {formDiscovered?.result?.ok && (
                        <SelectField
                          testId="model-form-discovered-select"
                          ariaLabel={zh.modelsFetchModelsPlaceholder}
                          value=""
                          onChange={(value) => {
                            if (value) pickDiscoveredForForm(value);
                          }}
                          options={[
                            {
                              value: "",
                              label:
                                formDiscovered.result.models.length === 0
                                  ? zh.modelsDiscoveredEmpty
                                  : `${zh.modelsFetchModelsPlaceholder}（${formDiscovered.result.models.length}）`,
                            },
                            ...formDiscovered.result.models.map((m) => ({
                              value: m.id,
                              label: `${m.id} · ${zh.modelsContextShort} ${m.contextWindow} · ${zh.modelsMaxTokensShort} ${m.maxTokens}`,
                            })),
                          ]}
                        />
                      )}
                    </div>)}
                  {modelForm.mode === "create" && modelForm.newProvider && (<div className="flex flex-col gap-3">
                      <label className="flex flex-col gap-1 text-xs text-muted">
                        {zh.modelsModelIdLabel}
                        <Input data-testid="model-form-id" value={modelForm.id} placeholder="gpt-4o-mini" onChange={(e) => updateModelForm({ id: e.target.value })} fullWidth/>
                      </label>
                      <div className="grid gap-3 sm:grid-cols-2">
                        <label className="flex flex-col gap-1 text-xs text-muted">
                          {zh.modelsProviderNameLabel}
                          <Input data-testid="model-form-provider-name" value={modelForm.providerName} onChange={(e) => updateModelForm({ providerName: e.target.value })} fullWidth/>
                        </label>
                        <label className="flex flex-col gap-1 text-xs text-muted">
                          {zh.modelsProviderBaseUrlLabel}
                          <Input data-testid="model-form-provider-base-url" value={modelForm.providerBaseUrl} placeholder="https://api.example.com/v1" onChange={(e) => updateModelForm({ providerBaseUrl: e.target.value })} fullWidth/>
                        </label>
                        <label className="flex flex-col gap-1 text-xs text-muted">
                          {zh.modelsProviderApiLabel}
                          <Input data-testid="model-form-provider-api" list="model-api-options" value={modelForm.providerApi} onChange={(e) => updateModelForm({ providerApi: e.target.value })} fullWidth/>
                        </label>
                        <label className="flex flex-col gap-1 text-xs text-muted">
                          {zh.modelsProviderApiKeyLabel}
                          <Input data-testid="model-form-provider-api-key" type="password" value={modelForm.providerApiKey} placeholder={zh.modelsProviderApiKeyPlaceholder} onChange={(e) => updateModelForm({ providerApiKey: e.target.value })} fullWidth/>
                        </label>
                      </div>
                    </div>)}
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="flex flex-col gap-1 text-xs text-muted">
                      {zh.modelsModelNameLabel}
                      <Input data-testid="model-form-name" value={modelForm.name} onChange={(e) => updateModelForm({ name: e.target.value })} fullWidth/>
                    </label>
                    <label className="flex flex-col gap-1 text-xs text-muted">
                      {zh.modelsApiLabel}
                      <Input data-testid="model-form-api" list="model-api-options" value={modelForm.api} placeholder={zh.modelsProviderInherit} onChange={(e) => updateModelForm({ api: e.target.value })} fullWidth/>
                    </label>
                  </div>
                  <label className="flex flex-col gap-1 text-xs text-muted">
                    {zh.modelsBaseUrlLabel}
                    <Input data-testid="model-form-base-url" value={modelForm.baseUrl} placeholder={zh.modelsProviderInherit} onChange={(e) => updateModelForm({ baseUrl: e.target.value })} fullWidth/>
                  </label>
                  <div className="flex flex-col gap-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs text-muted">
                        {zh.modelsContextWindowLabel} / {zh.modelsMaxTokensLabel}
                      </span>
                      <Button type="button" data-testid="model-form-autofill-context" isDisabled={autoFillLoading} onPress={() => void autoFillContext()} variant="outline" size="sm">
                        {autoFillLoading ? zh.modelsAutoFillLoading : zh.modelsAutoFillContext}
                      </Button>
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <label className="flex flex-col gap-1 text-xs text-muted">
                        {zh.modelsContextWindowLabel}
                        <Input data-testid="model-form-context-window" type="number" min={1} value={modelForm.contextWindow} onChange={(e) => {
                    updateModelForm({ contextWindow: e.target.value });
                    setContextSource(null);
                }} fullWidth/>
                      </label>
                      <label className="flex flex-col gap-1 text-xs text-muted">
                        {zh.modelsMaxTokensLabel}
                        <Input data-testid="model-form-max-tokens" type="number" min={1} value={modelForm.maxTokens} onChange={(e) => {
                    updateModelForm({ maxTokens: e.target.value });
                    setContextSource(null);
                }} fullWidth/>
                      </label>
                    </div>
                    {contextSource && (<div data-testid="model-form-context-source" className="text-[11px] text-muted">
                        {contextSource}
                      </div>)}
                  </div>
                  <div className="grid gap-3 sm:grid-cols-4">
                    <label className="flex flex-col gap-1 text-xs text-muted">
                      {zh.modelsCostInputLabel}
                      <Input data-testid="model-form-cost-input" type="number" min={0} step="any" value={modelForm.costInput} onChange={(e) => updateModelForm({ costInput: e.target.value })} fullWidth/>
                    </label>
                    <label className="flex flex-col gap-1 text-xs text-muted">
                      {zh.modelsCostOutputLabel}
                      <Input data-testid="model-form-cost-output" type="number" min={0} step="any" value={modelForm.costOutput} onChange={(e) => updateModelForm({ costOutput: e.target.value })} fullWidth/>
                    </label>
                    <label className="flex flex-col gap-1 text-xs text-muted">
                      {zh.modelsCostCacheReadLabel}
                      <Input data-testid="model-form-cost-cache-read" type="number" min={0} step="any" value={modelForm.costCacheRead} onChange={(e) => updateModelForm({ costCacheRead: e.target.value })} fullWidth/>
                    </label>
                    <label className="flex flex-col gap-1 text-xs text-muted">
                      {zh.modelsCostCacheWriteLabel}
                      <Input data-testid="model-form-cost-cache-write" type="number" min={0} step="any" value={modelForm.costCacheWrite} onChange={(e) => updateModelForm({ costCacheWrite: e.target.value })} fullWidth/>
                    </label>
                  </div>
                  <div className="flex flex-wrap gap-4">
                    <CheckboxField
                      testId="model-form-reasoning"
                      isSelected={modelForm.reasoning}
                      onChange={(selected) => updateModelForm({ reasoning: selected })}
                    >
                      <span className="text-xs text-foreground">{zh.modelsReasoningLabel}</span>
                    </CheckboxField>
                    <CheckboxField
                      testId="model-form-image"
                      isSelected={modelForm.imageInput}
                      onChange={(selected) => updateModelForm({ imageInput: selected })}
                    >
                      <span className="text-xs text-foreground">{zh.modelsImageInputLabel}</span>
                    </CheckboxField>
                  </div>
                  <label className="flex flex-col gap-1 text-xs text-muted">
                    {zh.modelsHeadersLabel}
                    <TextArea data-testid="model-form-headers" placeholder={zh.modelsHeadersPlaceholder} value={modelForm.headersText} onChange={(e) => updateModelForm({ headersText: e.target.value })} fullWidth className="min-h-16 font-mono"/>
                  </label>
                  <div className="flex gap-2">
                    <Button type="button" data-testid="model-save" isDisabled={busy} onPress={() => void saveModel()} variant="primary" size="sm">
                      {busy ? zh.modelsSaving : zh.modelsSave}
                    </Button>
                    <Button type="button" data-testid="model-cancel" onPress={() => setModelForm(null)} variant="outline" size="sm">
                      {zh.modelsCancel}
                    </Button>
                  </div>
                </Card>)}

              {/* ---------------- Models ---------------- */}
              <SettingsCard title={`${zh.modelsTitle}（${filteredModels.length}）`} testId="models-list-card">
                <div className="flex flex-wrap items-center gap-2 py-3">
                  <span className="flex-1"/>
                  <Input data-testid="model-search" placeholder={zh.modelsSearchPlaceholder} value={search} onChange={(e) => setSearch(e.target.value)} className="w-52 text-xs"/>
                  <SelectField
                    testId="model-filter-provider"
                    ariaLabel={zh.modelsFilterAll}
                    value={providerFilter}
                    onChange={setProviderFilter}
                    className="w-36 [&_[data-slot=select-trigger]]:h-8 [&_[data-slot=select-trigger]]:px-2.5 [&_[data-slot=select-trigger]]:text-xs"
                    options={[
                      { value: "", label: zh.modelsFilterAll },
                      ...providers
                        .filter((p) => p.configured || p.modelCount > 0 || p.authConfigured)
                        .map((p) => ({ value: p.id, label: p.id })),
                    ]}
                  />
                </div>
                {filteredModels.length === 0 ? (<div data-testid="models-empty" className="rounded-xl border border-dashed border-border px-3 py-6 text-center text-xs text-muted">
                    {zh.modelsEmpty}
                  </div>) : (<div className="flex flex-col gap-2">
                    {filteredModels.map((m) => {
                    const isDefault = catalog?.defaultModel === m.ref;
                    return (<Card key={m.ref} data-testid="model-row" data-ref={m.ref} className="gap-2 p-3">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-sm font-medium">{m.name}</span>
                            <span className="font-mono text-xs text-muted" data-testid="model-ref">
                              {m.ref}
                            </span>
                            {isDefault && <Badge tone="accent" testId="model-badge-default">{zh.modelsBadgeDefault}</Badge>}
                            <Badge tone={m.available ? "ok" : "warn"} testId="model-badge-available">
                              {m.available ? zh.modelsBadgeAvailable : zh.modelsBadgeUnavailable}
                            </Badge>
                            {m.configured && <Badge tone="muted">{zh.modelsBadgeConfigured}</Badge>}
                            {m.builtin && <Badge tone="muted">{zh.modelsBadgeBuiltin}</Badge>}
                            {m.builtin && m.configured && <Badge tone="muted">{zh.modelsBadgeOverride}</Badge>}
                            <span className="flex-1"/>
                            {m.available && !isDefault && (<Button type="button" data-testid="model-set-default" isDisabled={busy} onPress={() => void setDefault(m)} variant="outline" size="sm">
                                {zh.modelsSetDefault}
                              </Button>)}
                            <Button type="button" data-testid="model-edit" isDisabled={busy} onPress={() => startEditModel(m)} variant="outline" size="sm">
                              {zh.modelsEdit}
                            </Button>
                            {m.configured && (<Button type="button" data-testid="model-delete" isDisabled={busy} onPress={() => void removeModel(m)} variant="outline" size="sm">
                                {zh.modelsDelete}
                              </Button>)}
                          </div>
                          <div className="grid gap-x-4 gap-y-0.5 text-xs text-muted sm:grid-cols-2">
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
                            {Object.keys(m.headers).length > 0 && (<div className="truncate" title={Object.entries(m.headers)
                                .map(([k, v]) => `${k}: ${v}`)
                                .join("\n")}>
                                headers: {Object.keys(m.headers).join(", ")}
                              </div>)}
                          </div>
                        </Card>);
                })}
                  </div>)}
              </SettingsCard>

              {/* ---------------- Providers ---------------- */}
              <SettingsCard title={`Provider（${providers.length}）`} testId="providers-card">
                <div className="flex flex-wrap items-center gap-2 py-3">
                  <span className="flex-1"/>
                  <Button type="button" data-testid="provider-add" isDisabled={busy} onPress={startCreateProvider} variant="outline" size="sm">
                    ＋ {zh.modelsProviderNewButton}
                  </Button>
                </div>

                {providerForm && (<Card data-testid="provider-form" className="gap-3 p-4">
                    <div className="text-sm font-medium">
                      {providerForm.mode === "edit" ? `${zh.modelsProviderEdit}：${providerForm.id}` : zh.modelsProviderNewButton}
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <label className="flex flex-col gap-1 text-xs text-muted">
                        Provider ID
                        <Input data-testid="provider-form-id" value={providerForm.id} disabled={providerForm.mode === "edit"} placeholder="my-gateway" onChange={(e) => updateProviderForm({ id: e.target.value })} fullWidth/>
                      </label>
                      <label className="flex flex-col gap-1 text-xs text-muted">
                        {zh.modelsProviderNameLabel}
                        <Input data-testid="provider-form-name" value={providerForm.name} placeholder={providerFormEffectiveBuiltin ? zh.modelsProviderInherit : ""} onChange={(e) => updateProviderForm({ name: e.target.value })} fullWidth/>
                      </label>
                      <label className="flex flex-col gap-1 text-xs text-muted">
                        {zh.modelsProviderBaseUrlLabel}
                        <Input data-testid="provider-form-base-url" value={providerForm.baseUrl} placeholder={providerFormEffectiveBuiltin ? zh.modelsProviderInherit : "https://api.example.com/v1"} onChange={(e) => updateProviderForm({ baseUrl: e.target.value })} fullWidth/>
                      </label>
                      <label className="flex flex-col gap-1 text-xs text-muted">
                        {zh.modelsProviderApiLabel}
                        <Input data-testid="provider-form-api" list="model-api-options" value={providerForm.api} placeholder={providerFormEffectiveBuiltin ? zh.modelsProviderInherit : "openai-completions"} onChange={(e) => updateProviderForm({ api: e.target.value })} fullWidth/>
                      </label>
                    </div>
                    <label className="flex flex-col gap-1 text-xs text-muted">
                      {zh.modelsProviderApiKeyLabel}
                      <Input data-testid="provider-form-api-key" type="password" autoComplete="new-password" value={providerForm.apiKey} disabled={providerForm.clearApiKey} placeholder={providerForm.apiKeySet ? zh.modelsProviderApiKeyKeep : zh.modelsProviderApiKeyPlaceholder} onChange={(e) => updateProviderForm({ apiKey: e.target.value })} fullWidth/>
                    </label>
                    <div className="flex flex-wrap items-center gap-3 text-xs text-muted">
                      <span data-testid="provider-form-key-state">apiKey: {providerForm.apiKeyLabel}</span>
                      {providerForm.apiKeySet && (
                        <CheckboxField
                          testId="provider-form-clear-key"
                          isSelected={providerForm.clearApiKey}
                          onChange={(selected) => updateProviderForm({ clearApiKey: selected })}
                        >
                          <span className="text-xs text-foreground">{zh.modelsProviderClearKey}</span>
                        </CheckboxField>
                      )}
                    </div>
                    <div className="flex flex-col gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <Button type="button" data-testid="provider-form-probe" isDisabled={busy || providerFormProbe?.loading} onPress={() => void probeProviderForm()} variant="outline" size="sm">
                          {providerFormProbe?.loading ? zh.modelsProbeTesting : zh.modelsProbeTest}
                        </Button>
                        <span className="text-[11px] text-muted">{zh.modelsProviderFormProbeHint}</span>
                      </div>
                      {providerFormProbe && !providerFormProbe.loading && (<div data-testid="provider-form-probe-result" className={`rounded-lg border px-2.5 py-1.5 text-xs ${providerFormProbe.error || (providerFormProbe.result && !providerFormProbe.result.ok)
                        ? "border-danger bg-danger-soft text-danger-soft-foreground"
                        : "border-border bg-surface-secondary text-foreground"}`}>
                          {providerFormProbe.error ? (`${zh.modelsProbeFailed}：${providerFormProbe.error}`) : providerFormProbe.result ? (<>
                              <span className="font-medium">
                                {providerFormProbe.result.ok ? zh.modelsProbeTest : zh.modelsProbeFailed}：{providerFormProbe.result.message}
                              </span>
                              <span className="ml-2 text-muted">
                                {zh.modelsProbeLatency} {providerFormProbe.result.latencyMs} ms
                                {providerFormProbe.result.status !== null ? ` · ${zh.modelsProbeStatus} ${providerFormProbe.result.status}` : ""}
                              </span>
                            </>) : null}
                        </div>)}
                    </div>
                    <label className="flex flex-col gap-1 text-xs text-muted">
                      {zh.modelsHeadersLabel}
                      <TextArea data-testid="provider-form-headers" placeholder={zh.modelsHeadersPlaceholder} value={providerForm.headersText} onChange={(e) => updateProviderForm({ headersText: e.target.value })} fullWidth className="min-h-16 font-mono"/>
                    </label>
                    <div className="flex gap-2">
                      <Button type="button" data-testid="provider-save" isDisabled={busy} onPress={() => void saveProvider()} variant="primary" size="sm">
                        {busy ? zh.modelsSaving : zh.modelsSave}
                      </Button>
                      <Button type="button" data-testid="provider-cancel" onPress={() => setProviderForm(null)} variant="outline" size="sm">
                        {zh.modelsCancel}
                      </Button>
                    </div>
                  </Card>)}

                <div className="flex flex-col gap-2">
                  {activeProviders.length === 0 ? (<div className="rounded-xl border border-dashed border-border px-3 py-6 text-center text-xs text-muted">
                      {zh.modelsEmpty}
                    </div>) : (activeProviders.map(renderProviderCard))}
                </div>

                {otherProviders.length > 0 && (<details data-testid="providers-more" className="rounded-xl border border-border bg-surface p-3">
                    <summary className="cursor-pointer text-xs text-muted">
                      {zh.modelsProviderOtherBuiltins}（{otherProviders.length}）
                    </summary>
                    <div className="mt-2 flex flex-col gap-2">{otherProviders.map(renderProviderCard)}</div>
                  </details>)}
              </SettingsCard>
            </>)}
    </SettingsLayout>);
}

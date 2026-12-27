// models.json store (ADR-011).
// Reads/writes $AGENT_HOME/agent/models.json directly so unknown provider/model fields,
// $schema and non-chat entries (image/classifier) are preserved. Every mutation is
// validated (schema check via the kernel's SDK-backed validator when provided) and written
// atomically (temp file + rename). Secrets stay in the file; callers mask DTOs separately.

import crypto from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ModelCost, ModelInput, ModelProviderInput, ModelUpdateInput } from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";
import { mergeMaskedHeaders } from "./format.js";

export type JsonObject = Record<string, unknown>;

export interface ModelBaseEntry {
  name: string;
  api: string;
  baseUrl: string;
  reasoning: boolean;
  input: ("text" | "image")[];
  contextWindow: number;
  maxTokens: number;
  cost: ModelCost;
}

export interface ConfiguredModelEntry {
  provider: string;
  id: string;
  entry: JsonObject;
}

export interface ModelsFileSnapshot {
  exists: boolean;
  ok: boolean;
  error: string | null;
  /** Raw provider blocks from models.json (may contain secrets; use only server-side or masked). */
  providers: Record<string, JsonObject>;
  /** Chat models explicitly configured in models.json. */
  chatModels: ConfiguredModelEntry[];
}

export interface ModelConfigStoreOptions {
  agentDir: string;
  /** Candidate-content validator (delegates to the SDK via the kernel); returns an error or null. */
  validate?: (content: string) => Promise<string | null>;
}

function isObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function isChatModelEntry(entry: unknown): entry is JsonObject {
  if (!isObject(entry)) return false;
  return entry.type === undefined || entry.type === "chat";
}

function tryParseModels(raw: string): { ok: true; data: JsonObject } | { ok: false; error: string } {
  let text = raw;
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { ok: false, error: `models.json 解析失败：${err instanceof Error ? err.message : String(err)}` };
  }
  if (!isObject(parsed)) return { ok: false, error: "models.json 解析失败：根节点必须是 JSON 对象" };
  if (parsed.providers !== undefined && !isObject(parsed.providers)) {
    return { ok: false, error: "models.json 解析失败：providers 字段必须是对象" };
  }
  return { ok: true, data: parsed };
}

function providerHasEndpoint(entry: JsonObject): boolean {
  return typeof entry.baseUrl === "string" && entry.baseUrl.length > 0 && typeof entry.api === "string" && entry.api.length > 0;
}

function anyModelHasEndpoint(entry: JsonObject): boolean {
  if (!Array.isArray(entry.models)) return false;
  return entry.models.some((m) => isObject(m) && typeof m.baseUrl === "string" && m.baseUrl.length > 0 && typeof m.api === "string" && m.api.length > 0);
}

function applyModelPatch(entry: JsonObject, patch: ModelUpdateInput): void {
  if (patch.name !== undefined) {
    const value = patch.name?.trim() ?? "";
    if (value) entry.name = value;
    else delete entry.name;
  }
  if (patch.api !== undefined) {
    if (patch.api) entry.api = patch.api;
    else delete entry.api;
  }
  if (patch.baseUrl !== undefined) {
    if (patch.baseUrl) entry.baseUrl = patch.baseUrl;
    else delete entry.baseUrl;
  }
  if (patch.reasoning !== undefined) entry.reasoning = patch.reasoning;
  if (patch.input !== undefined) entry.input = [...patch.input];
  if (patch.contextWindow !== undefined) entry.contextWindow = patch.contextWindow;
  if (patch.maxTokens !== undefined) entry.maxTokens = patch.maxTokens;
  if (patch.cost !== undefined) {
    if (patch.cost === null) delete entry.cost;
    else entry.cost = { ...patch.cost };
  }
  if (patch.headers !== undefined) {
    if (patch.headers === null) {
      delete entry.headers;
    } else {
      const merged = mergeMaskedHeaders(patch.headers, entry.headers);
      if (Object.keys(merged).length > 0) entry.headers = merged;
      else delete entry.headers;
    }
  }
}

function applyProviderPatch(entry: JsonObject, input: ModelProviderInput): void {
  if (input.name !== undefined) {
    const value = input.name?.trim() ?? "";
    if (value) entry.name = value;
    else delete entry.name;
  }
  if (input.baseUrl !== undefined) {
    if (input.baseUrl) entry.baseUrl = input.baseUrl;
    else delete entry.baseUrl;
  }
  if (input.api !== undefined) {
    if (input.api) entry.api = input.api;
    else delete entry.api;
  }
  if (input.apiKey !== undefined) {
    const value = input.apiKey?.trim() ?? "";
    if (value) entry.apiKey = value;
    else delete entry.apiKey;
  }
  if (input.headers !== undefined) {
    if (input.headers === null) {
      delete entry.headers;
    } else {
      const merged = mergeMaskedHeaders(input.headers, entry.headers);
      if (Object.keys(merged).length > 0) entry.headers = merged;
      else delete entry.headers;
    }
  }
}

function providerBlock(providers: JsonObject, providerId: string): JsonObject {
  const existing = providers[providerId];
  return isObject(existing) ? existing : {};
}

function modelsArray(providerEntry: JsonObject): unknown[] {
  return Array.isArray(providerEntry.models) ? providerEntry.models : [];
}

function hasChatModel(providerEntry: JsonObject, id: string): boolean {
  return modelsArray(providerEntry).some((m) => isChatModelEntry(m) && m.id === id);
}

export class ModelConfigStore {
  readonly modelsPath: string;
  private readonly agentDir: string;
  private readonly validate?: (content: string) => Promise<string | null>;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: ModelConfigStoreOptions) {
    this.agentDir = options.agentDir;
    this.modelsPath = path.join(options.agentDir, "models.json");
    this.validate = options.validate;
  }

  async readRawText(): Promise<string | null> {
    try {
      return readFileSync(this.modelsPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new RuntimeError("INTERNAL", `读取 models.json 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async snapshot(): Promise<ModelsFileSnapshot> {
    let raw: string | null;
    try {
      raw = await this.readRawText();
    } catch (err) {
      return { exists: true, ok: false, error: err instanceof Error ? err.message : String(err), providers: {}, chatModels: [] };
    }
    if (raw === null) return { exists: false, ok: true, error: null, providers: {}, chatModels: [] };
    const parsed = tryParseModels(raw);
    if (!parsed.ok) return { exists: true, ok: false, error: parsed.error, providers: {}, chatModels: [] };
    const rawProviders = isObject(parsed.data.providers) ? parsed.data.providers : {};
    const providers: Record<string, JsonObject> = {};
    const chatModels: ConfiguredModelEntry[] = [];
    for (const [providerId, block] of Object.entries(rawProviders)) {
      if (!isObject(block)) continue;
      providers[providerId] = block;
      for (const entry of modelsArray(block)) {
        if (isChatModelEntry(entry) && typeof entry.id === "string") {
          chatModels.push({ provider: providerId, id: entry.id, entry });
        }
      }
    }
    return { exists: true, ok: true, error: null, providers, chatModels };
  }

  /** Restores a previously captured raw file text (or removes the file when null). Used for rollback. */
  async restoreRawText(text: string | null): Promise<void> {
    await this.enqueue(async () => {
      if (text === null) {
        rmSync(this.modelsPath, { force: true });
        return;
      }
      this.writeAtomic(text);
    });
  }

  private writeAtomic(content: string): void {
    mkdirSync(this.agentDir, { recursive: true });
    const tmp = path.join(
      this.agentDir,
      `.models.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`,
    );
    try {
      writeFileSync(tmp, content, "utf8");
      renameSync(tmp, this.modelsPath);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw new RuntimeError("INTERNAL", `写入 models.json 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async commit(mutator: (providers: JsonObject) => void): Promise<void> {
    await this.enqueue(async () => {
      const raw = await this.readRawText();
      let data: JsonObject = {};
      if (raw !== null) {
        const parsed = tryParseModels(raw);
        if (!parsed.ok) throw new RuntimeError("INVALID_COMMAND", parsed.error);
        data = structuredClone(parsed.data);
      }
      if (!isObject(data.providers)) data.providers = {};
      const providers = data.providers as JsonObject;
      mutator(providers);
      const content = `${JSON.stringify(data, null, 2)}\n`;
      if (this.validate) {
        const error = await this.validate(content);
        if (error) throw new RuntimeError("INVALID_COMMAND", `模型配置无效：${error}`);
      }
      this.writeAtomic(content);
    });
  }

  async addModel(input: ModelInput, options: { builtinProvider: boolean }): Promise<void> {
    await this.commit((providers) => {
      const existingBlock = providerBlock(providers, input.provider);
      if (hasChatModel(existingBlock, input.id)) {
        throw new RuntimeError("INVALID_COMMAND", `模型已存在：${input.provider}/${input.id}`);
      }
      const nextProvider: JsonObject = structuredClone(existingBlock);
      if (input.providerConfig) applyProviderPatch(nextProvider, input.providerConfig);

      const entry: JsonObject = { id: input.id };
      if (input.name) entry.name = input.name;
      if (input.api) entry.api = input.api;
      if (input.baseUrl) entry.baseUrl = input.baseUrl;
      if (input.reasoning !== undefined) entry.reasoning = input.reasoning;
      if (input.input) entry.input = [...input.input];
      if (input.contextWindow !== undefined) entry.contextWindow = input.contextWindow;
      if (input.maxTokens !== undefined) entry.maxTokens = input.maxTokens;
      if (input.cost) entry.cost = { ...input.cost };
      if (input.headers && Object.keys(input.headers).length > 0) entry.headers = { ...input.headers };

      if (!options.builtinProvider) {
        const effectiveApi = (typeof entry.api === "string" && entry.api) || (typeof nextProvider.api === "string" && nextProvider.api);
        const effectiveBaseUrl =
          (typeof entry.baseUrl === "string" && entry.baseUrl) || (typeof nextProvider.baseUrl === "string" && nextProvider.baseUrl);
        if (!effectiveApi || !effectiveBaseUrl) {
          throw new RuntimeError(
            "INVALID_COMMAND",
            `自定义 Provider "${input.provider}" 需要配置 baseUrl 与 api（可在 Provider 或模型配置中提供）`,
          );
        }
      }

      const nextModels = [...modelsArray(nextProvider), entry];
      nextProvider.models = nextModels;
      providers[input.provider] = nextProvider;
    });
  }

  async updateModel(
    providerId: string,
    modelId: string,
    patch: ModelUpdateInput,
    base: ModelBaseEntry | null,
  ): Promise<void> {
    await this.commit((providers) => {
      const existingBlock = providers[providerId];
      const block: JsonObject = isObject(existingBlock) ? structuredClone(existingBlock) : {};
      const list = [...modelsArray(block)];
      const index = list.findIndex((m) => isChatModelEntry(m) && m.id === modelId);
      if (index >= 0) {
        const entry = structuredClone(list[index] as JsonObject);
        applyModelPatch(entry, patch);
        list[index] = entry;
      } else if (base) {
        // Built-in model without a models.json entry: create an override entry that replaces it,
        // seeding every effective field first so omitted fields keep their built-in defaults.
        const entry: JsonObject = {
          id: modelId,
          name: base.name,
          api: base.api,
          baseUrl: base.baseUrl,
          reasoning: base.reasoning,
          input: [...base.input],
          contextWindow: base.contextWindow,
          maxTokens: base.maxTokens,
          cost: { ...base.cost },
        };
        applyModelPatch(entry, patch);
        list.push(entry);
      } else {
        throw new RuntimeError("NOT_FOUND", `模型不存在：${providerId}/${modelId}`);
      }
      block.models = list;
      providers[providerId] = block;
    });
  }

  async deleteModel(providerId: string, modelId: string, options: { builtinProvider: boolean }): Promise<void> {
    await this.commit((providers) => {
      const existingBlock = providers[providerId];
      const block: JsonObject = isObject(existingBlock) ? structuredClone(existingBlock) : {};
      const list = [...modelsArray(block)];
      const index = list.findIndex((m) => isChatModelEntry(m) && m.id === modelId);
      if (index < 0) throw new RuntimeError("NOT_FOUND", `模型未在 models.json 中配置：${providerId}/${modelId}`);
      list.splice(index, 1);
      if (list.length > 0) block.models = list;
      else delete block.models;

      if (Object.keys(block).length === 0) {
        delete providers[providerId];
        return;
      }
      // A custom provider left without models and without a provider-level endpoint cannot compose.
      if (!options.builtinProvider && !Array.isArray(block.models) && !providerHasEndpoint(block)) {
        delete providers[providerId];
        return;
      }
      providers[providerId] = block;
    });
  }

  async upsertProvider(providerId: string, input: ModelProviderInput, options: { builtin: boolean }): Promise<void> {
    await this.commit((providers) => {
      const existingBlock = providers[providerId];
      const existed = isObject(existingBlock);
      const block: JsonObject = existed ? structuredClone(existingBlock) : {};
      applyProviderPatch(block, input);
      if (Object.keys(block).length === 0) {
        if (!existed) throw new RuntimeError("INVALID_COMMAND", "没有可保存的 Provider 配置");
        delete providers[providerId];
        return;
      }
      if (!options.builtin && !providerHasEndpoint(block) && !anyModelHasEndpoint(block)) {
        throw new RuntimeError("INVALID_COMMAND", `自定义 Provider "${providerId}" 需要配置 baseUrl 与 api`);
      }
      providers[providerId] = block;
    });
  }

  async deleteProvider(providerId: string): Promise<void> {
    await this.commit((providers) => {
      if (!isObject(providers[providerId])) {
        throw new RuntimeError("NOT_FOUND", `Provider 未在 models.json 中配置：${providerId}`);
      }
      delete providers[providerId];
    });
  }
}

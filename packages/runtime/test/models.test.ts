import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  classifyApiKey,
  MASKED_SECRET,
  maskHeaders,
  mergeMaskedHeaders,
  ModelConfigStore,
} from "../src/index.js";
import { createSdkKernel } from "../src/kernel/sdk.js";

const BASE = {
  name: "Base",
  api: "openai-completions",
  baseUrl: "https://builtin.example/v1",
  reasoning: false,
  input: ["text"] as ("text" | "image")[],
  contextWindow: 64000,
  maxTokens: 4096,
  cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
};

describe("model config helpers", () => {
  it("classifies apiKey references like the SDK and masks sensitive header literals", () => {
    expect(classifyApiKey("sk-literal")).toEqual({ apiKeySet: true, apiKeySource: "literal", apiKeyRef: null });
    expect(classifyApiKey("$OPENAI_API_KEY")).toEqual({
      apiKeySet: true,
      apiKeySource: "env",
      apiKeyRef: "$OPENAI_API_KEY",
    });
    expect(classifyApiKey("${MY_KEY}")).toEqual({ apiKeySet: true, apiKeySource: "env", apiKeyRef: "${MY_KEY}" });
    expect(classifyApiKey("!pass show openai")).toEqual({
      apiKeySet: true,
      apiKeySource: "command",
      apiKeyRef: "!pass show openai",
    });
    expect(classifyApiKey("  ")).toEqual({ apiKeySet: false, apiKeySource: null, apiKeyRef: null });
    expect(classifyApiKey(undefined)).toEqual({ apiKeySet: false, apiKeySource: null, apiKeyRef: null });

    const masked = maskHeaders({
      Authorization: "Bearer super-secret",
      "X-Api-Key": "$MY_KEY",
      "X-Token": "!op read token",
      "X-Tenant": "acme",
      "X-Cookie": "sid=abc",
    });
    expect(masked).toEqual({
      Authorization: MASKED_SECRET,
      "X-Api-Key": "$MY_KEY",
      "X-Token": "!op read token",
      "X-Tenant": "acme",
      "X-Cookie": MASKED_SECRET,
    });
    expect(maskHeaders(null)).toEqual({});
  });

  it("keeps stored secrets when a header patch carries the mask sentinel", () => {
    const merged = mergeMaskedHeaders(
      { Authorization: MASKED_SECRET, "X-Api-Key": "new-literal", "X-Tenant": "acme2" },
      { Authorization: "Bearer stored", "X-Api-Key": "old-literal" },
    );
    expect(merged).toEqual({ Authorization: "Bearer stored", "X-Api-Key": "new-literal", "X-Tenant": "acme2" });
  });
});

describe("ModelConfigStore", () => {
  let tmp: string;
  let store: ModelConfigStore;

  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "models-test-"));
    store = new ModelConfigStore({ agentDir: tmp });
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  async function fileJson(): Promise<Record<string, any>> {
    return JSON.parse(readFileSync(store.modelsPath, "utf8")) as Record<string, any>;
  }

  it("adds models with providerConfig, preserves unknown and non-chat fields, rejects duplicates and endpoint-less custom providers", async () => {
    writeFileSync(
      store.modelsPath,
      JSON.stringify(
        {
          $schema: "https://pi.dev/schemas/models.schema.json",
          customTop: { keep: true },
          providers: {
            existing: {
              baseUrl: "https://e.example/v1",
              api: "openai-completions",
              apiKey: "k",
              customProviderField: "keep-me",
              models: [
                { id: "chat-1", name: "Chat 1" },
                { id: "img-1", type: "image", api: "openrouter-images" },
              ],
            },
          },
        },
        null,
        2,
      ),
    );

    await store.addModel(
      {
        provider: "my-gw",
        id: "org/model-a",
        name: "Model A",
        reasoning: true,
        input: ["text", "image"],
        contextWindow: 32000,
        maxTokens: 2048,
        cost: { input: 0.5, output: 1.5, cacheRead: 0.1, cacheWrite: 0 },
        headers: { "X-Tenant": "acme" },
        providerConfig: {
          name: "My Gateway",
          baseUrl: "https://gw.example/v1",
          api: "openai-completions",
          apiKey: "sk-secret",
          headers: { "X-Provider": "p" },
        },
      },
      { builtinProvider: false },
    );
    let data = await fileJson();
    expect(data.$schema).toBe("https://pi.dev/schemas/models.schema.json");
    expect(data.customTop).toEqual({ keep: true });
    expect(data.providers.existing.customProviderField).toBe("keep-me");
    expect(data.providers.existing.models).toHaveLength(2);
    expect(data.providers["my-gw"]).toMatchObject({
      name: "My Gateway",
      baseUrl: "https://gw.example/v1",
      api: "openai-completions",
      apiKey: "sk-secret",
      headers: { "X-Provider": "p" },
    });
    expect(data.providers["my-gw"].models).toEqual([
      {
        id: "org/model-a",
        name: "Model A",
        reasoning: true,
        input: ["text", "image"],
        contextWindow: 32000,
        maxTokens: 2048,
        cost: { input: 0.5, output: 1.5, cacheRead: 0.1, cacheWrite: 0 },
        headers: { "X-Tenant": "acme" },
      },
    ]);

    const snap = await store.snapshot();
    expect(snap.ok).toBe(true);
    expect(snap.chatModels.map((m) => `${m.provider}/${m.id}`)).toEqual(["existing/chat-1", "my-gw/org/model-a"]);

    // Duplicate chat model under the same provider is rejected; a non-chat entry with the same id does not block.
    await expect(
      store.addModel({ provider: "my-gw", id: "org/model-a" }, { builtinProvider: false }),
    ).rejects.toMatchObject({ code: "INVALID_COMMAND" });
    await store.addModel({ provider: "existing", id: "img-1", api: "openai-completions" }, { builtinProvider: true });
    data = await fileJson();
    expect(data.providers.existing.models).toHaveLength(3);

    // Custom provider with neither provider-level nor model-level endpoint is rejected.
    await expect(store.addModel({ provider: "bare", id: "m1" }, { builtinProvider: false })).rejects.toMatchObject({
      code: "INVALID_COMMAND",
    });
    // Model-level endpoint is enough for a custom provider; omit builtinProvider → still treated as custom.
    await store.addModel(
      { provider: "model-level", id: "m1", baseUrl: "https://ml.example/v1", api: "openai-completions" },
      { builtinProvider: false },
    );
    // Built-in providers may add models without a baseUrl/api.
    await store.addModel({ provider: "openai", id: "gpt-custom" }, { builtinProvider: true });
    data = await fileJson();
    expect(data.providers["model-level"].models[0].baseUrl).toBe("https://ml.example/v1");
    expect(data.providers.openai.models[0]).toEqual({ id: "gpt-custom" });
  });

  it("updates configured models, creates builtin overrides from effective fields, and preserves masked headers", async () => {
    await store.addModel(
      {
        provider: "gw",
        id: "m1",
        contextWindow: 8000,
        headers: { Authorization: "Bearer stored-secret", "X-Ok": "1" },
        providerConfig: { baseUrl: "https://gw.example/v1", api: "openai-completions", apiKey: "$GW_KEY" },
      },
      { builtinProvider: false },
    );

    await store.updateModel(
      "gw",
      "m1",
      {
        name: "Renamed",
        contextWindow: 16000,
        reasoning: true,
        input: ["text", "image"],
        headers: { Authorization: MASKED_SECRET, "X-New": "2" },
      },
      null,
    );
    let data = await fileJson();
    expect(data.providers.gw.models[0]).toMatchObject({
      id: "m1",
      name: "Renamed",
      contextWindow: 16000,
      reasoning: true,
      input: ["text", "image"],
      headers: { Authorization: "Bearer stored-secret", "X-New": "2" },
    });
    // Omitting headers keeps them; clearing removes them; cost null removes cost.
    await store.updateModel("gw", "m1", { cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } }, null);
    data = await fileJson();
    expect(data.providers.gw.models[0].cost).toEqual({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4 });
    expect(data.providers.gw.models[0].headers).toBeDefined();
    await store.updateModel("gw", "m1", { headers: null, cost: null, name: null }, null);
    data = await fileJson();
    expect(data.providers.gw.models[0].headers).toBeUndefined();
    expect(data.providers.gw.models[0].cost).toBeUndefined();
    expect(data.providers.gw.models[0].name).toBeUndefined();

    // Built-in model with no models.json entry: update seeds an override from the effective base entry.
    await store.updateModel("openai", "gpt-4o", { name: "My 4o", contextWindow: 200000 }, {
      ...BASE,
      name: "GPT-4o",
      contextWindow: 128000,
      maxTokens: 16384,
      input: ["text", "image"],
      cost: { input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 0 },
    });
    data = await fileJson();
    expect(data.providers.openai.models).toEqual([
      {
        id: "gpt-4o",
        name: "My 4o",
        api: "openai-completions",
        baseUrl: "https://builtin.example/v1",
        reasoning: false,
        input: ["text", "image"],
        contextWindow: 200000,
        maxTokens: 16384,
        cost: { input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 0 },
      },
    ]);

    await expect(store.updateModel("nope", "missing", { name: "x" }, null)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("deletes models with provider cleanup and reverts builtin overrides by removing the entry", async () => {
    // Create provider with endpoint via upsert, then add two models.
    await store.upsertProvider("gw", { baseUrl: "https://gw.example/v1", api: "openai-completions", apiKey: "$KEY" }, { builtin: false });
    await store.addModel({ provider: "gw", id: "m1" }, { builtinProvider: false });
    await store.addModel({ provider: "gw", id: "m2" }, { builtinProvider: false });
    await store.deleteModel("gw", "m1", { builtinProvider: false });
    let data = await fileJson();
    expect(data.providers.gw.models.map((m: any) => m.id)).toEqual(["m2"]);
    await store.deleteModel("gw", "m2", { builtinProvider: false });
    data = await fileJson();
    // Provider-level endpoint still valid with zero models, so the block stays.
    expect(data.providers.gw).toMatchObject({ baseUrl: "https://gw.example/v1", api: "openai-completions" });
    expect(data.providers.gw.models).toBeUndefined();

    // Custom provider defined only by model-level endpoints is removed with its last model.
    await store.addModel(
      { provider: "ml", id: "only", baseUrl: "https://ml.example/v1", api: "openai-completions" },
      { builtinProvider: false },
    );
    await store.deleteModel("ml", "only", { builtinProvider: false });
    data = await fileJson();
    expect(data.providers.ml).toBeUndefined();

    // Builtin override removal drops the provider block when nothing else is configured.
    await store.addModel({ provider: "openai", id: "gpt-custom" }, { builtinProvider: true });
    await store.deleteModel("openai", "gpt-custom", { builtinProvider: true });
    data = await fileJson();
    expect(data.providers.openai).toBeUndefined();

    await expect(store.deleteModel("gw", "missing", { builtinProvider: false })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("upserts and deletes providers, masking-safe header updates, and validates candidate content", async () => {
    await store.upsertProvider(
      "gw",
      {
        name: "GW",
        baseUrl: "https://gw.example/v1",
        api: "openai-completions",
        apiKey: "sk-1",
        headers: { Authorization: "Bearer top-secret", "X-Region": "cn" },
      },
      { builtin: false },
    );
    let data = await fileJson();
    expect(data.providers.gw).toMatchObject({
      name: "GW",
      baseUrl: "https://gw.example/v1",
      api: "openai-completions",
      apiKey: "sk-1",
      headers: { Authorization: "Bearer top-secret", "X-Region": "cn" },
    });

    // Omitted apiKey keeps the stored key; mask sentinel keeps the stored header secret; new key replaces.
    await store.upsertProvider(
      "gw",
      { name: null, apiKey: "sk-2", headers: { Authorization: MASKED_SECRET, "X-Region": "us" } },
      { builtin: false },
    );
    data = await fileJson();
    expect(data.providers.gw.name).toBeUndefined();
    expect(data.providers.gw.apiKey).toBe("sk-2");
    expect(data.providers.gw.headers).toEqual({ Authorization: "Bearer top-secret", "X-Region": "us" });

    // null / empty apiKey clears it; null headers clears headers.
    await store.upsertProvider("gw", { apiKey: null, headers: null }, { builtin: false });
    data = await fileJson();
    expect(data.providers.gw.apiKey).toBeUndefined();
    expect(data.providers.gw.headers).toBeUndefined();
    await store.upsertProvider("gw", { apiKey: "sk-3" }, { builtin: false });
    await store.upsertProvider("gw", { apiKey: "" }, { builtin: false });
    data = await fileJson();
    expect(data.providers.gw.apiKey).toBeUndefined();

    // Builtin providers need no baseUrl/api in their override block.
    await store.upsertProvider("openai", { apiKey: "$OPENAI_API_KEY" }, { builtin: true });
    data = await fileJson();
    expect(data.providers.openai).toEqual({ apiKey: "$OPENAI_API_KEY" });
    // Empty creation is rejected; custom creation requires baseUrl + api.
    await expect(store.upsertProvider("empty", {}, { builtin: false })).rejects.toMatchObject({ code: "INVALID_COMMAND" });
    await expect(store.upsertProvider("custom", { apiKey: "k" }, { builtin: false })).rejects.toMatchObject({
      code: "INVALID_COMMAND",
    });
    // Clearing every key removes the block.
    await store.upsertProvider("openai", { apiKey: null }, { builtin: true });
    data = await fileJson();
    expect(data.providers.openai).toBeUndefined();

    await store.deleteProvider("gw");
    data = await fileJson();
    expect(data.providers.gw).toBeUndefined();
    await expect(store.deleteProvider("gw")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("refuses to mutate invalid JSON and surfaces validator errors with rollback of the file", async () => {
    writeFileSync(store.modelsPath, "{ not json");
    const snap = await store.snapshot();
    expect(snap.ok).toBe(false);
    expect(snap.error).toContain("models.json 解析失败");
    await expect(store.upsertProvider("openai", { apiKey: "k" }, { builtin: true })).rejects.toMatchObject({
      code: "INVALID_COMMAND",
    });
    expect(readFileSync(store.modelsPath, "utf8")).toBe("{ not json");

    rmSync(store.modelsPath, { force: true });
    const validated = new ModelConfigStore({
      agentDir: tmp,
      validate: async () => "Invalid models.json schema: bad",
    });
    await expect(
      validated.upsertProvider("openai", { apiKey: "k" }, { builtin: true }),
    ).rejects.toMatchObject({ code: "INVALID_COMMAND", message: expect.stringContaining("模型配置无效") });
    expect((await store.snapshot()).exists).toBe(false);
  });
});

describe("kernel model refresh", () => {
  let tmp: string;
  let kernel: Awaited<ReturnType<typeof createSdkKernel>> | null = null;

  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "models-kernel-test-"));
  });

  afterEach(async () => {
    await kernel?.dispose();
    kernel = null;
    rmSync(tmp, { recursive: true, force: true });
  });

  it("refreshes the SDK ModelRuntime from models.json, tracks builtin models and falls back the default model", async () => {
    const agentHome = path.join(tmp, "home");
    const workspace = path.join(tmp, "workspace");
    mkdirSync(path.join(agentHome, "agent"), { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const modelsPath = path.join(agentHome, "agent", "models.json");
    writeFileSync(
      modelsPath,
      JSON.stringify({
        providers: {
          mockllm: {
            baseUrl: "http://127.0.0.1:9/v1",
            api: "openai-completions",
            apiKey: "mock-key",
            models: [
              { id: "mock-1", name: "Mock 1" },
              { id: "mock-2", name: "Mock 2" },
            ],
          },
        },
      }),
    );
    kernel = await createSdkKernel({ workspace, agentHome, defaultModel: "mockllm/mock-1" });
    expect(kernel.models.map((m) => `${m.provider}/${m.id}`)).toEqual(["mockllm/mock-1", "mockllm/mock-2"]);
    expect(kernel.defaultModel).toBe("mockllm/mock-1");
    expect(kernel.hasModel("mockllm/mock-2")).toBe(true);
    expect(kernel.isBuiltinProvider("openai")).toBe(true);
    expect(kernel.isBuiltinProvider("mockllm")).toBe(false);
    expect(kernel.isBuiltinModel("openai/gpt-4o")).toBe(true);
    expect(kernel.isBuiltinModel("mockllm/mock-1")).toBe(false);

    const store = new ModelConfigStore({ agentDir: kernel.agentDir, validate: (c) => kernel!.validateModelsJson(c) });
    expect(await kernel.validateModelsJson('{"providers":{}}')).toBeNull();
    const invalid = await kernel.validateModelsJson('{"providers":{"x":{"models":[{"id":"m"}]}}}');
    expect(invalid).toContain('no "api" specified');
    const schemaInvalid = await kernel.validateModelsJson('{"providers":{"x":{"baseUrl":"https://x/v1","apiKey":5}}}');
    expect(schemaInvalid).toContain("Invalid models.json schema");
    expect(schemaInvalid).toContain(path.join(agentHome, "agent", "models.json"));
    expect(schemaInvalid).not.toContain(".models-validate-");

    await store.addModel(
      {
        provider: "mockllm",
        id: "mock-3",
        name: "Mock 3",
        contextWindow: 16000,
        maxTokens: 1024,
      },
      { builtinProvider: false },
    );
    await kernel.refreshModels();
    expect(kernel.models.map((m) => m.id)).toEqual(["mock-1", "mock-2", "mock-3"]);
    const records = kernel.getModelRecords([{ provider: "mockllm", id: "mock-3" }, { provider: "missing", id: "x" }]);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      provider: "mockllm",
      id: "mock-3",
      name: "Mock 3",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:9/v1",
      contextWindow: 16000,
      maxTokens: 1024,
      reasoning: false,
      input: ["text"],
    });
    expect(kernel.getProviderAuth("mockllm")).toEqual({ configured: true, source: "models_json_key" });

    // Removing the preferred default model falls back to the first available model.
    await store.deleteModel("mockllm", "mock-1", { builtinProvider: false });
    await kernel.refreshModels();
    expect(kernel.models.map((m) => m.id)).toEqual(["mock-2", "mock-3"]);
    expect(kernel.defaultModel).toBe("mockllm/mock-2");
    expect(kernel.hasModel("mockllm/mock-1")).toBe(false);

    // A broken models.json surfaces in getModelRuntimeError and empties availability.
    writeFileSync(modelsPath, "{oops");
    await kernel.refreshModels();
    expect(kernel.getModelRuntimeError()).toContain("Failed to parse models.json");
    expect(kernel.models).toEqual([]);
    expect(kernel.defaultModel).toBeNull();

    // Restoring makes models available again.
    rmSync(modelsPath, { force: true });
    await kernel.refreshModels();
    expect(kernel.models).toEqual([]);
    expect(kernel.getModelRuntimeError()).toBeNull();
  });

  it("treats a builtin provider configured in models.json as available and reverts on removal", async () => {
    const agentHome = path.join(tmp, "home");
    const workspace = path.join(tmp, "workspace");
    mkdirSync(path.join(agentHome, "agent"), { recursive: true });
    mkdirSync(workspace, { recursive: true });
    kernel = await createSdkKernel({ workspace, agentHome });
    expect(kernel.models).toEqual([]);
    expect(kernel.defaultModel).toBeNull();
    expect(kernel.isBuiltinModel("openai/gpt-4o")).toBe(true);

    const store = new ModelConfigStore({ agentDir: kernel.agentDir, validate: (c) => kernel!.validateModelsJson(c) });
    await store.upsertProvider("openai", { apiKey: "sk-test", baseUrl: "http://127.0.0.1:9/v1" }, { builtin: true });
    await kernel.refreshModels();
    const hasOpenAi = kernel.models.some((m) => m.provider === "openai");
    // The builtin provider catalog is bundled, so configuring a key makes its models available.
    expect(hasOpenAi).toBe(true);
    expect(kernel.defaultModel).toMatch(/^openai\//);
    expect(kernel.getProviderAuth("openai").configured).toBe(true);

    // Builtin model override: editing creates a models.json entry, deleting reverts to the builtin model.
    const base = kernel.getModelRecords([{ provider: "openai", id: "gpt-4o" }])[0]!;
    expect(base.name).toBe("GPT-4o");
    await store.updateModel("openai", "gpt-4o", { name: "My 4o", contextWindow: 64000 }, base);
    await kernel.refreshModels();
    expect(kernel.getModelRecords([{ provider: "openai", id: "gpt-4o" }])[0]).toMatchObject({
      name: "My 4o",
      contextWindow: 64000,
      api: "openai-responses",
      baseUrl: base.baseUrl,
    });
    await store.deleteModel("openai", "gpt-4o", { builtinProvider: true });
    await kernel.refreshModels();
    expect(kernel.getModelRecords([{ provider: "openai", id: "gpt-4o" }])[0]).toMatchObject({
      name: "GPT-4o",
      contextWindow: 128000,
    });
    expect(kernel.models.some((m) => m.id === "gpt-4o")).toBe(true);

    // Deleting the provider block reverts to the builtin provider (no auth → unavailable).
    await store.deleteProvider("openai");
    await kernel.refreshModels();
    expect(kernel.models).toEqual([]);
    expect(kernel.defaultModel).toBeNull();
    expect(kernel.getProviderAuth("openai").configured).toBe(false);
  });
});

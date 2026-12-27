import http from "node:http";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createRuntime,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  MASKED_SECRET,
  parseModelsResponse,
  probeEndpointFor,
  probeModels,
  resolveConfigValue,
  type AgentService,
} from "../src/index.js";

interface MockProviderRequest {
  url: string;
  headers: http.IncomingHttpHeaders;
}

async function startModelsServer(
  handler: (req: MockProviderRequest, res: http.ServerResponse) => void,
): Promise<{ baseUrl: string; requests: MockProviderRequest[]; close: () => Promise<void> }> {
  const requests: MockProviderRequest[] = [];
  const server = http.createServer((req, res) => {
    const entry = { url: req.url ?? "", headers: req.headers };
    requests.push(entry);
    handler(entry, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

describe("model probe helpers", () => {
  const savedEnv = process.env.PROBE_TEST_KEY;

  afterEach(() => {
    if (savedEnv === undefined) delete process.env.PROBE_TEST_KEY;
    else process.env.PROBE_TEST_KEY = savedEnv;
  });

  it("resolves literal, env and command config values like models.json", () => {
    expect(resolveConfigValue("sk-literal")).toBe("sk-literal");
    process.env.PROBE_TEST_KEY = "env-secret";
    expect(resolveConfigValue("$PROBE_TEST_KEY")).toBe("env-secret");
    expect(resolveConfigValue("Bearer ${PROBE_TEST_KEY}!")).toBe("Bearer env-secret!");
    expect(resolveConfigValue("price $$5")).toBe("price $5");
    delete process.env.PROBE_TEST_KEY;
    expect(resolveConfigValue("$PROBE_TEST_KEY")).toBeUndefined();
    expect(resolveConfigValue("prefix-${PROBE_TEST_KEY}")).toBeUndefined();
    if (process.platform !== "win32") {
      expect(resolveConfigValue("!printf cmd-secret")).toBe("cmd-secret");
      expect(resolveConfigValue("!exit 7")).toBeUndefined();
    }
  });

  it("maps API types to the expected models endpoints", () => {
    expect(probeEndpointFor("https://api.example.com/v1/", "openai-completions")).toEqual({
      url: "https://api.example.com/v1/models",
      style: "openai",
    });
    expect(probeEndpointFor("https://api.anthropic.com", "anthropic-messages")).toEqual({
      url: "https://api.anthropic.com/v1/models",
      style: "anthropic",
    });
    expect(probeEndpointFor("https://api.anthropic.com/v1", "anthropic-messages")).toEqual({
      url: "https://api.anthropic.com/v1/models",
      style: "anthropic",
    });
    expect(probeEndpointFor("https://generativelanguage.googleapis.com/v1beta", "google-generative-ai")).toEqual({
      url: "https://generativelanguage.googleapis.com/v1beta/models",
      style: "google",
    });
    expect(probeEndpointFor("https://bedrock.example", "bedrock-converse-stream")).toMatchObject({
      unsupported: expect.stringContaining("暂不支持"),
    });
  });

  it("parses OpenAI/OpenRouter-style and Google-style model lists with metadata", () => {
    const openrouter = parseModelsResponse("openai", {
      data: [
        {
          id: "acme/model-a",
          name: "Acme Model A",
          context_length: 200000,
          top_provider: { max_completion_tokens: 8192 },
          supported_parameters: ["tools", "reasoning"],
          architecture: { input_modalities: ["text", "image"] },
          pricing: { prompt: "0.000001", completion: "0.000002", input_cache_read: "0.0000005" },
        },
        { id: "plain-model" },
        { id: "acme/model-a", name: "duplicate" },
        { id: "" },
        "string-model",
      ],
    });
    expect(openrouter).toEqual([
      {
        id: "acme/model-a",
        name: "Acme Model A",
        contextWindow: 200000,
        maxTokens: 8192,
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 },
      },
      { id: "plain-model" },
      { id: "string-model" },
    ]);

    const google = parseModelsResponse("google", {
      models: [
        {
          name: "models/gemini-2.5-pro",
          displayName: "Gemini 2.5 Pro",
          inputTokenLimit: 1048576,
          outputTokenLimit: 65536,
        },
        { name: "models/gemini-2.5-flash", inputTokenLimit: 1048576, outputTokenLimit: 65536 },
      ],
    });
    expect(google).toEqual([
      { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", contextWindow: 1048576, maxTokens: 65536 },
      { id: "gemini-2.5-flash", contextWindow: 1048576, maxTokens: 65536 },
    ]);

    expect(parseModelsResponse("openai", {})).toEqual([]);
    expect(parseModelsResponse("openai", null)).toEqual([]);
  });

  it("probes endpoints with the right auth headers and reports HTTP/network failures", async () => {
    const server = await startModelsServer((req, res) => {
      if (req.url === "/v1/models") {
        if (req.headers.authorization === "Bearer good-key") {
          json(res, 200, { data: [{ id: "m1", context_length: 32000, max_completion_tokens: 2048 }] });
        } else {
          json(res, 401, { error: { message: "invalid api key" } });
        }
        return;
      }
      if (req.url === "/ant/v1/models") {
        if (req.headers["x-api-key"] === "ant-key" && req.headers["anthropic-version"]) {
          json(res, 200, { data: [{ id: "claude-x", display_name: "Claude X", max_tokens: 8192 }] });
        } else {
          json(res, 401, { error: { message: "missing anthropic headers" } });
        }
        return;
      }
      json(res, 404, { error: { message: "not found" } });
    });
    try {
      const ok = await probeModels({
        baseUrl: `${server.baseUrl}/v1`,
        api: "openai-completions",
        apiKey: "good-key",
        headers: { "X-Custom": "c1" },
      });
      expect(ok).toMatchObject({
        ok: true,
        status: 200,
        endpoint: `${server.baseUrl}/v1/models`,
        message: "连接成功，发现 1 个模型",
        rawModels: [{ id: "m1", contextWindow: 32000, maxTokens: 2048 }],
      });
      expect(ok.latencyMs).toBeGreaterThanOrEqual(0);
      expect(server.requests.at(-1)?.headers.authorization).toBe("Bearer good-key");
      expect(server.requests.at(-1)?.headers["x-custom"]).toBe("c1");

      const unauthorized = await probeModels({ baseUrl: `${server.baseUrl}/v1`, api: "openai-completions", apiKey: "bad-key" });
      expect(unauthorized).toMatchObject({ ok: false, status: 401, rawModels: [] });
      expect(unauthorized.message).toBe("HTTP 401：invalid api key");
      expect(unauthorized.message).not.toContain("bad-key");

      const anthropicServer = await startModelsServer((req, res) => {
        if (req.headers["x-api-key"] === "ant-key" && req.headers["anthropic-version"]) {
          json(res, 200, { data: [{ id: "claude-x", display_name: "Claude X", max_tokens: 8192 }] });
        } else {
          json(res, 401, { error: { message: "missing anthropic headers" } });
        }
      });
      try {
        const res = await probeModels({ baseUrl: anthropicServer.baseUrl, api: "anthropic-messages", apiKey: "ant-key" });
        expect(res.ok).toBe(true);
        expect(res.endpoint).toBe(`${anthropicServer.baseUrl}/v1/models`);
        expect(res.rawModels).toEqual([{ id: "claude-x", name: "Claude X", maxTokens: 8192 }]);
        expect(anthropicServer.requests[0]?.headers["anthropic-version"]).toBe("2023-06-01");
      } finally {
        await anthropicServer.close();
      }

      const unsupported = await probeModels({ baseUrl: server.baseUrl, api: "bedrock-converse-stream", apiKey: "k" });
      expect(unsupported).toMatchObject({ ok: false, status: null, endpoint: "" });
      expect(unsupported.message).toContain("暂不支持");
    } finally {
      await server.close();
    }

    const dead = await probeModels({ baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "k" });
    expect(dead.ok).toBe(false);
    expect(dead.status).toBeNull();
    expect(dead.message).toContain("连接失败");
  });
});

describe("Runtime.probeModelProvider / resolveModelDefaults", () => {
  let tmp: string;
  let runtime: AgentService | null = null;
  let providerServer: Awaited<ReturnType<typeof startModelsServer>> | null = null;
  const savedEnv = process.env.PROBE_RUNTIME_KEY;

  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "model-probe-test-"));
    mkdirSync(path.join(tmp, "home", "agent"), { recursive: true });
    mkdirSync(path.join(tmp, "workspace"), { recursive: true });
  });

  afterEach(async () => {
    await runtime?.dispose();
    runtime = null;
    await providerServer?.close();
    providerServer = null;
    if (savedEnv === undefined) delete process.env.PROBE_RUNTIME_KEY;
    else process.env.PROBE_RUNTIME_KEY = savedEnv;
    rmSync(tmp, { recursive: true, force: true });
  });

  const open = async (): Promise<AgentService> => {
    const rt = await createRuntime({ workspace: path.join(tmp, "workspace"), agentHome: path.join(tmp, "home") });
    runtime = rt;
    return rt;
  };

  it("probes saved providers with stored credentials, resolves form overrides and enriches context defaults", async () => {
    providerServer = await startModelsServer((req, res) => {
      if (req.url !== "/v1/models") {
        json(res, 404, { error: { message: "not found" } });
        return;
      }
      const auth = req.headers.authorization;
      if (auth === "Bearer saved-secret" || auth === "Bearer env-secret" || auth === "Bearer form-secret") {
        json(res, 200, {
          data: [
            {
              id: "acme/chat-pro",
              context_length: 200000,
              max_completion_tokens: 16000,
              supported_parameters: ["reasoning"],
              input_modalities: ["text", "image"],
              pricing: { prompt: "0.000002", completion: "0.000004" },
            },
            { id: "acme/no-meta" },
          ],
        });
        return;
      }
      json(res, 401, { error: { message: "bad key" } });
    });
    const rt = await open();
    await rt.upsertModelProvider("gw", {
      baseUrl: `${providerServer.baseUrl}/v1`,
      api: "openai-completions",
      apiKey: "saved-secret",
      headers: { "X-Custom": "c1", "X-Secret": "raw-secret" },
    });

    // Saved provider: stored key resolves the endpoint; metadata from upstream wins and is normalized.
    const saved = await rt.probeModelProvider({ provider: "gw" });
    expect(saved).toMatchObject({
      ok: true,
      status: 200,
      endpoint: `${providerServer.baseUrl}/v1/models`,
      message: "连接成功，发现 2 个模型",
    });
    expect(saved.models).toEqual([
      {
        id: "acme/chat-pro",
        contextWindow: 200000,
        maxTokens: 16000,
        contextSource: "provider",
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 2, output: 4, cacheRead: 0, cacheWrite: 0 },
      },
      {
        id: "acme/no-meta",
        contextWindow: DEFAULT_CONTEXT_WINDOW,
        maxTokens: DEFAULT_MAX_TOKENS,
        contextSource: "default",
      },
    ]);
    const lastReq = providerServer.requests.at(-1)!;
    expect(lastReq.headers.authorization).toBe("Bearer saved-secret");
    expect(lastReq.headers["x-custom"]).toBe("c1");
    expect(lastReq.headers["x-secret"]).toBe("raw-secret");

    // Form overrides: env-referenced key, mask sentinel keeps stored secret, explicit header override.
    process.env.PROBE_RUNTIME_KEY = "env-secret";
    const envOverride = await rt.probeModelProvider({ provider: "gw", apiKey: "$PROBE_RUNTIME_KEY", headers: { "X-Secret": MASKED_SECRET } });
    expect(envOverride.ok).toBe(true);
    expect(providerServer.requests.at(-1)?.headers.authorization).toBe("Bearer env-secret");
    expect(providerServer.requests.at(-1)?.headers["x-secret"]).toBe("raw-secret");

    const missingEnv = await rt.probeModelProvider({ provider: "gw", apiKey: "$PROBE_MISSING_KEY" });
    expect(missingEnv).toMatchObject({ ok: false, status: null, models: [] });
    expect(missingEnv.message).toContain("环境变量未设置");

    const wrongKey = await rt.probeModelProvider({ provider: "gw", apiKey: "wrong-secret" });
    expect(wrongKey).toMatchObject({ ok: false, status: 401, models: [] });
    expect(wrongKey.message).toContain("HTTP 401");
    expect(wrongKey.message).not.toContain("wrong-secret");

    // Unsaved provider form values (no stored provider).
    const formProbe = await rt.probeModelProvider({
      baseUrl: `${providerServer.baseUrl}/v1`,
      api: "openai-completions",
      apiKey: "form-secret",
    });
    expect(formProbe.ok).toBe(true);
    expect(formProbe.models).toHaveLength(2);
    expect(providerServer.requests.at(-1)?.headers.authorization).toBe("Bearer form-secret");

    // Missing endpoint values for an unknown provider is an invalid command.
    await expect(rt.probeModelProvider({ provider: "ghost" })).rejects.toMatchObject({ code: "INVALID_COMMAND" });
  });

  it("resolves model context defaults from the SDK catalog and falls back to built-in defaults", async () => {
    const rt = await open();
    const builtin = await rt.resolveModelDefaults({ provider: "openai", id: "gpt-4o" });
    expect(builtin).toMatchObject({ provider: "openai", id: "gpt-4o", source: "catalog" });
    expect(builtin.contextWindow).toBeGreaterThan(0);
    expect(builtin.maxTokens).toBeGreaterThan(0);

    const unknown = await rt.resolveModelDefaults({ provider: "my-gateway", id: "some/model" });
    expect(unknown).toEqual({
      provider: "my-gateway",
      id: "some/model",
      contextWindow: DEFAULT_CONTEXT_WINDOW,
      maxTokens: DEFAULT_MAX_TOKENS,
      source: "default",
    });
  });
});

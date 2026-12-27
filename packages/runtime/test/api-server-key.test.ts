import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRuntime, type AgentService } from "../src/index.js";

describe("API Server access key", () => {
  let tmp: string;
  let runtime: AgentService | null = null;

  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "api-server-key-test-"));
    mkdirSync(path.join(tmp, "home", "agent"), { recursive: true });
    mkdirSync(path.join(tmp, "workspace"), { recursive: true });
  });

  afterEach(async () => {
    await runtime?.dispose();
    runtime = null;
    rmSync(tmp, { recursive: true, force: true });
  });

  const configPath = () => path.join(tmp, "home", "config.json");
  const readConfig = () => JSON.parse(readFileSync(configPath(), "utf8")) as Record<string, unknown>;
  const open = () => createRuntime({ workspace: path.join(tmp, "workspace"), agentHome: path.join(tmp, "home") });

  it("generates, sets, persists and disables apiServerKey in config.json", async () => {
    let rt = await open();
    runtime = rt;
    expect(await rt.getApiServerKey()).toBeNull();
    expect(await rt.getConfig()).not.toHaveProperty("apiServerKey");

    const generated = await rt.updateApiServerKey({ action: "generate" });
    expect(generated.key).toMatch(/^pi_[A-Za-z0-9_-]{32}$/);
    expect(await rt.getApiServerKey()).toBe(generated.key);
    expect(readConfig().apiServerKey).toBe(generated.key);

    // Unrelated settings updates keep the configured key.
    await rt.updateSettings({ defaultModel: null });
    expect(readConfig().apiServerKey).toBe(generated.key);

    // Custom key is trimmed; invalid keys are rejected without changing state or file.
    const set = await rt.updateApiServerKey({ action: "set", key: "  my-custom-key-123  " });
    expect(set.key).toBe("my-custom-key-123");
    expect(await rt.getApiServerKey()).toBe("my-custom-key-123");
    expect(readConfig().apiServerKey).toBe("my-custom-key-123");

    await expect(rt.updateApiServerKey({ action: "set", key: "short" })).rejects.toMatchObject({
      code: "INVALID_COMMAND",
    });
    await expect(rt.updateApiServerKey({ action: "set", key: "has space in key" })).rejects.toMatchObject({
      code: "INVALID_COMMAND",
    });
    expect(await rt.getApiServerKey()).toBe("my-custom-key-123");
    expect(readConfig().apiServerKey).toBe("my-custom-key-123");

    // Disabling clears the key and removes the field from config.json.
    const disabled = await rt.updateApiServerKey({ action: "disable" });
    expect(disabled.key).toBeNull();
    expect(await rt.getApiServerKey()).toBeNull();
    expect("apiServerKey" in readConfig()).toBe(false);

    // A configured key is loaded on the next start.
    await rt.updateApiServerKey({ action: "set", key: "persisted-key-abc" });
    await rt.dispose();
    runtime = null;

    rt = await open();
    runtime = rt;
    expect(await rt.getApiServerKey()).toBe("persisted-key-abc");
    expect(readConfig().apiServerKey).toBe("persisted-key-abc");
  });
});

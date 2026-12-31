import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  adminCredential,
  adminSource,
  isLoopbackHost,
  loadOrCreateLocalAdminKey,
  LOCAL_ADMIN_KEY_FILENAME,
  maskKey,
  ordinaryKey,
  ordinaryKeySource,
  resolveRole,
  settingsView,
  startupIssue,
  tokenEquals,
  type AuthConfig,
} from "../src/auth.js";

const baseConfig = (overrides: Partial<AuthConfig> = {}): AuthConfig => ({
  envToken: "",
  configKey: null,
  adminToken: "",
  localAdminKey: null,
  normalKeys: [],
  isLoopback: true,
  ...overrides,
});

describe("explicit deployment authentication policy (F02)", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "server-auth-test-"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("recognises only loopback listen hosts", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("LOCALHOST")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("::")).toBe(false);
    expect(isLoopbackHost("192.168.1.10")).toBe(false);
    expect(isLoopbackHost("example.com")).toBe(false);
  });

  it("keeps ordinary credentials in the normal role and never promotes them", () => {
    const cfg = baseConfig({
      envToken: "",
      configKey: "config-key-123456",
      adminToken: "admin-token-1234567890",
      localAdminKey: null,
      normalKeys: ["normal-ak-1234"],
      isLoopback: false,
    });
    expect(resolveRole("admin-token-1234567890", cfg)).toBe("admin");
    expect(resolveRole("config-key-123456", cfg)).toBe("normal");
    expect(resolveRole("normal-ak-1234", cfg)).toBe("normal");
    expect(resolveRole("wrong", cfg)).toBeNull();
    expect(resolveRole("", cfg)).toBeNull();
  });

  it("gives AGENT_TOKEN precedence over, and ignores, the config key", () => {
    const cfg = baseConfig({ envToken: "env-token-12345678", configKey: "config-key-123456" });
    expect(ordinaryKey(cfg)).toBe("env-token-12345678");
    expect(ordinaryKeySource(cfg)).toBe("env");
    expect(resolveRole("env-token-12345678", cfg)).toBe("normal");
    expect(resolveRole("config-key-123456", cfg)).toBeNull();
    const view = settingsView(cfg);
    expect(view.keySource).toBe("env");
    expect(view.envOverride).toBe(true);
    expect(view.keyPreview).toBe("env-••••5678");

    const configOnly = baseConfig({ configKey: "config-key-123456" });
    expect(ordinaryKeySource(configOnly)).toBe("config");
    expect(resolveRole("config-key-123456", configOnly)).toBe("normal");
    expect(resolveRole("env-token-12345678", configOnly)).toBeNull();
    expect(settingsView(configOnly).envOverride).toBe(false);
  });

  it("disables management on non-loopback listeners unless AGENT_ADMIN_TOKEN is explicit", () => {
    const remoteTokenOnly = baseConfig({ envToken: "env-token-12345678", isLoopback: false });
    expect(resolveRole("env-token-12345678", remoteTokenOnly)).toBe("normal");
    expect(adminCredential(remoteTokenOnly)).toBe("");
    expect(adminSource(remoteTokenOnly)).toBeNull();
    expect(settingsView(remoteTokenOnly).adminSource).toBeNull();
    // A leftover local bootstrap key file must never be honoured off-loopback.
    const leftover = baseConfig({ localAdminKey: "ak_admin_local_key_123456", isLoopback: false });
    expect(adminCredential(leftover)).toBe("");
    expect(resolveRole("ak_admin_local_key_123456", leftover)).toBeNull();
  });

  it("accepts the local bootstrap key as admin only on loopback, and env admin takes precedence", () => {
    const local = baseConfig({ localAdminKey: "ak_admin_local_key_123456" });
    expect(resolveRole("ak_admin_local_key_123456", local)).toBe("admin");
    expect(adminSource(local)).toBe("local");
    expect(settingsView(local).adminSource).toBe("local");

    const envWins = baseConfig({ adminToken: "env-admin-token-123456", localAdminKey: "ak_admin_local_key_123456" });
    expect(resolveRole("env-admin-token-123456", envWins)).toBe("admin");
    expect(resolveRole("ak_admin_local_key_123456", envWins)).toBeNull();
    expect(adminSource(envWins)).toBe("env");
  });

  it("redacts previews and never returns full credentials in settings", () => {
    const admin = "ak_admin_super_secret_value_123456";
    const ordinary = "ordinary_secret_value_123456";
    const view = settingsView(baseConfig({ envToken: ordinary, adminToken: admin }));
    expect(view.authEnabled).toBe(true);
    expect(view.keyPreview).toBe(maskKey(ordinary));
    expect(view.adminPreview).toBe(maskKey(admin));
    expect(JSON.stringify(view)).not.toContain(admin);
    expect(JSON.stringify(view)).not.toContain(ordinary);
    expect(view.adminPreview).not.toBe(admin);
    expect(maskKey("short")).toBe("••••");
    expect(maskKey("exactly-16-chars")).toBe("exac••••hars");
    expect(tokenEquals("abc", "abc")).toBe(true);
    expect(tokenEquals("abc", "abd")).toBe(false);
  });

  it("removing the config key (disable) keeps auth enforced by the remaining credentials", () => {
    const afterDisable = baseConfig({
      envToken: "",
      configKey: null,
      adminToken: "admin-token-1234567890",
      isLoopback: false,
    });
    expect(resolveRole("old-config-key-123", afterDisable)).toBeNull();
    expect(resolveRole("admin-token-1234567890", afterDisable)).toBe("admin");
    const view = settingsView(afterDisable);
    expect(view.authEnabled).toBe(true);
    expect(view.keySource).toBeNull();
    expect(view.keyPreview).toBeNull();
    expect(view.adminSource).toBe("env");

    // Loopback after disable: the bootstrap admin key still gates access; no anonymous access.
    const loopback = baseConfig({ localAdminKey: "ak_admin_local_key_123456" });
    expect(resolveRole("", loopback)).toBeNull();
    expect(resolveRole("old-config-key-123", loopback)).toBeNull();
    expect(resolveRole("ak_admin_local_key_123456", loopback)).toBe("admin");
  });

  it("refuses non-loopback startup without any explicit credential, with a secret-free message", () => {
    const host = "0.0.0.0";
    const issue = startupIssue(baseConfig({ isLoopback: false }), host);
    expect(issue).toBeTruthy();
    expect(issue).toContain(host);
    expect(issue).toContain("AGENT_ADMIN_TOKEN");
    expect(issue).toContain("AGENT_TOKEN");
    expect(issue).toContain("127.0.0.1");

    expect(startupIssue(baseConfig({ isLoopback: false, envToken: "t".repeat(20) }), host)).toBeNull();
    expect(startupIssue(baseConfig({ isLoopback: false, adminToken: "a".repeat(20) }), host)).toBeNull();
    expect(startupIssue(baseConfig({ isLoopback: false, configKey: "c".repeat(20) }), host)).toBeNull();
    expect(startupIssue(baseConfig({ isLoopback: false, localAdminKey: "ak_admin_local_key_123456" }), host)).toBeTruthy();
    // Loopback never fails startup; the bootstrap key covers the empty-config first start.
    expect(startupIssue(baseConfig({ isLoopback: true }), "127.0.0.1")).toBeNull();
  });

  it("creates a 0600 local admin key once, reuses it, and rotates only after deletion", async () => {
    const home = path.join(tmp, "home");
    const first = await loadOrCreateLocalAdminKey(home);
    expect(first.created).toBe(true);
    expect(first.key).toMatch(/^ak_admin_[A-Za-z0-9_-]{20,}$/);
    expect(first.filePath).toBe(path.join(home, LOCAL_ADMIN_KEY_FILENAME));
    expect(existsSync(first.filePath)).toBe(true);
    const stored = JSON.parse(readFileSync(first.filePath, "utf8")) as { key: string; version: number };
    expect(stored.key).toBe(first.key);
    expect(stored.version).toBe(1);
    if (process.platform !== "win32") {
      expect(statSync(first.filePath).mode & 0o777).toBe(0o600);
    }

    const second = await loadOrCreateLocalAdminKey(home);
    expect(second).toEqual({ key: first.key, created: false, filePath: first.filePath });

    rmSync(first.filePath);
    const rotated = await loadOrCreateLocalAdminKey(home);
    expect(rotated.created).toBe(true);
    expect(rotated.key).not.toBe(first.key);
  });

  it("fails with a recovery hint on a corrupt local admin key file instead of rotating it", async () => {
    const home = path.join(tmp, "home");
    await loadOrCreateLocalAdminKey(home);
    const filePath = path.join(home, LOCAL_ADMIN_KEY_FILENAME);
    writeFileSync(filePath, "{not-json-secret-garbage", "utf8");
    await expect(loadOrCreateLocalAdminKey(home)).rejects.toThrow(/本地管理员密钥文件无效/);
    await expect(loadOrCreateLocalAdminKey(home)).rejects.toThrow(filePath);
    // The corrupt file is left untouched for inspection.
    expect(readFileSync(filePath, "utf8")).toBe("{not-json-secret-garbage");
  });
});

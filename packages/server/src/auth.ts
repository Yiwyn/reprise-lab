// Explicit deployment authentication policy (M7 F02).
//
// Two credential classes — ordinary credentials are never promoted to admin:
//  - Ordinary access keys grant the "normal" role (chat, sessions, /v1):
//      * AGENT_TOKEN env var (restart required). When set it takes precedence over, and
//        ignores, the page-managed config.json apiServerKey.
//      * config.json apiServerKey (set/generated/removed from the API Server settings page; hot).
//      * normal AKs from $AGENT_HOME/access-keys.json (managed on the settings page; hot).
//  - Admin credential grants the "admin" role (management APIs):
//      * AGENT_ADMIN_TOKEN env var (server-side only, restart required), or
//      * the loopback-only bootstrap key in $AGENT_HOME/local-admin-key.json. It is generated on
//        first start when listening on loopback and AGENT_ADMIN_TOKEN is unset; non-loopback
//        listeners never generate or read it.
//
// Non-loopback listeners must be started with at least one explicit credential, otherwise startup
// is refused with a message that never contains secret values.
import crypto from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export type AccessRole = "admin" | "normal";
export type AdminSource = "env" | "local";
export type KeySource = "env" | "config";

export interface AuthConfig {
  /** AGENT_TOKEN env var (ordinary access key, takes precedence over configKey). */
  envToken: string;
  /** config.json apiServerKey (ordinary access key). */
  configKey: string | null;
  /** AGENT_ADMIN_TOKEN env var (admin credential, restart required). */
  adminToken: string;
  /** Loopback bootstrap key from local-admin-key.json; ignored unless isLoopback. */
  localAdminKey: string | null;
  /** Normal AKs from access-keys.json. */
  normalKeys: string[];
  isLoopback: boolean;
}

export const LOCAL_ADMIN_KEY_FILENAME = "local-admin-key.json";
const LOCAL_ADMIN_KEY_MIN_LENGTH = 16;

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

/** Constant-time token comparison (hash first so lengths do not leak). */
export function tokenEquals(provided: string, expected: string): boolean {
  const a = crypto.createHash("sha256").update(provided).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

/** Never reveal the full key: only 4 leading/trailing chars for long keys. */
export function maskKey(key: string): string {
  if (key.length >= 16) return `${key.slice(0, 4)}••••${key.slice(-4)}`;
  return "••••";
}

/** The admin credential in effect for this process, or "" when management is disabled. */
export function adminCredential(cfg: AuthConfig): string {
  if (cfg.adminToken) return cfg.adminToken;
  return cfg.isLoopback ? (cfg.localAdminKey ?? "") : "";
}

export function adminSource(cfg: AuthConfig): AdminSource | null {
  if (cfg.adminToken) return "env";
  if (cfg.isLoopback && cfg.localAdminKey) return "local";
  return null;
}

/** Ordinary access key in effect: AGENT_TOKEN env overrides (and ignores) config.json apiServerKey. */
export function ordinaryKey(cfg: AuthConfig): string {
  return cfg.envToken || cfg.configKey || "";
}

export function ordinaryKeySource(cfg: AuthConfig): KeySource | null {
  if (cfg.envToken) return "env";
  if (cfg.configKey) return "config";
  return null;
}

export function resolveRole(token: string, cfg: AuthConfig): AccessRole | null {
  if (!token) return null;
  const admin = adminCredential(cfg);
  if (admin && tokenEquals(token, admin)) return "admin";
  const ordinary = ordinaryKey(cfg);
  if (ordinary && tokenEquals(token, ordinary)) return "normal";
  if (cfg.normalKeys.some((key) => tokenEquals(token, key))) return "normal";
  return null;
}

export function hasAnyCredential(cfg: AuthConfig): boolean {
  return Boolean(adminCredential(cfg) || ordinaryKey(cfg) || cfg.normalKeys.length > 0);
}

/**
 * Startup guard: a non-loopback listener must have an explicit credential. Loopback never fails
 * here (the local bootstrap key covers the empty-config first start). The message is secret-free.
 */
export function startupIssue(cfg: AuthConfig, host: string): string | null {
  if (cfg.isLoopback) return null;
  if (hasAnyCredential(cfg)) return null;
  return (
    `拒绝启动：HOST=${host} 为非本机监听，但未配置任何访问凭据。` +
    "请设置 AGENT_ADMIN_TOKEN（管理员凭据）和/或 AGENT_TOKEN（普通访问密钥）后重启；" +
    "仅本机使用请将 HOST 设为 127.0.0.1。"
  );
}

export interface AuthSettingsView {
  authEnabled: boolean;
  keySource: KeySource | null;
  envOverride: boolean;
  keyPreview: string | null;
  adminSource: AdminSource | null;
  adminPreview: string | null;
}

/** Redacted view for GET /api/api-server: only sources and masked previews, never full keys. */
export function settingsView(cfg: AuthConfig): AuthSettingsView {
  const ordinary = ordinaryKey(cfg);
  const admin = adminCredential(cfg);
  return {
    authEnabled: true,
    keySource: ordinaryKeySource(cfg),
    envOverride: Boolean(cfg.envToken),
    keyPreview: ordinary ? maskKey(ordinary) : null,
    adminSource: adminSource(cfg),
    adminPreview: admin ? maskKey(admin) : null,
  };
}

export interface LocalAdminKeyResult {
  key: string;
  created: boolean;
  filePath: string;
}

function parseLocalAdminKey(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as { key?: unknown };
    if (typeof parsed?.key !== "string") return null;
    const key = parsed.key.trim();
    return key.length >= LOCAL_ADMIN_KEY_MIN_LENGTH ? key : null;
  } catch {
    return null;
  }
}

/**
 * Loopback bootstrap: ensure a random local admin key exists in $AGENT_HOME/local-admin-key.json
 * (mode 0600). A corrupt/unreadable file fails startup with a recovery hint instead of silently
 * rotating the credential; deleting the file and restarting is the documented rotation path.
 */
export async function loadOrCreateLocalAdminKey(agentHome: string): Promise<LocalAdminKeyResult> {
  const dir = path.resolve(agentHome);
  const filePath = path.join(dir, LOCAL_ADMIN_KEY_FILENAME);
  const invalidMessage = `本地管理员密钥文件无效：${filePath}。请修复该文件，或删除它后重启以重新生成（会轮换本机管理员密钥）。`;

  const readExisting = async (): Promise<string | null> => {
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new Error(`无法读取本地管理员密钥文件：${filePath}。请检查文件权限，或删除该文件后重启重新生成。`);
    }
    const key = parseLocalAdminKey(raw);
    if (!key) throw new Error(invalidMessage);
    return key;
  };

  const existing = await readExisting();
  if (existing) return { key: existing, created: false, filePath };

  const key = `ak_admin_${crypto.randomBytes(24).toString("base64url")}`;
  const payload = `${JSON.stringify({ version: 1, key, createdAt: new Date().toISOString() }, null, 2)}\n`;
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(filePath, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await chmod(filePath, 0o600).catch(() => {});
    return { key, created: true, filePath };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      // Another process created it concurrently: adopt the key on disk.
      const raced = await readExisting();
      if (raced) return { key: raced, created: false, filePath };
    }
    throw new Error(`无法写入本地管理员密钥文件：${filePath}。请检查目录权限后重启。`);
  }
}

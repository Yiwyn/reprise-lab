import os from "node:os";
import path from "node:path";
import { applyDotenvFiles } from "@reprise-lab/runtime";
import { buildApp } from "./app.js";

process.env.PI_OFFLINE ??= "1";

function numberFromEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

async function main(): Promise<void> {
  const agentHome = process.env.AGENT_HOME || path.join(os.homedir(), ".reprise-lab");
  const workspace = process.env.AGENT_WORKSPACE || process.cwd();
  // ADR-019: load secrets from $AGENT_HOME/.env then $AGENT_WORKSPACE/.env (later file wins; real
  // environment variables always win). Loaded before the other env vars below are read.
  const dotenv = applyDotenvFiles([path.join(agentHome, ".env"), path.join(workspace, ".env")]);
  if (dotenv.loadedFiles.length > 0) {
    const kept = dotenv.skippedKeys.length > 0 ? `, ${dotenv.skippedKeys.length} kept from environment` : "";
    console.log(`[reprise-lab] loaded .env: ${dotenv.loadedFiles.join(", ")} (${dotenv.appliedKeys.length} vars${kept})`);
  }
  for (const error of dotenv.errors) console.warn(`[reprise-lab] .env warning: ${error}`);

  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || "127.0.0.1";
  const agentToken = (process.env.AGENT_TOKEN || "").trim();
  // Explicit admin credential (F02): server-side env only, restart required. Ordinary access keys
  // (AGENT_TOKEN / config.json apiServerKey / normal AKs) are never promoted to admin.
  const agentAdminToken = (process.env.AGENT_ADMIN_TOKEN || "").trim();
  // AGENT_DEFAULT_MODEL overrides config.json; runtime itself reads config.json for
  // defaultModel and permissions (and persists updates back to it).
  const defaultModel = process.env.AGENT_DEFAULT_MODEL || undefined;

  const { app, startupNotices } = await buildApp({
    runtimeOptions: {
      workspace,
      agentHome,
      ...(defaultModel ? { defaultModel } : {}),
      permissionTimeoutMs: numberFromEnv("AGENT_PERMISSION_TIMEOUT_MS"),
      m8Isolation: process.env.REPRISE_M8_ISOLATION === "1",
      ...(process.env.REPRISE_M8_DATASETS_DIR ? { m8DatasetsDir: process.env.REPRISE_M8_DATASETS_DIR } : {}),
      ringSize: numberFromEnv("AGENT_RING_SIZE"),
    },
    agentToken,
    agentAdminToken,
    host,
    logger: { level: process.env.LOG_LEVEL ?? "info" },
  });
  for (const notice of startupNotices) console.log(notice);

  await app.listen({ port, host });
  console.log(`[reprise-lab] listening on http://${host}:${port}`);
  console.log(`[reprise-lab] workspace=${path.resolve(workspace)}  home=${path.resolve(agentHome)}`);

  const shutdown = async (signal: string) => {
    console.log(`[reprise-lab] ${signal} received, shutting down`);
    try {
      await app.close();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[reprise-lab] failed to start:", err);
  process.exit(1);
});

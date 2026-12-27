import os from "node:os";
import path from "node:path";
import { buildApp } from "./app.js";

process.env.PI_OFFLINE ??= "1";

function numberFromEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

async function main(): Promise<void> {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || "127.0.0.1";
  const agentHome = process.env.AGENT_HOME || path.join(os.homedir(), ".pi-web");
  const workspace = process.env.AGENT_WORKSPACE || process.cwd();
  const agentToken = (process.env.AGENT_TOKEN || "").trim();
  // AGENT_DEFAULT_MODEL overrides config.json; runtime itself reads config.json for
  // defaultModel and permissions (and persists updates back to it).
  const defaultModel = process.env.AGENT_DEFAULT_MODEL || undefined;

  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && !agentToken) {
    console.warn("[reprise-lab] HOST is not loopback but AGENT_TOKEN is empty — refusing to expose without a token is recommended.");
  }

  const { app } = await buildApp({
    runtimeOptions: {
      workspace,
      agentHome,
      ...(defaultModel ? { defaultModel } : {}),
      permissionTimeoutMs: numberFromEnv("AGENT_PERMISSION_TIMEOUT_MS"),
      ringSize: numberFromEnv("AGENT_RING_SIZE"),
    },
    agentToken,
    logger: { level: process.env.LOG_LEVEL ?? "info" },
  });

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

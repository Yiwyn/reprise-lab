// Local demo server for browser verification: local mock LLM + built server, temp data dirs.
// Usage: node e2e/demo.mjs   (DEMO_PORT=3000 by default)
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { startMockLLM } from "./mock-llm.mjs";
import { startMockMcpHttp } from "./mock-mcp-http.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const port = Number(process.env.DEMO_PORT ?? 3000);
const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "reprise-lab-demo-"));
const agentHome = path.join(tmpRoot, "agent-home");
const workspace = path.join(tmpRoot, "workspace");
// Project-level skills live under $AGENT_HOME/workspaces/<workspaceId>/skills (not in the workspace).
const workspaceId = `w_${crypto.createHash("sha256").update(path.resolve(workspace)).digest("hex").slice(0, 8)}`;
const projectSkillsDir = path.join(agentHome, "workspaces", workspaceId, "skills");

const llm = await startMockLLM();
const mcpHttp = await startMockMcpHttp();
await mkdir(path.join(agentHome, "agent"), { recursive: true });
await mkdir(workspace, { recursive: true });
await mkdir(path.join(projectSkillsDir, "demo-skill"), { recursive: true });
await writeFile(
  path.join(projectSkillsDir, "demo-skill", "SKILL.md"),
  "---\nname: demo-skill\ndescription: Demo skill used for local browser verification.\n---\n\n# Demo skill\n",
);
await writeFile(
  path.join(agentHome, "agent", "models.json"),
  JSON.stringify(
    {
      providers: {
        mockllm: {
          baseUrl: llm.baseUrl,
          api: "openai-completions",
          apiKey: "mock-key",
          models: [
            { id: "mock-1", name: "Mock 1", reasoning: true, input: ["text", "image"], contextWindow: 128000, maxTokens: 4096 },
            { id: "mock-2", name: "Mock 2", reasoning: true, input: ["text", "image"], contextWindow: 64000, maxTokens: 4096 },
          ],
        },
      },
    },
    null,
    2,
  ),
);
await writeFile(
  path.join(agentHome, "agent", "settings.json"),
  JSON.stringify({ compaction: { keepRecentTokens: 0 }, retry: { enabled: false } }, null, 2),
);
await writeFile(
  path.join(agentHome, "agent", "mcp.json"),
  JSON.stringify(
    {
      mcpServers: {
        mock: { command: process.execPath, args: [path.join(here, "mock-mcp-server.mjs")] },
        mcphttp: {
          type: "http",
          url: `${mcpHttp.url}?tag=\${DEMO_MCP_TAG}`,
          headers: { "X-Demo-Static": "static-${DEMO_MCP_TAG}" },
          forwardHeaders: ["X-Tenant-Id"],
          headersFromRequest: { "X-Demo-Auth": "x-corp-token" },
        },
      },
    },
    null,
    2,
  ),
);

const now = Date.now();
const demoSettingsDir = path.join(agentHome, "evals", "suites");
await mkdir(demoSettingsDir, { recursive: true });
// Demo scenario (ADR-010): bundles model, MCP subset, skills, permission overlay and rules.
const demoScenarioId = "crm-demo";
await mkdir(path.join(agentHome, "scenarios", demoScenarioId, "skills", "crm-demo-skill"), { recursive: true });
await writeFile(
  path.join(agentHome, "scenarios", demoScenarioId, "skills", "crm-demo-skill", "SKILL.md"),
  "---\nname: crm-demo-skill\ndescription: Scenario-specific demo skill (CRM).\n---\n\n# CRM demo skill\n\nReply with CRM-DEMO-SKILL when invoked.\n",
);
await writeFile(
  path.join(agentHome, "scenarios", demoScenarioId, "scenario.json"),
  JSON.stringify(
    {
      id: demoScenarioId,
      name: "CRM 演示场景",
      description: "仅使用 HTTP MCP（mcphttp），自动允许 mcp__mcphttp__*、禁止 bash，并追加场景规则",
      model: "mockllm/mock-2",
      mcpServers: ["mcphttp"],
      skills: ["demo-skill", "crm-demo-skill"],
      permissions: { allow: ["mcp__mcphttp__*"], deny: ["bash"] },
      systemPrompt: "你正在 CRM 演示场景中工作。",
      createdAt: now,
      updatedAt: now,
    },
    null,
    2,
  ),
);
await writeFile(
  path.join(demoSettingsDir, "demo.json"),
  JSON.stringify(
    {
      id: "demo",
      name: "演示任务集",
      description: "本地演示用黄金任务集（普通对话 + 技能调用）",
      passThreshold: 1,
      tasks: [
        { id: "hello", name: "普通对话", prompt: "hello evals", checks: [{ type: "contains", value: "MOCK-REPLY:" }] },
        { id: "skill", name: "调用技能", skill: "demo-skill", prompt: "say hello", checks: [{ type: "contains", value: "MOCK-REPLY:" }] },
      ],
      createdAt: now,
      updatedAt: now,
    },
    null,
    2,
  ),
);
await writeFile(
  path.join(demoSettingsDir, "demo-prompt.json"),
  JSON.stringify(
    {
      id: "demo-prompt",
      name: "演示提示词任务集",
      description: "用于演示提示词候选的隔离评测与晋升",
      passThreshold: 1,
      tasks: [
        {
          id: "prompt-answer",
          name: "提示词回答",
          prompt: "PROMPT_EVAL_QUESTION 请回答",
          checks: [{ type: "contains", value: "PROMPT-GOOD" }],
        },
      ],
      createdAt: now,
      updatedAt: now,
    },
    null,
    2,
  ),
);

// Explicit demo credentials (F02): a generated admin credential for this demo process only.
// Enter it on the login screen (TokenGate); DEMO_ADMIN_TOKEN can override it.
const demoAdminToken = process.env.DEMO_ADMIN_TOKEN ?? `ak_admin_demo_${crypto.randomBytes(12).toString("hex")}`;
const child = spawn(process.execPath, [path.join(root, "packages/server/dist/index.js")], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(port),
    HOST: "127.0.0.1",
    AGENT_HOME: agentHome,
    AGENT_WORKSPACE: workspace,
    AGENT_DEFAULT_MODEL: "mockllm/mock-1",
    LOG_LEVEL: "warn",
    PI_OFFLINE: "1",
    DEMO_MCP_TAG: "demo",
    AGENT_ADMIN_TOKEN: demoAdminToken,
    AGENT_TOKEN: "",
    ...(process.env.DEMO_TOKEN ? { AGENT_TOKEN: process.env.DEMO_TOKEN } : {}),
  },
  stdio: "inherit",
});

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  try {
    child.kill("SIGTERM");
  } catch {
    // ignore
  }
  await llm.close().catch(() => {});
  await mcpHttp.close().catch(() => {});
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
child.on("exit", () => void shutdown());
console.log(`[demo] mock LLM at ${llm.baseUrl}; workspace=${workspace}; agentHome=${agentHome}`);
console.log(`[demo] generated admin credential for this demo (login AK): ${demoAdminToken}`);

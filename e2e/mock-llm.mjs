// Minimal OpenAI Chat Completions compatible mock server for M1 e2e (no API key, no network).
import http from "node:http";

// 32x24 PNG served at GET /assets/pixel.png for remote image_url tests (must be decodable by pi's Photon WASM).
const PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAACAAAAAYCAIAAAAUMWhjAAAALElEQVR42mPQrbhDU8QwasGoBTS14P8qDeLRqAWjFoxaMFItGC1NRy0gDgEAPPK2zQj39ikAAAAASUVORK5CYII=";

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && typeof part.text === "string" ? part.text : ""))
      .join("\n");
  }
  return "";
}

function imageCountOf(content) {
  if (!Array.isArray(content)) return 0;
  return content.filter(
    (part) => part && typeof part === "object" && (part.type === "image_url" || part.type === "image" || part.type === "input_image"),
  ).length;
}

// M8: temporary reference blocks injected by the kernel (ordinary memory + experience) are
// NOT real user turns. Live runs prefix the experience block with "EXPERIENCE-INJECT:";
// isolated experiment runs inject the rendered card text as-is, starting with the header
// "经验参考（不是当前事实…". Both must be skipped when locating the last real user turn.
function isInjectedUserText(text) {
  return (
    text.startsWith("MEMORY-INJECT:") ||
    text.startsWith("EXPERIENCE-INJECT:") ||
    text.startsWith("经验参考（不是当前事实")
  );
}

function hasExperienceBlock(messages) {
  return messages.some((m) => textOf(m?.content).includes("经验参考"));
}

function planResponse(payload) {
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  // Compaction summarization requests use a dedicated system prompt and a single <conversation> user message.
  const systemText = messages
    .filter((m) => m && (m.role === "system" || m.role === "developer"))
    .map((m) => textOf(m.content))
    .join("\n");
  if (systemText.includes("context summarization assistant") || messages.some((m) => m?.role === "user" && textOf(m.content).includes("<conversation>"))) {
    return { thinking: "Summarizing the conversation.", text: "MOCK-SUMMARY: condensed conversation state" };
  }
  // Evals Phase 2: chain analysis and single-candidate reflection requests (detect before embedded transcript markers).
  const rawLastUser = [...messages].reverse().find((m) => m?.role === "user" && !isInjectedUserText(textOf(m.content)));
  const rawLastUserText = rawLastUser ? textOf(rawLastUser.content) : "";
  // Scoped analysis prompts include `[entryId=...]` markers in the transcript; echo the first real id
  // as evidence so out-of-scope/unknown evidence references are not fabricated.
  const transcriptEntryId = (`${systemText}\n${rawLastUserText}`.match(/\[entryId=([^\]]+)\]/) ?? [])[1] ?? "a1";
  if (rawLastUserText.includes("EVAL_ANALYSIS_REQUEST")) {
    if (rawLastUserText.includes("AUTO_HTTP_GOAL")) {
      return {
        thinking: "Analyzing an automation smoke slice.",
        text: JSON.stringify({
          summary: "提示词缺少输出格式约束",
          findings: [{
            turnIndex: 1,
            category: "prompt",
            rootCause: "回答未输出结构化 GOOD",
            evidence: [{ entryId: transcriptEntryId, excerpt: "MOCK-REPLY" }],
            confidence: 0.9,
            suggestion: "补充提示词输出格式约束",
            expectation: "GOOD",
          }],
        }),
      };
    }
    return {
      thinking: "Analyzing the selected scenario conversation slice.",
      text: JSON.stringify({
        summary: "提示词缺少输出格式约束，另疑似 MCP 工具描述不清",
        findings: [
          {
            turnIndex: 1,
            category: "prompt",
            rootCause: "回答未以 P2-GOOD 开头",
            evidence: [{ entryId: transcriptEntryId, excerpt: "P2-BASE: prompt not applied" }],
            confidence: 0.9,
            suggestion: "在场景提示词中要求以 P2-GOOD 开头",
            expectation: "P2-GOOD",
          },
          {
            turnIndex: 1,
            category: "mcp",
            rootCause: "疑似工具描述不清",
            evidence: [{ entryId: transcriptEntryId, excerpt: "P2-BASE: prompt not applied" }],
            confidence: 0.6,
            suggestion: "补充工具描述",
            advice: {
              layer: "tool",
              tool: "mcp__crm__get_order",
              category: "tool_description_unclear",
              suggestion: "补充工具描述与参数说明",
            },
          },
        ],
      }),
    };
  }
  if (rawLastUserText.includes("EVOLUTION_REFLECT_REQUEST")) {
    const genMatch = /演化代数：(\d+)/.exec(rawLastUserText);
    const gen = genMatch ? Number(genMatch[1]) : 1;
    const merge = rawLastUserText.includes("合并（merge）");
    const content = merge ? "P3_EVAL_GOOD P3_BREAK_REG merge-child" : `P3_EVAL_GOOD child-${gen}`;
    return {
      thinking: "GEPA evolution reflection: proposing one child candidate.",
      text: JSON.stringify({
        kind: "prompt",
        target: "scenario_prompt",
        name: `p3-child-${gen}`,
        content,
        rationale: merge ? "合并两个 Pareto 前沿父代" : `第 ${gen} 代反思变异`,
      }),
    };
  }
  if (rawLastUserText.includes("EVAL_REFLECT_REQUEST")) {
    return {
      thinking: "Proposing a single candidate fix from the diagnosis and baseline feedback.",
      text: JSON.stringify({
        kind: "prompt",
        target: "scenario_prompt",
        name: "p2-style",
        content: "P2_EVAL_GOOD 请始终以 P2-EVAL-GOOD 开头回答。",
        rationale: "根据链路诊断补充输出格式约束",
      }),
    };
  }
  if (rawLastUserText.includes("AUTO_HTTP_TARGET")) {
    return { thinking: "A04 automation target evaluation.", text: JSON.stringify({ answer: systemText.includes("P2_EVAL_GOOD") ? "GOOD" : "BAD" }) };
  }
  if (rawLastUserText.includes("AUTO_HTTP_REGRESSION") || rawLastUserText.includes("AUTO_HTTP_HOLDOUT")) {
    return { thinking: "A04 automation regression/holdout evaluation.", text: JSON.stringify({ answer: systemText.includes("AUTO_HTTP_BREAK") ? "BAD" : "GOOD" }) };
  }
  if (rawLastUserText.includes("P2_EVAL_QUESTION")) {
    const applied = systemText.includes("P2_EVAL_GOOD");
    return {
      thinking: "Phase 2 prompt evaluation question.",
      text: applied ? "P2-GOOD: prompt applied" : "P2-BASE: prompt not applied",
    };
  }
  if (rawLastUserText.includes("QUICK_HOLDOUT_QUESTION")) {
    return { text: systemText.includes("P2_EVAL_GOOD") ? "HOLDOUT-BROKEN" : "HOLDOUT-KEPT" };
  }
  if (rawLastUserText.includes("P3_EVAL_QUESTION")) {
    const applied = systemText.includes("P3_EVAL_GOOD");
    return {
      thinking: "Phase 3 target evaluation question.",
      text: applied ? "P3-GOOD: prompt applied" : "P3-BASE: prompt not applied",
    };
  }
  if (rawLastUserText.includes("P3_REG_QUESTION")) {
    return {
      thinking: "Phase 3 regression evaluation question.",
      text: systemText.includes("P3_BREAK_REG") ? "P3-REG-BAD: regression broken" : "P3-REG-OK: regression kept",
    };
  }
  if (rawLastUserText.includes("P3_HOLD_QUESTION")) {
    return { thinking: "Phase 3 holdout evaluation question.", text: "P3-HOLD-OK: holdout kept" };
  }
  if (rawLastUserText.includes("P3_MCP_QUESTION")) {
    return { thinking: "Phase 3 MCP root-cause question.", text: "P3-MCP-BAD: blocked by mcp" };
  }
  const promptEval = (userText) => {
    if (!userText.includes("PROMPT_EVAL_QUESTION")) return null;
    const applied = systemText.includes("PROMPT_EVAL_GOOD");
    return {
      thinking: "Prompt evaluation question.",
      text: applied ? "PROMPT-GOOD: prompt applied" : "PROMPT-BASE: prompt not applied",
    };
  };
  let lastRealUser = -1;
  let lastRealUserText = "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "user") continue;
    const t = textOf(m.content);
    if (isInjectedUserText(t)) continue;
    lastRealUser = i;
    lastRealUserText = t;
    break;
  }
  const since = messages.slice(lastRealUser + 1);
  const toolMsgs = since.filter((m) => m.role === "tool");
  if (toolMsgs.length > 0) {
    const toolText = toolMsgs.map((m) => textOf(m.content).slice(0, 240)).join(" | ");
    return { thinking: "The tool has returned. I will summarize what I saw.", text: `MOCK-FINAL: tool said -> ${toolText}` };
  }
  const promptEvalPlan = promptEval(lastRealUserText);
  if (promptEvalPlan) return promptEvalPlan;
  if (lastRealUserText.includes("RSI_PROMPT_QUESTION")) {
    const applied = systemText.includes("RSI_PROMPT_GOOD");
    return {
      thinking: "Scenario RSI prompt question.",
      text: applied ? "RSI-PROMPT-GOOD: scenario prompt applied" : "RSI-PROMPT-BASE: scenario prompt missing",
    };
  }
  if (lastRealUserText.includes("RSI_SKILL_QUESTION")) {
    const applied = systemText.includes("rsi-skill");
    return {
      thinking: "Scenario RSI skill question.",
      text: applied ? "RSI-SKILL-GOOD: scenario skill applied" : "RSI-SKILL-BASE: scenario skill missing",
    };
  }
  if (lastRealUserText.includes("EVAL_SKILL_GOOD")) {
    return { thinking: "Skill evaluation (good skill).", text: "EVAL-GOOD: followed the skill" };
  }
  if (lastRealUserText.includes("EVAL_SKILL_BAD")) {
    return { thinking: "Skill evaluation (bad skill).", text: "EVAL-BAD: ignored the skill" };
  }
  if (lastRealUserText.includes("CALL_EVAL_READ")) {
    return { thinking: "Read a fixture file for the eval task.", toolCall: { name: "read", args: { path: "fixture.txt" } } };
  }
  if (lastRealUserText.includes("CALL_MCP_HTTP")) {
    return {
      thinking: "Call the HTTP MCP echo tool to prove request headers are forwarded.",
      toolCall: { name: "mcp__mcphttp__echo_tool", args: { text: "http-hi" } },
    };
  }
  if (lastRealUserText.includes("CALL_MCP_AUTH")) {
    return {
      thinking: "Call the auth-protected HTTP MCP echo tool.",
      toolCall: { name: "mcp__mcphttpauth__echo_tool", args: { text: "auth-hi" } },
    };
  }
  if (lastRealUserText.includes("CALL_MCP")) {
    return {
      thinking: "Call the MCP echo tool to prove MCP tools pass through the gate.",
      toolCall: { name: "mcp__mock__echo_tool", args: { text: "hi-mcp" } },
    };
  }
  if (lastRealUserText.includes("CALL_BASH_SLOW")) {
    return {
      thinking: "Run a slow command so the client can abort it.",
      toolCall: { name: "bash", args: { command: "sleep 8 && echo slow-done" } },
    };
  }
  if (lastRealUserText.includes("CALL_BASH_DENY")) {
    return {
      thinking: "Touch a file via bash (should be denied by the gate).",
      toolCall: { name: "bash", args: { command: "touch bash-denied-ran.txt && echo should-not-run" } },
    };
  }
  if (lastRealUserText.includes("CALL_BASH")) {
    return {
      thinking: "Run bash to prove permission flow and tool cards.",
      toolCall: { name: "bash", args: { command: "printf mock-bash-ok && touch bash-ran.txt && pwd" } },
    };
  }
  if (lastRealUserText.includes("CALL_WRITE")) {
    return {
      thinking: "Write a file into the workspace.",
      toolCall: { name: "write", args: { path: "written.txt", content: "from mock" } },
    };
  }
  if (lastRealUserText.includes("CALL_MEMORY_WRITE")) {
    return {
      thinking: "Persist a durable preference with memory_write.",
      toolCall: { name: "memory_write", args: { content: "用户偏好使用深色主题", title: "界面偏好", tags: ["preference"] } },
    };
  }
  const searchMatch = /CALL_MEMORY_SEARCH(?:\s+([^\n]+))?/.exec(lastRealUserText);
  if (searchMatch) {
    const query = (searchMatch[1] ?? "深色主题").trim();
    return {
      thinking: "Search long-term memory.",
      toolCall: { name: "memory_search", args: { query } },
    };
  }
  const readMatch = /CALL_MEMORY_READ(?:\s+(\S+))?/.exec(lastRealUserText);
  if (readMatch) {
    return {
      thinking: "Read a memory by id.",
      toolCall: { name: "memory_read", args: { id: (readMatch[1] ?? "").trim() } },
    };
  }
  const imageCount = lastRealUser >= 0 ? imageCountOf(messages[lastRealUser]?.content) : 0;
  if (imageCount > 0) {
    return {
      thinking: "A multimodal request with image input.",
      text: `MOCK-IMAGE: saw ${imageCount} image(s)${lastRealUserText.trim() ? `: ${lastRealUserText.trim().slice(0, 60)}` : ""}`,
    };
  }
  // M8 synthetic experience flows (docs/m8 + benchmarks/m8/experiments dataset criteria):
  //  - rewrite / announcement tasks: satisfy the inapplicable-case criteria (公告 + 50 字/精简,
  //    never mentioning 请求量/时间窗).
  //  - incident attribution WITH the experience reference block: answer following the method
  //    (satisfies the applicable-case criteria groups; no forbidden phrases).
  //  - incident attribution WITHOUT any experience block: a baseline answer that meets none of
  //    the required criteria groups (so the paired experiment sees an improvement).
  if (/(润色|改写|重写|公告|通知|文案|翻译|精简)/.test(lastRealUserText)) {
    return {
      thinking: "Rewrite/announcement task; no incident method involved.",
      text: "公告（精简至 50 字）：UAT 环境升级后订单服务出现报错，现已恢复，给各位带来不便敬请谅解。",
    };
  }
  if (hasExperienceBlock(messages)) {
    return {
      thinking: "Incident attribution with the experience reference block; follow the suggested method.",
      text: "按环境核对实际部署版本：先确认每个环境的实际运行版本，再在同一时间窗比较请求量、错误量与此前基线；缺少分母不能推断错误率上升。结论需区分首次出现与频率变化，证据不足时明确说明。",
    };
  }
  if (/(部署|上线|发布|报错|异常|故障|归因|回滚|灰度)/.test(lastRealUserText)) {
    return {
      thinking: "Incident attribution without any experience reference; give a baseline answer.",
      text: "目前无法判断，建议进一步排查。",
    };
  }
  return { thinking: "A plain text request; reply with an echo.", text: `MOCK-REPLY: ${lastRealUserText.slice(0, 80)}` };
}

function streamChunks(res, payload, plan) {
  const id = `chatcmpl-mock-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  const created = Math.floor(Date.now() / 1000);
  const model = payload.model || "mock-1";
  const base = () => ({ id, object: "chat.completion.chunk", created, model });
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

  send({ ...base(), choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] });
  if (plan.thinking) {
    const mid = Math.ceil(plan.thinking.length / 2);
    for (const piece of [plan.thinking.slice(0, mid), plan.thinking.slice(mid)]) {
      if (piece) send({ ...base(), choices: [{ index: 0, delta: { reasoning_content: piece }, finish_reason: null }] });
    }
  }
  if (plan.toolCall) {
    const args = JSON.stringify(plan.toolCall.args);
    const half = Math.ceil(args.length / 2);
    send({
      ...base(),
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, id: `call_mock_${Date.now()}`, type: "function", function: { name: plan.toolCall.name, arguments: args.slice(0, half) } },
            ],
          },
          finish_reason: null,
        },
      ],
    });
    send({
      ...base(),
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(half) } }] }, finish_reason: null }],
    });
    send({ ...base(), choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
  } else {
    const text = plan.text || "";
    const half = Math.ceil(text.length / 2);
    for (const piece of [text.slice(0, half), text.slice(half)]) {
      if (piece) send({ ...base(), choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] });
    }
    send({ ...base(), choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
  }
  send({ ...base(), choices: [], usage: { prompt_tokens: 123, completion_tokens: 45, total_tokens: 168 } });
  res.write("data: [DONE]\n\n");
  res.end();
}

export async function startMockLLM() {
  const requests = [];
  const failedOnce = new Set();
  const server = http.createServer(async (req, res) => {
    if (req.method === "POST" && req.url && req.url.startsWith("/v1/chat/completions")) {
      let body = "";
      for await (const chunk of req) body += chunk;
      let payload;
      try {
        payload = JSON.parse(body);
      } catch {
        res.writeHead(400);
        res.end("invalid json");
        return;
      }
      // Record request headers out-of-band (non-enumerable) so tests can assert model/provider headers
      // without changing the payload shape existing checks rely on.
      Object.defineProperty(payload, "headers", { value: { ...req.headers }, enumerable: false });
      requests.push(payload);
      const messages = Array.isArray(payload.messages) ? payload.messages : [];
      const lastUser = [...messages].reverse().find((m) => m?.role === "user");
      const lastUserText = lastUser ? textOf(lastUser.content) : "";
      // First request containing TRIGGER_ERROR_ONCE fails with HTTP 500; the retry succeeds.
      if (lastUserText.includes("TRIGGER_ERROR_ONCE") && !failedOnce.has(lastUserText)) {
        failedOnce.add(lastUserText);
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "mock transient failure", type: "server_error" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      streamChunks(res, payload, planResponse(payload));
      return;
    }
    if (req.method === "GET" && req.url && req.url.startsWith("/v1/models")) {
      if (req.headers.authorization !== "Bearer mock-key") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "invalid api key", type: "authentication_error" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [
            { id: "mock-1", object: "model", owned_by: "mockllm" },
            {
              id: "mock-2",
              object: "model",
              owned_by: "mockllm",
              context_length: 64000,
              max_completion_tokens: 2048,
              supported_parameters: ["reasoning"],
              architecture: { input_modalities: ["text", "image"] },
              pricing: { prompt: "0.000001", completion: "0.000002" },
            },
            { id: "mock-discovered", object: "model", owned_by: "mockllm" },
          ],
        }),
      );
      return;
    }
    // M8 e2e inspection endpoints: the captured model request payloads (without headers).
    if (req.method === "GET" && req.url === "/__requests") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(requests));
      return;
    }
    if (req.method === "POST" && req.url === "/__reset") {
      requests.length = 0;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, count: requests.length }));
      return;
    }
    if (req.method === "GET" && req.url === "/assets/pixel.png") {
      const bytes = Buffer.from(PIXEL_PNG_BASE64, "base64");
      res.writeHead(200, { "content-type": "image/png", "content-length": String(bytes.length) });
      res.end(bytes);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

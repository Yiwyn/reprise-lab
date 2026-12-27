// Minimal OpenAI Chat Completions compatible mock server for M0 seams.
// Streams reasoning_content + content, or tool_calls, depending on the last real user message.
import http from "node:http";

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && typeof part.text === "string" ? part.text : ""))
      .join("\n");
  }
  return "";
}

function planResponse(payload) {
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  // The host extension injects a trailing user message "MEMORY-INJECT:...".
  // The "real" user message is the last user message that is not that injection.
  let lastRealUser = -1;
  let lastRealUserText = "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "user") continue;
    const t = textOf(m.content);
    if (t.startsWith("MEMORY-INJECT:")) continue;
    lastRealUser = i;
    lastRealUserText = t;
    break;
  }

  const sinceRealUser = messages.slice(lastRealUser + 1);
  const toolMsgs = sinceRealUser.filter((m) => m.role === "tool");
  if (toolMsgs.length > 0) {
    const toolText = toolMsgs
      .map((m) => textOf(m.content).slice(0, 240))
      .join(" | ");
    return {
      thinking: "The tool has returned. I will summarize what I saw.",
      text: `MOCK-FINAL: tool said -> ${toolText}`,
    };
  }

  if (lastRealUserText.includes("CALL_BASH_DENY")) {
    return {
      thinking: "Need to touch a file via bash (should be denied by the gate).",
      toolCall: { name: "bash", args: { command: "touch bash-denied-ran.txt && echo should-not-run" } },
    };
  }
  if (lastRealUserText.includes("CALL_BASH")) {
    return {
      thinking: "Need to run bash to prove tool_call gating and tool_result rewrite.",
      toolCall: { name: "bash", args: { command: "printf mock-bash-ok && touch bash-ran.txt && pwd" } },
    };
  }
  if (lastRealUserText.includes("CALL_MEMORY")) {
    return {
      thinking: "Store a memory through the custom tool.",
      toolCall: { name: "remember", args: { note: "user prefers vim keybindings" } },
    };
  }
  if (lastRealUserText.includes("CALL_MCP")) {
    return {
      thinking: "Call the MCP tool exposed by the mock MCP server.",
      toolCall: { name: "mcp__mock__echo_tool", args: { text: "ping from mock" } },
    };
  }
  if (lastRealUserText.includes("CALL_WRITE")) {
    return {
      thinking: "Write a file into the workspace.",
      toolCall: { name: "write", args: { path: "written.txt", content: "from mock" } },
    };
  }
  return {
    thinking: "This is a plain text request; reply with an echo.",
    text: `MOCK-REPLY: ${lastRealUserText.slice(0, 80)}`,
  };
}

function streamChunks(res, payload, plan) {
  const id = `chatcmpl-mock-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  const created = Math.floor(Date.now() / 1000);
  const model = payload.model || "mock-1";
  const base = () => ({ id, object: "chat.completion.chunk", created, model });
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

  send({ ...base(), choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] });

  if (plan.thinking) {
    // Split reasoning across two chunks to exercise accumulation.
    const mid = Math.ceil(plan.thinking.length / 2);
    for (const piece of [plan.thinking.slice(0, mid), plan.thinking.slice(mid)]) {
      if (!piece) continue;
      send({ ...base(), choices: [{ index: 0, delta: { reasoning_content: piece }, finish_reason: null }] });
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
              {
                index: 0,
                id: `call_mock_${Date.now()}`,
                type: "function",
                function: { name: plan.toolCall.name, arguments: args.slice(0, half) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    });
    send({
      ...base(),
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(half) } }] },
          finish_reason: null,
        },
      ],
    });
    send({ ...base(), choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
  } else {
    const text = plan.text || "";
    const half = Math.ceil(text.length / 2);
    for (const piece of [text.slice(0, half), text.slice(half)]) {
      if (!piece) continue;
      send({ ...base(), choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] });
    }
    send({ ...base(), choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
  }

  send({
    ...base(),
    choices: [],
    usage: { prompt_tokens: 123, completion_tokens: 45, total_tokens: 168 },
  });
  res.write("data: [DONE]\n\n");
  res.end();
}

export async function startMockLLM() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/_requests") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(requests));
      return;
    }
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
      requests.push(payload);
      const plan = planResponse(payload);
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      streamChunks(res, payload, plan);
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

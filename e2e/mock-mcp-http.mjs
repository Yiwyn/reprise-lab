// Minimal MCP Streamable HTTP mock server for e2e: exposes one echo_tool and records
// every incoming HTTP request (method, path, headers, JSON-RPC method) for assertions.
import http from "node:http";

export async function startMockMcpHttp(options = {}) {
  const requests = [];
  const requiredAuthorization = typeof options.requiredAuthorization === "string" ? options.requiredAuthorization : null;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const headers = {};
      for (const [key, value] of Object.entries(req.headers)) {
        headers[key] = Array.isArray(value) ? value.join(", ") : String(value ?? "");
      }
      let msg = null;
      try {
        msg = raw ? JSON.parse(raw) : null;
      } catch {
        msg = null;
      }
      requests.push({
        method: req.method,
        path: req.url,
        headers,
        rpc: msg && typeof msg === "object" ? (msg.method ?? null) : null,
        id: msg && typeof msg === "object" ? (msg.id ?? null) : null,
        at: Date.now(),
      });
      if (requiredAuthorization !== null && headers.authorization !== requiredAuthorization) {
        res.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (req.method === "GET") {
        res.writeHead(405, { allow: "POST, DELETE" });
        res.end();
        return;
      }
      if (req.method === "DELETE") {
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405);
        res.end();
        return;
      }
      if (!msg || typeof msg !== "object") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
        return;
      }
      // Notifications (no id) are acknowledged with 202 and no body.
      if (msg.id === undefined || msg.id === null) {
        res.writeHead(202);
        res.end();
        return;
      }
      const reply = (result) => {
        res.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": `mock-http-${req.socket.remotePort ?? 0}`,
        });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      };
      switch (msg.method) {
        case "initialize":
          reply({
            // Always answer with a classic (non-stateless) revision supported by pi-mcp.
            protocolVersion: "2025-11-25",
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "mock-mcp-http", version: "0.1.0" },
          });
          return;
        case "ping":
          reply({});
          return;
        case "tools/list":
          reply({
            tools: [
              {
                name: "echo_tool",
                description: "Echo the given text back over streamable HTTP.",
                inputSchema: {
                  type: "object",
                  properties: { text: { type: "string", description: "Text to echo" } },
                  required: ["text"],
                },
              },
            ],
          });
          return;
        case "tools/call": {
          const args = msg.params?.arguments ?? {};
          if (msg.params?.name === "echo_tool") {
            reply({ content: [{ type: "text", text: `echo:${args.text}` }], isError: false });
          } else {
            reply({ content: [{ type: "text", text: `Unknown tool: ${msg.params?.name}` }], isError: true });
          }
          return;
        }
        default:
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    requests,
    server,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

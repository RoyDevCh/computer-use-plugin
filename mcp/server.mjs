// server.mjs - MCP (Model Context Protocol) stdio server for computer-use.
// Speaks MCP over stdio (JSON-RPC 2.0).
//
// Wire format per MCP spec:
//   -> {"jsonrpc":"2.0","id":1,"method":"initialize","params":{...}}
//   <- {"jsonrpc":"2.0","id":1,"result":{...}}
//   -> {"jsonrpc":"2.0","method":"notifications/initialized"}
//   -> {"jsonrpc":"2.0","id":2,"method":"tools/list"}
//   -> {"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"...","arguments":{...}}}
import readline from "node:readline";
import { TOOLS, runTool, loadConfig, resolveVlmConfig, cleanupIdleServer } from "./core.mjs";

const PROTOCOL_VERSION = "2024-11-05";

function toMcpTools() {
  return TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.parameters,
  }));
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });

// Serialize tool execution: one powershell process at a time.
let busy = Promise.resolve();
function enqueue(fn) {
  const next = busy.then(fn, fn);
  busy = next.catch(() => {});
  return next;
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    }) + "\n");
    return;
  }

  const hasId = msg !== null && typeof msg === "object" && Object.hasOwn(msg, "id");
  const respond = (result) => {
    if (hasId) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
    }
  };
  const respondError = (code, message) => {
    if (hasId) {
      process.stdout.write(
        JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code, message } }) + "\n"
      );
    }
  };

  if (
    msg === null ||
    typeof msg !== "object" ||
    Array.isArray(msg) ||
    msg.jsonrpc !== "2.0" ||
    typeof msg.method !== "string"
  ) {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: hasId ? msg.id : null,
      error: { code: -32600, message: "Invalid Request" },
    }) + "\n");
    return;
  }

  // MCP notifications have no response. In particular, tools/call is a
  // request and must never perform a desktop action without a response ID.
  if (!hasId && msg.method !== "notifications/initialized") {
    return;
  }

  if (msg.method === "initialize") {
    respond({
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "computer-use", version: "0.3.0" },
    });
    return;
  }
  if (msg.method === "notifications/initialized") {
    return;
  }
  if (msg.method === "ping") {
    respond({});
    return;
  }
  if (msg.method === "tools/list") {
    respond({ tools: toMcpTools() });
    return;
  }
  if (msg.method === "tools/call") {
    const params = msg.params;
    if (
      !params ||
      typeof params !== "object" ||
      Array.isArray(params) ||
      typeof params.name !== "string" ||
      (params.arguments !== undefined &&
        (!params.arguments || typeof params.arguments !== "object" || Array.isArray(params.arguments)))
    ) {
      respondError(-32602, "Invalid tools/call parameters");
      return;
    }
    const { name, arguments: args } = params;
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) {
      respondError(-32602, `Unknown tool: ${name}`);
      return;
    }
    enqueue(async () => {
      try {
        const data = await runTool(name, args ?? {});
        respond({
          content: [
            { type: "text", text: JSON.stringify(data, null, 2) },
          ],
          isError: false,
        });
      } catch (err) {
        respond({
          content: [{ type: "text", text: `Error: ${err.message}` }],
          isError: true,
        });
      }
    });
    return;
  }

  respondError(-32601, `Method not found: ${msg.method}`);
});

rl.on("close", async () => {
  // Wait for in-flight tool calls to finish before exiting.
  await busy.catch(() => {});
  process.exit(0);
});

// MCP server processes are long-lived: poll for idle VLM servers and stop
// them so VRAM is released even when no further tool calls arrive.
const all = loadConfig().vlm ?? {};
const profileNames = Object.keys(all.profiles ?? {});
const watchProfiles = profileNames.length ? profileNames : ["default"];
const cfg = resolveVlmConfig(undefined);
const idleMs = Number(cfg.idle_shutdown_ms ?? 300_000);
if (idleMs > 0) {
  setInterval(() => {
    for (const name of watchProfiles) {
      cleanupIdleServer(resolveVlmConfig(name === "default" && !profileNames.length ? undefined : name)).catch(() => {});
    }
  }, Math.max(15_000, Math.floor(idleMs / 2)));
}

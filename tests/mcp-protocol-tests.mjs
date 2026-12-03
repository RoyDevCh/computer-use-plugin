import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function runServer(input) {
  return new Promise((resolve, reject) => {
    const serverPath = fileURLToPath(new URL("../mcp/server.mjs", import.meta.url));
    const child = spawn(process.execPath, [serverPath], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error("MCP server did not exit after stdin closed"));
    }, 10_000);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      if (code !== 0) {
        reject(new Error(`MCP server exited ${code}: ${stderr}`));
        return;
      }
      resolve(stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)));
    });
    child.stdin.end(input.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n");
  });
}

const messages = [
  "{",
  "{}",
  { jsonrpc: "2.0", method: "notifications/initialized" },
  { jsonrpc: "2.0", method: "ping" },
  { jsonrpc: "2.0", method: "tools/list" },
  { jsonrpc: "2.0", method: "tools/call", params: { name: "screen_info" } },
  { jsonrpc: "2.0", method: "initialize", id: "init", params: { protocolVersion: "2024-11-05" } },
  { jsonrpc: "2.0", method: "ping", id: 1 },
  { jsonrpc: "2.0", method: "tools/list", id: 2 },
  { jsonrpc: "2.0", method: "tools/call", id: 3, params: { name: "unknown_tool" } },
  { jsonrpc: "2.0", method: "missing/method", id: 4 },
  { jsonrpc: "2.0", method: "tools/call", id: 5, params: { name: "screen_info", arguments: [] } },
];

const responses = await runServer(messages);
assert(responses.length === 8, `expected 8 responses, got ${responses.length}`);
assert(responses[0].error.code === -32700 && responses[0].id === null, "malformed JSON should return a parse error");
assert(responses[1].error.code === -32600, "invalid JSON-RPC requests should return an invalid-request error");
assert(responses[2].id === "init" && responses[2].result.serverInfo.version === "0.3.0", "initialize response is malformed");
assert(responses[3].id === 1 && responses[3].result, "ping request should receive an empty result");
assert(responses[4].id === 2 && responses[4].result.tools.length > 0, "tools/list should return the tool catalog");
assert(responses[5].id === 3 && responses[5].error.code === -32602, "unknown tools should return invalid params");
assert(responses[6].id === 4 && responses[6].error.code === -32601, "unknown methods should return method not found");
assert(responses[7].id === 5 && responses[7].error.code === -32602, "invalid tool arguments should return invalid params");

console.log("8 MCP protocol checks passed");

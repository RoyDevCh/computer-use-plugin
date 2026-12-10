// server.mjs - MCP (Model Context Protocol) stdio server for computer-use.
// Speaks MCP over stdio (JSON-RPC 2.0); the desktop work is done by the
// control.ps1 daemon that core.mjs keeps alive.
//
// Wire format per MCP spec:
//   -> {"jsonrpc":"2.0","id":1,"method":"initialize","params":{...}}
//   <- {"jsonrpc":"2.0","id":1,"result":{...}}
//   -> {"jsonrpc":"2.0","method":"notifications/initialized"}
//   -> {"jsonrpc":"2.0","id":2,"method":"tools/list"}
//   -> {"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"...","arguments":{...}}}
import readline from "node:readline";
import fs from "node:fs";
import { TOOLS, runTool, runAction, loadConfig, resolveVlmConfig, cleanupIdleServer } from "./core.mjs";

const PROTOCOL_VERSION = "2024-11-05";

// ---------------------------------------------------------------------------
// Harness profile
//
// Every advertised tool is paid for on every request, and a small/fast model
// (DSH ships deepseek-flash) loses accuracy as near-identical tools pile up.
// The hold primitives are also a real failure mode for it: mouse_down without a
// matching mouse_up leaves the button down for the human, and key_down without
// key_up sticks a modifier. mouse_drag and key_press already cover the common
// cases, and window_list now carries the screen layout screen_info used to be
// needed for - so the DSH profile advertises a curated surface.
//
// Hidden tools still WORK when called directly: this curates what the model is
// offered, it does not remove capability. Unset COMPUTER_USE_PROFILE (or any
// other value) keeps the full surface for every other host.
// ---------------------------------------------------------------------------
const PROFILE = (process.env.COMPUTER_USE_PROFILE ?? "").trim().toLowerCase();

const PROFILE_HIDDEN = {
  dsh: new Set(["mouse_down", "mouse_up", "key_down", "key_up", "screen_info"]),
};

function hiddenTools() {
  return PROFILE_HIDDEN[PROFILE] ?? new Set();
}

// ---------------------------------------------------------------------------
// VLM gating
//
// vlm_perceive used to be advertised unconditionally, so a model that reached
// for it on a machine with no VLM backend waited out the full start timeout and
// then got an error - while the harness it runs in could already see the
// screenshot natively. Advertise the VLM tools only when they can actually run.
// COMPUTER_USE_VLM_TOOLS: auto (default) | always | never.
// ---------------------------------------------------------------------------
const VLM_MODE = (process.env.COMPUTER_USE_VLM_TOOLS ?? "auto").trim().toLowerCase();

async function vlmUsable() {
  try {
    const cfg = resolveVlmConfig(undefined);
    if (cfg.backend === "ollama") {
      // An external service: it must already be answering.
      const base = String(cfg.base_url ?? "http://127.0.0.1:11434/v1").replace(/\/v1\/?$/, "");
      const res = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(1500) });
      return res.ok;
    }
    // llama.cpp is started on demand by us, so "usable" means the pieces exist.
    for (const key of ["server_path", "model", "mmproj"]) {
      const p = cfg[key];
      if (typeof p === "string" && p.length > 0 && !fs.existsSync(p)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// Resolved ONCE at startup, on purpose. tools/list must answer synchronously:
// an `await` here let its response overtake the requests that arrived after it
// and broke JSON-RPC response ordering. The probe is one fs check or one 1.5 s
// loopback fetch, and stdin is not read until it settles, so no request can ever
// observe a half-decided catalog.
const VLM_OK =
  VLM_MODE === "never"
    ? false
    : VLM_MODE === "always"
      ? true
      : await vlmUsable().catch(() => false);

function visibleTools() {
  const hidden = hiddenTools();
  return TOOLS.filter((t) => {
    if (hidden.has(t.name)) return false;
    if (!VLM_OK && (t.name === "vlm_perceive" || t.name === "vlm_server")) return false;
    return true;
  });
}

function toMcpTools(tools) {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.parameters,
  }));
}

// ---------------------------------------------------------------------------
// Inline images
//
// screenshot used to hand back a file path only, so seeing the picture took a
// second tool call (a host image reader) and a model that did not know about
// that reader never saw anything. The PNG now rides along as an MCP image
// content block, which DSH's mcp-client projects into the model's context as a
// durable attachment; if the model route refuses images it degrades to a text
// note instead of failing the call. Large captures are downscaled first and
// the scale is reported, because coordinates should come from the UIA rect -
// the image is for understanding, not for measuring.
// ---------------------------------------------------------------------------
const INLINE_IMAGES = (process.env.COMPUTER_USE_INLINE_IMAGES ?? "1").trim() !== "0";
const INLINE_MAX_EDGE = Number(process.env.COMPUTER_USE_INLINE_IMAGE_MAX_EDGE ?? 1568);
const INLINE_MAX_BYTES = Number(process.env.COMPUTER_USE_INLINE_IMAGE_MAX_BYTES ?? 8_000_000);

function imageHolder(name, data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  if (name === "window_state") {
    const shot = data.screenshot;
    return shot && typeof shot === "object" && typeof shot.path === "string" ? shot : null;
  }
  if (name === "screenshot") return typeof data.path === "string" ? data : null;
  return null;
}

async function inlineImage(holder) {
  let path = holder.path;
  let width = Number(holder.width ?? 0);
  let height = Number(holder.height ?? 0);
  let scale = 1;
  if (INLINE_MAX_EDGE > 0 && (width > INLINE_MAX_EDGE || height > INLINE_MAX_EDGE)) {
    try {
      const resized = await runAction("image_resize", {
        path,
        max_width: INLINE_MAX_EDGE,
        max_height: INLINE_MAX_EDGE,
      });
      path = resized.path;
      width = resized.width;
      height = resized.height;
      scale = resized.scale;
    } catch {
      // Keep the original file; the size guard below decides whether it fits.
    }
  }
  const bytes = fs.readFileSync(path);
  if (bytes.length > INLINE_MAX_BYTES) return null;
  return {
    block: { type: "image", data: bytes.toString("base64"), mimeType: "image/png" },
    meta: {
      attached: true,
      width,
      height,
      scale,
      source_width: Number(holder.width ?? 0),
      source_height: Number(holder.height ?? 0),
      bytes: bytes.length,
    },
  };
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });

// Serialize tool execution: one powershell process at a time.
let busy = Promise.resolve();
function enqueue(fn) {
  const next = busy.then(fn, fn);
  busy = next.catch(() => {});
  return next;
}

rl.on("line", async (line) => {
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
    respond({ tools: toMcpTools(visibleTools()) });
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
    // Look up in the FULL list: a hidden tool is still callable, it is just not
    // advertised, so a scripted caller is never broken by the profile.
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) {
      respondError(-32602, `Unknown tool: ${name}`);
      return;
    }
    enqueue(async () => {
      try {
        const data = await runTool(name, args ?? {});
        // Two shapes on purpose. structuredContent is the object itself, so a
        // programmatic caller (an agent's run_code, another MCP client) uses it
        // without parsing; the text block is the same data as compact one-line
        // JSON, because pretty-printed JSON inside a JSON string is nothing but
        // escaping noise for the model that has to read it.
        const structured =
          data && typeof data === "object" && !Array.isArray(data) ? data : { value: data };
        const content = [];
        const holder = INLINE_IMAGES ? imageHolder(name, data) : null;
        if (holder) {
          try {
            const image = await inlineImage(holder);
            if (image) {
              holder.image = image.meta;
              content.push(image.block);
            } else {
              holder.image = {
                attached: false,
                reason: "image too large to inline; open the PNG at path instead",
              };
            }
          } catch (error) {
            holder.image = { attached: false, reason: String(error?.message ?? error) };
          }
        }
        content.unshift({ type: "text", text: JSON.stringify(data) });
        respond({ content, structuredContent: structured, isError: false });
      } catch (err) {
        const message = String(err && err.message ? err.message : err);
        const code = err && err.code ? String(err.code) : null;
        respond({
          // The code rides in the TEXT as well: several harnesses (DSH among
          // them) turn an isError result into an exception that keeps only the
          // text and drops structuredContent, so the text is the only channel
          // that reliably reaches the agent.
          content: [{ type: "text", text: code ? `Error [${code}]: ${message}` : `Error: ${message}` }],
          structuredContent: code ? { error: message, code } : { error: message },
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

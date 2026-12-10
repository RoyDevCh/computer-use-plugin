// core.mjs - shared tool definitions and invocation for computer-use plugin.
// Used by both server.mjs (MCP stdio server) and cli.mjs (single-shot CLI).
import { spawn, execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const CONTROL_SCRIPT = path.join(__dirname, "win", "control.ps1");

export function spawnControl(args) {
  return new Promise((resolve, reject) => {
    const ps = spawn(
      "powershell",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", CONTROL_SCRIPT],
      { windowsHide: true }
    );
    let stdout = "";
    let stderr = "";
    ps.stdout.setEncoding("utf8");
    ps.stderr.setEncoding("utf8");
    ps.stdout.on("data", (d) => (stdout += d));
    ps.stderr.on("data", (d) => (stderr += d));
    ps.on("error", (err) => reject(err));
    ps.on("close", (code) => {
      if (code !== 0 && !stdout.trim()) {
        reject(new Error(`control.ps1 exited ${code}: ${stderr.trim() || "unknown error"}`));
        return;
      }
      resolve({ stdout, stderr, code });
    });
    ps.stdin.write(JSON.stringify({ action: args.action, args: args.args ?? {} }) + "\n");
    ps.stdin.end();
  });
}

export async function runAction(action, args = {}) {
  const res = await controlRequest(action, args);
  if (!res.ok) {
    const error = new Error(res.error || `Action ${action} failed`);
    if (res.code) error.code = res.code;
    throw error;
  }
  return res.data;
}

// ---------------------------------------------------------------------------
// Persistent driver
//
// control.ps1 is a line-protocol daemon: it compiles ~1000 lines of C# through
// Add-Type once and then answers one JSON request per line. Spawning it per
// call pays that compilation every time (~800 ms measured), which is why an
// observe/act loop felt slow. Keep ONE process, stream requests through it, and
// reap it after `daemonIdleMs` so an idle harness does not hold a PowerShell.
// Requests and responses are FIFO: the driver reads and answers strictly in
// order, so no request id is needed even for concurrent callers.
// ---------------------------------------------------------------------------
const daemonIdleMs = Number(process.env.COMPUTER_USE_DAEMON_IDLE_MS ?? 300_000);
const actionTimeoutMs = Number(process.env.COMPUTER_USE_ACTION_TIMEOUT_MS ?? 120_000);

let daemon = null;

function spawnDaemon() {
  const child = spawn(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", CONTROL_SCRIPT],
    { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
  );
  const state = { child, buffer: "", stderr: "", pending: [], dead: false, idleTimer: null };

  // Do not let the driver keep the host process alive: an MCP server, a CLI run
  // or a test suite must be able to exit on its own, and the `exit` hook below
  // then tears the driver down. The pipes have to be unref'd with it.
  child.unref();
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    if (stream && typeof stream.unref === "function") stream.unref();
  }

  const die = (message, unavailable = false) => {
    if (state.dead) return;
    state.dead = true;
    if (state.idleTimer) clearTimeout(state.idleTimer);
    if (daemon === state) daemon = null;
    const error = new Error(`${message}${state.stderr.trim() ? `: ${state.stderr.trim()}` : ""}`);
    if (unavailable) error.driverUnavailable = true;
    for (const pending of state.pending.splice(0)) pending.fail(error);
  };

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    state.buffer += chunk;
    let newline = state.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = state.buffer.slice(0, newline).trim();
      state.buffer = state.buffer.slice(newline + 1);
      newline = state.buffer.indexOf("\n");
      // Ignore anything that is not a response line (PowerShell banners, warnings).
      if (!line.startsWith("{")) continue;
      const pending = state.pending.shift();
      if (pending) pending.settle(line);
    }
  });
  child.stderr.on("data", (chunk) => {
    state.stderr = (state.stderr + String(chunk)).slice(-4000);
  });
  child.stdin.on("error", (error) => die(`computer-use driver input failed: ${error.message}`));
  child.on("close", (code) => die(`computer-use driver exited (code ${code})`));
  child.on("error", (error) => die(`computer-use driver failed to start: ${error.message}`, true));

  return state;
}

function ensureDaemon() {
  if (daemon && !daemon.dead) return daemon;
  daemon = spawnDaemon();
  return daemon;
}

function stopDaemon(state, reason = new Error("computer-use driver stopped")) {
  if (!state || state.dead) return;
  state.dead = true;
  if (state.idleTimer) clearTimeout(state.idleTimer);
  if (daemon === state) daemon = null;
  for (const pending of state.pending.splice(0)) pending.fail(reason);
  try { state.child.stdin.end(); } catch {}
  try { state.child.kill(); } catch {}
}

function send(state, action, args) {
  return new Promise((resolve, reject) => {
    const pending = {
      timer: setTimeout(() => {
        // A driver that stopped answering cannot be reused: its next response
        // would settle the wrong request, so drop the process instead.
        stopDaemon(
          state,
          new Error('computer-use action "' + action + '" timed out after ' + actionTimeoutMs + " ms"),
        );
      }, actionTimeoutMs),
      settle(line) {
        clearTimeout(pending.timer);
        try {
          resolve(JSON.parse(line));
        } catch (error) {
          reject(new Error(`computer-use driver returned invalid JSON: ${line.slice(0, 200)}`));
        }
      },
      fail(error) {
        clearTimeout(pending.timer);
        reject(error);
      },
    };
    state.pending.push(pending);
    try {
      state.child.stdin.write(`${JSON.stringify({ action, args })}\n`);
    } catch (error) {
      state.pending.pop();
      clearTimeout(pending.timer);
      reject(error);
    }
  });
}

async function controlRequest(action, args) {
  let state;
  try {
    state = ensureDaemon();
  } catch (error) {
    return coldRequest(action, args);
  }
  let res;
  try {
    res = await send(state, action, args);
  } catch (error) {
    // Only a driver that could not start falls back to a cold call; a timeout
    // is a real failure and must not be retried silently.
    if (error.driverUnavailable) return coldRequest(action, args);
    throw error;
  }
  if (!state.dead) {
    if (state.idleTimer) clearTimeout(state.idleTimer);
    state.idleTimer = setTimeout(() => stopDaemon(state), daemonIdleMs);
    if (typeof state.idleTimer.unref === "function") state.idleTimer.unref();
  }
  return res;
}

// Cold one-shot path: one process per call, used only when the daemon cannot run.
async function coldRequest(action, args) {
  const { stdout } = await spawnControl({ action, args });
  const line = stdout.split("\n").map((s) => s.trim()).find((s) => s.startsWith("{"));
  if (!line) throw new Error(`No JSON output from control.ps1 (action=${action})`);
  return JSON.parse(line);
}

process.on("exit", () => {
  if (daemon) {
    try { daemon.child.kill(); } catch {}
  }
});

// High-level composite tools (implemented in Node by chaining core actions).
// Mouse tools accept an optional hwnd: bring that window to the foreground
// before acting, so the action lands on the intended window even when another
// window is stacked on top (the classic "click hit the wrong window" trap).
const MOUSE_TOOLS_WITH_HWND = new Set(["mouse_click", "mouse_down", "mouse_up", "mouse_scroll", "mouse_drag"]);

export async function runTool(name, args = {}) {
  if (name === "click_element") {
    if (args.hwnd !== undefined) {
      await runAction("window_activate", { hwnd: args.hwnd });
    }
    const locator = {
      hwnd: args.hwnd,
      path: args.path,
      automation_id: args.automation_id,
      name: args.name,
      type: args.type,
    };
    const loc = await runAction("get_ui_element", locator);
    if (!loc.found) {
      const error = new Error(
        `Element not found (path=${args.path ?? "-"} automation_id=${args.automation_id ?? "-"} name=${args.name ?? "-"}). Suggestions: re-run get_ui_tree (UI may have changed), try a different locator (automation_id > path > name+type), or fall back to ocr_screen/screenshot.`
      );
      error.code = "ELEMENT_NOT_FOUND";
      throw error;
    }
    // Fail closed: a pixel click lands wherever the point resolves, so confirm
    // the element's own window really is in front before sending it. Clicking
    // "through" to whatever covers the target is how text and clicks end up in
    // a human's unrelated window.
    const info = await runAction("screen_info", {});
    const fgHwnd = Number(info?.foreground_window?.hwnd ?? 0);
    const targetHwnd = Number(loc.root_hwnd ?? args.hwnd ?? 0);
    if (targetHwnd && fgHwnd && targetHwnd !== fgHwnd) {
      const error = new Error(
        `The element lives in window hwnd=${targetHwnd}, but the foreground window is hwnd=${fgHwnd}, so the click was NOT sent (it would have landed on the window in front). ` +
          `A foreground window with a higher integrity level (elevated or protected) cannot be preempted. ` +
          `Use perform_action {action:"invoke"} on the same locator instead - UI Automation works on occluded windows.`
      );
      error.code = "FOREGROUND_FAILED";
      throw error;
    }
    const [l, t, r, b] = loc.rect;
    const cx = Math.round((l + r) / 2);
    const cy = Math.round((t + b) / 2);
    const click = await runAction("mouse_click", {
      x: cx,
      y: cy,
      button: args.button ?? "left",
      clicks: args.clicks ?? 1,
    });
    // Re-read the clicked element so the caller sees what the click did to it
    // (a toggle flips, a button renames itself). Effects on OTHER elements
    // still need a fresh observation.
    let after = null;
    try {
      const again = await runAction("get_ui_element", locator);
      if (again && again.found) {
        after = {
          name: again.name,
          value: again.value,
          toggle_state: again.toggle_state,
          expanded: again.expanded,
          selected: again.selected,
          has_selection: again.has_selection,
        };
      }
    } catch {}
    return { located: loc, clicked: click, after };
  }
  if (name === "screenshot" && args.hwnd !== undefined) {
    const rest = { ...args };
    delete rest.hwnd;
    return runAction("screenshot_window", { hwnd: args.hwnd, ...rest });
  }
  if (name === "paste") {
    // paste handles hwnd itself (verified activation inside the driver).
    return runAction("paste", args);
  }
  // One observation call: window identity + accessibility tree, optionally the
  // window image. Mirrors ChatGPT CUA's get_window_state, so one decision step
  // does not need three round trips.
  if (name === "window_state") {
    const hwnd = args.hwnd === undefined ? undefined : Number(args.hwnd);
    let title;
    if (hwnd !== undefined) {
      const wins = await runAction("window_list", {});
      const found = (wins.windows ?? []).find((w) => Number(w.hwnd) === hwnd);
      if (!found) {
        const error = new Error(`window hwnd=${hwnd} not found; call window_list for current windows`);
        error.code = "WINDOW_NOT_FOUND";
        throw error;
      }
      title = found.title;
    } else {
      const info = await runAction("screen_info", {});
      title = info.foreground_window?.title;
    }
    const tree = await runAction("get_ui_tree", {
      hwnd,
      scope: args.scope,
      summary: args.summary ?? false,
      filter: args.filter,
      max_elements: args.max_elements ?? 120,
      max_depth: args.max_depth,
      hash: args.hash,
    });
    const result = { window: { hwnd: tree.root_hwnd ?? hwnd, title }, ui_tree: tree };
    if (args.screenshot) {
      result.screenshot = await runAction("screenshot_window", { hwnd: tree.root_hwnd ?? hwnd });
    }
    return result;
  }
  if (name === "vlm_perceive") {
    const a = { ...args };
    const cfg = resolveVlmConfig(a.profile); // profile resolved here for hwnd handling; a.profile is passed through to vlmPerceive
    // hwnd -> screenshot the window's rect so the VLM only sees that window
    if (a.hwnd !== undefined) {
      const wins = await runAction("window_list", {});
      const w = (wins.windows ?? []).find((x) => Number(x.hwnd) === Number(a.hwnd));
      if (!w) throw new Error(`window hwnd=${a.hwnd} not found`);
      // skip off-screen (minimized-to-tray) windows - the screenshot would be blank
      const vs = await runAction("screen_info", {});
      const v = vs.virtual_screen;
      const wx = w.rect.x, wy = w.rect.y, ww = w.rect.width, wh = w.rect.height;
      const onScreen = wx < v.x + v.width && wx + ww > v.x && wy < v.y + v.height && wy + wh > v.y;
      if (!onScreen) {
        throw new Error(
          `window hwnd=${a.hwnd} (${w.title}) is off-screen (minimized/hidden, rect ${wx},${wy} ${ww}x${wh}) - activate it with window_activate first, then retry`
        );
      }
      a.x = a.x ?? wx;
      a.y = a.y ?? wy;
      a.width = a.width ?? ww;
      a.height = a.height ?? wh;
      delete a.hwnd;
    }
    try {
      return await vlmPerceive(a);
    } catch (err) {
      // classify failures and give the main model a clear next step
      const msg = String(err?.message ?? err);
      let hint;
      if (/llama-server exited|not become ready|not reachable|not found - install/i.test(msg))
        hint = "VLM server did not start. Fallback options: retry once (vlm_server start), check ~/.computer-use/config.json (vlm.profiles.<name>.model/mmproj paths), or fall back to get_screen_elements / ocr_screen / screenshot for perception.";
      else if (/VRAM|free VRAM/i.test(msg))
        hint = "Not enough VRAM for the VLM. Fallback options: close heavy apps, set a lower gpu_layers for this profile, switch to a smaller model profile, or fall back to get_screen_elements / screenshot.";
      else if (/model files missing/i.test(msg))
        hint = "VLM model files are not downloaded. See README 'VRAM and model recommendations' for download links, or fall back to get_screen_elements / screenshot meanwhile.";
      else if (/abort|timeout|timed out/i.test(msg))
        hint = "VLM request timed out. Fallback options: retry with a smaller region (width/height), use mode:'describe' instead of 'elements', or fall back to get_screen_elements / screenshot.";
      else if (/ECONNREFUSED|fetch failed/i.test(msg))
        hint = "VLM server unreachable. Fallback options: vlm_server start then retry, or fall back to get_screen_elements / screenshot.";
      else
        hint = "Fallback options: retry once, then fall back to get_screen_elements / ocr_screen / screenshot for perception.";
      throw new Error(`${msg}. ${hint}`);
    }
  }
  if (name === "vlm_server") {
    const cfg = resolveVlmConfig(args.profile);
    const action = args.action ?? "status";
    if (action === "status") return vlmServerStatus(cfg);
    if (action === "start") {
      await ensureVlmServer(cfg);
      return { ok: true, ...(await vlmServerStatus(cfg)) };
    }
    if (action === "stop") return stopVlmServer(cfg);
    throw new Error(`Unknown vlm_server action: ${action} (use status|start|stop)`);
  }
  if (MOUSE_TOOLS_WITH_HWND.has(name) && args.hwnd !== undefined) {
    const activation = await runAction("window_activate", { hwnd: args.hwnd });
    // Same fail-closed rule as click_element: never send input to a window that
    // could not be brought to the front.
    if (activation && activation.foreground === false) {
      const error = new Error(
        `window hwnd=${args.hwnd} could not be brought to the foreground, so ${name} was NOT sent (it would have landed on the window in front). ` +
          `A foreground window with a higher integrity level (elevated or protected) cannot be preempted. ` +
          `Close or minimize what is in front, or use a UI Automation action (perform_action / set_value / select_text) which works on occluded windows.`
      );
      error.code = "FOREGROUND_FAILED";
      throw error;
    }
    const rest = { ...args };
    delete rest.hwnd;
    return runAction(name, rest);
  }
  return runAction(name, args);
}

// ---------------------------------------------------------------------------
// VLM perception (local llama.cpp server, OpenAI-compatible API)
// ---------------------------------------------------------------------------
const CONFIG_PATH = path.join(os.homedir(), ".computer-use", "config.json");
const STATE_DIR = path.join(os.homedir(), ".computer-use");

const vlmProcesses = new Map();
const vlmStarts = new Map();

export function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    return {};
  }
}

// Resolve the effective VLM config for a profile name.
// Config shape:
//   {"vlm": {"default_profile": "qwen", "profiles": {"qwen": {backend, base_url, model, mmproj, ...}, "gemma": {...}}}}
// Legacy flat shape (vlm.base_url / vlm.model at top level) still works as the "default" profile.
export function resolveVlmConfig(profileName) {
  const all = loadConfig().vlm ?? {};
  const profiles = all.profiles ?? {};
  const pick = profileName || all.default_profile;
  let cfg = null;
  let profile = "default";
  if (pick && profiles[pick]) {
    cfg = { ...profiles[pick] };
    profile = pick;
  } else if (profiles.default) {
    cfg = { ...profiles.default };
  } else {
    cfg = { ...all };
    delete cfg.profiles;
    delete cfg.default_profile;
  }
  // global defaults applied to every profile
  if (cfg.idle_shutdown_ms === undefined) cfg.idle_shutdown_ms = all.idle_shutdown_ms ?? 300_000;
  cfg.profile = profile;
  return cfg;
}

// Per-profile state files so switching backends does not cross-contaminate
// pid/activity bookkeeping (default keeps legacy filenames).
function stateFiles(cfg) {
  const tag = cfg.profile === "default" ? "" : "-" + cfg.profile;
  return {
    pid: path.join(STATE_DIR, `vlm${tag}.pid`),
    activity: path.join(STATE_DIR, `vlm${tag}-activity`),
    laststop: path.join(STATE_DIR, `vlm${tag}-laststop`),
  };
}

// ---------------------------------------------------------------------------
// VLM server lifecycle: auto-start on demand, idle auto-shutdown.
// ---------------------------------------------------------------------------
async function vlmServerAliveOnce(cfg) {
  try {
    const r = await fetch(`${cfg.base_url}/models`, { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch {
    return false;
  }
}

async function vlmServerAlive(cfg) {
  // retry: llama-server may be busy right after a long inference
  for (let i = 0; i < 3; i++) {
    if (await vlmServerAliveOnce(cfg)) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

function touchActivity(cfg) {
  const { activity } = stateFiles(cfg);
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const now = new Date();
    fs.utimesSync(activity, now, now);
  } catch {
    try { fs.writeFileSync(activity, String(Date.now())); } catch {}
  }
}

// Lazy idle cleanup: node on Windows kills child processes when the parent
// exits (job object), so a detached watchdog cannot outlive the cli process.
// Instead we check staleness at the start of every vlm-related call and stop
// the server if it has been idle past the threshold. Continuous calls (within
// the idle window) reuse the running server.
export async function cleanupIdleServer(cfg) {
  const idleMs = Number(cfg.idle_shutdown_ms ?? 300_000);
  if (idleMs <= 0) return false; // keep-alive mode
  if (!(await vlmServerAliveOnce(cfg))) return false;
  // ollama backend: "alive" is ollama itself, not the model; only unload the
  // model when it is actually loaded - cheap to check via /api/ps
  if (cfg.backend === "ollama") {
    const loaded = await ollamaModelLoaded(cfg);
    if (!loaded) return false;
  }
  const last = (() => {
    try {
      return fs.existsSync(stateFiles(cfg).activity) ? fs.statSync(stateFiles(cfg).activity).mtimeMs : 0;
    } catch {
      return 0;
    }
  })();
  if (Date.now() - last > idleMs) {
    await stopVlmServer(cfg);
    return true;
  }
  return false;
}

async function findLlamaServer() {
  const byPath = await new Promise((resolve) => {
    execFile("where", ["llama-server"], { windowsHide: true }, (err, stdout) =>
      resolve(err ? "" : stdout.trim().split(/\r?\n/)[0])
    );
  });
  if (byPath) return byPath;
  const winget = await new Promise((resolve) => {
    execFile(
      "powershell",
      ["-NoProfile", "-Command", `Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages" -Recurse -Filter llama-server.exe -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName`],
      { windowsHide: true },
      (err, stdout) => resolve(err ? "" : stdout.trim())
    );
  });
  return winget || "";
}

async function findPidOnPort(port) {
  return new Promise((resolve) => {
    execFile(
      "netstat",
      ["-ano"],
      { windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return resolve(0);
        const m = stdout.split(/\r?\n/).find((l) => l.includes(`:${port}`) && l.includes("LISTENING"));
        const mm = m && m.trim().split(/\s+/).pop();
        resolve(mm ? Number(mm) : 0);
      }
    );
  });
}

export async function ensureVlmServer(cfg) {
  const profile = cfg.profile ?? "default";
  let starting = vlmStarts.get(profile);
  if (!starting) {
    starting = ensureVlmServerOnce(cfg);
    vlmStarts.set(profile, starting);
  }

  try {
    await starting;
  } finally {
    if (vlmStarts.get(profile) === starting) vlmStarts.delete(profile);
  }
}

async function ensureVlmServerOnce(cfg) {
  const baseUrl = cfg.base_url ?? "http://127.0.0.1:8080/v1";
  const port = new URL(baseUrl).port || 8080;

  // lazy idle cleanup: stop a stale server before (re)starting
  await cleanupIdleServer(cfg);

  // safety: avoid rapid start/stop cycles - the previous stop may still be
  // releasing VRAM (Vulkan driver cleanup), which caused system hangs before
  const { laststop } = stateFiles(cfg);
  try {
    const lastStop = Number(fs.readFileSync(laststop, "utf8").trim()) || 0;
    const wait = lastStop + 10_000 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  } catch {}

  if (cfg.backend === "ollama") {
    // external service (ollama serve): just wait until it answers
    const deadline = Date.now() + (cfg.start_timeout_ms ?? 30_000);
    while (Date.now() < deadline) {
      if (await vlmServerAliveOnce(cfg)) {
        touchActivity(cfg);
        return;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(`VLM backend '${cfg.profile}' (ollama) not reachable at ${cfg.base_url}`);
  }

  if (await vlmServerAlive(cfg)) {
    touchActivity(cfg);
    // adopt an existing server: record its pid so idle cleanup can
    // shut it down later (skipped if we cannot determine the pid)
    let adopted = 0;
    try {
      adopted = Number(fs.readFileSync(stateFiles(cfg).pid, "utf8").trim()) || 0;
    } catch {}
    if (!adopted) {
      const p = await findPidOnPort(port);
      if (p) {
        adopted = p;
        try { fs.writeFileSync(stateFiles(cfg).pid, String(p)); } catch {}
      }
    }
    return;
  }

  const bin = cfg.server_path || (await findLlamaServer());
  if (!bin) throw new Error("llama-server.exe not found - install llama.cpp or start the VLM server manually");

  // safety: refuse to start when VRAM is nearly exhausted (this previously
  // caused an OOM system hang with the 7B model + mmproj on a 16GB GPU).
  // With moderate headroom we auto-reduce GPU layers instead of refusing.
  const freeVramMb = await freeVramMB();
  const gpuLayers = Number(cfg.gpu_layers ?? 99);
  if (freeVramMb >= 0 && freeVramMb < 4096) {
    throw new Error(
      `Not enough free VRAM to start the VLM server (only ${Math.round(freeVramMb / 1024)}GB free). ` +
      `Fallback options: close some applications, reduce vlm.profiles.<profile>.gpu_layers, ` +
      `or switch to a smaller model profile (e.g. Qwen2.5-VL-3B) - see README VRAM table.`
    );
  }
  let effectiveGpuLayers = gpuLayers;
  if (freeVramMb >= 0 && freeVramMb < 6144 && gpuLayers > 40) {
    // ~5GB free: offload fewer layers to GPU so the model fits with headroom
    effectiveGpuLayers = Math.floor(gpuLayers / 2);
    try {
      fs.appendFileSync(
        path.join(STATE_DIR, "vlm.log"),
        `${new Date().toISOString()} low VRAM (${Math.round(freeVramMb / 1024)}GB free): reduced -ngl ${gpuLayers} -> ${effectiveGpuLayers}\n`
      );
    } catch {}
  }

  const modelsDir = path.join(os.homedir(), ".computer-use", "models");
  const model = cfg.model ?? path.join(modelsDir, "Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf");
  const mmproj = cfg.mmproj ?? path.join(modelsDir, "mmproj-Qwen2.5-VL-7B-Instruct-f16.gguf");
  if (!fs.existsSync(model) || !fs.existsSync(mmproj)) {
    throw new Error(`VLM model files missing:\n  ${model}\n  ${mmproj}\nDownload them first - see README`);
  }

  const args = [
    "-m", model,
    "--mmproj", mmproj,
    "--host", "127.0.0.1",
    "--port", String(port),
    "-ngl", String(effectiveGpuLayers),
    "-c", String(cfg.ctx_size ?? 8192),
    "--log-file", path.join(STATE_DIR, "models", "llama-server.log"),
  ];
  if (cfg.extra_args) args.push(...cfg.extra_args);

  const serverProcess = spawn(bin, args, { windowsHide: true, stdio: "ignore", detached: true });
  const profile = cfg.profile ?? "default";
  let spawnError = null;
  vlmProcesses.set(profile, serverProcess);
  serverProcess.once("exit", () => {
    if (vlmProcesses.get(profile) === serverProcess) vlmProcesses.delete(profile);
  });
  serverProcess.once("error", (error) => {
    spawnError = error;
    if (vlmProcesses.get(profile) === serverProcess) vlmProcesses.delete(profile);
  });
  serverProcess.unref();
  if (serverProcess.pid) {
    try { fs.writeFileSync(stateFiles(cfg).pid, String(serverProcess.pid)); } catch {}
  }
  touchActivity(cfg);

  // wait for readiness (a server started by a concurrent caller also counts)
  const deadline = Date.now() + (cfg.start_timeout_ms ?? 180_000);
  while (Date.now() < deadline) {
    if (await vlmServerAliveOnce(cfg)) {
      touchActivity(cfg);
      return;
    }
    if (spawnError || serverProcess.exitCode !== null) {
      // our spawn died; if nothing else took the port, fail
      if (!(await vlmServerAliveOnce(cfg))) {
        const reason = spawnError
          ? `failed to start: ${spawnError.message}`
          : `exited with code ${serverProcess.exitCode}`;
        throw new Error(`llama-server ${reason} - check ~/.computer-use/models/llama-server.log`);
      }
      return;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`VLM server did not become ready within ${cfg.start_timeout_ms ?? 180_000}ms on port ${port}`);
}

async function freeVramMB() {
  return new Promise((resolve) => {
    execFile(
      "nvidia-smi",
      ["--query-gpu=memory.free,memory.total", "--format=csv,noheader,nounits"],
      { windowsHide: true, timeout: 8000 },
      (err, stdout) => {
        if (err) return resolve(-1); // not NVIDIA or nvidia-smi unavailable - skip check
        const m = stdout.trim().match(/(\d+),\s*(\d+)/);
        resolve(m ? Number(m[1]) : -1);
      }
    );
  });
}

async function ollamaModelLoaded(cfg) {
  try {
    const base = (cfg.base_url ?? "http://127.0.0.1:11434/v1").replace(/\/v1$/, "");
    const r = await fetch(`${base}/api/ps`, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) return false;
    const d = await r.json();
    return (d.models ?? []).some((m) => m.name === cfg.model || m.name.startsWith(`${cfg.model}:`));
  } catch {
    return false;
  }
}

async function stopVlmServer(cfg) {
  if (cfg.backend === "ollama") {
    // unload the model from the ollama runtime to free VRAM quickly
    let stopped = false;
    if (cfg.model) {
      try {
        await new Promise((resolve) => {
          execFile("ollama", ["stop", cfg.model], { windowsHide: true, timeout: 30_000 }, (err) => {
            stopped = !err;
            resolve();
          });
        });
      } catch {}
    }
    return { ok: true, was_running: stopped, note: "ollama model unloaded" };
  }
  const baseUrl = cfg.base_url ?? "http://127.0.0.1:8080/v1";
  const port = new URL(baseUrl).port || 8080;
  const { pid: pidFile, laststop } = stateFiles(cfg);
  let stopped = false;
  const killPid = (pid) => {
    try {
      process.kill(pid, "SIGKILL");
      return true;
    } catch {
      return false;
    }
  };
  // 1. kill our spawned child if any
  const profile = cfg.profile ?? "default";
  const serverProcess = vlmProcesses.get(profile);
  if (serverProcess && serverProcess.exitCode === null) {
    try {
      serverProcess.kill();
      stopped = true;
    } catch {}
  }
  if (vlmProcesses.get(profile) === serverProcess) vlmProcesses.delete(profile);
  // 2. kill the recorded pid (may be from another cli process)
  try {
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    if (pid) {
      if (killPid(pid)) stopped = true;
      fs.rmSync(pidFile, { force: true });
    }
  } catch {}
  // 3. fall back to whoever listens on the port
  if (await vlmServerAlive(cfg)) {
    const pid = await findPidOnPort(port);
    if (pid) {
      if (killPid(pid)) stopped = true;
      fs.rmSync(pidFile, { force: true });
    }
  }
  // record stop time so a follow-up start waits for VRAM to be released
  try { fs.writeFileSync(laststop, String(Date.now())); } catch {}
  return { ok: true, was_running: stopped };
}

export async function vlmServerStatus(cfg) {
  await cleanupIdleServer(cfg); // status also triggers lazy cleanup
  const alive = await vlmServerAlive(cfg);
  let pid = 0;
  try { pid = Number(fs.readFileSync(stateFiles(cfg).pid, "utf8").trim()) || 0; } catch {}
  let model = "";
  let running = alive;
  if (alive) {
    if (cfg.backend === "ollama") {
      // ollama: report which models are actually loaded in the runtime
      try {
        const base = (cfg.base_url ?? "http://127.0.0.1:11434/v1").replace(/\/v1$/, "");
        const r = await fetch(`${base}/api/ps`, { signal: AbortSignal.timeout(3000) });
        const d = await r.json();
        const loaded = (d.models ?? []).map((m) => m.name);
        model = loaded.join(", ");
        running = loaded.some((m) => m === cfg.model || m.startsWith(`${cfg.model}:`));
      } catch {}
    } else {
      try {
        const r = await fetch(`${cfg.base_url ?? "http://127.0.0.1:8080/v1"}/models`, { signal: AbortSignal.timeout(3000) });
        const d = await r.json();
        model = d.models?.[0]?.model ?? d.data?.[0]?.id ?? "";
      } catch {}
    }
  }
  const idleMs = Number(cfg.idle_shutdown_ms ?? 300_000);
  return {
    profile: cfg.profile,
    backend: cfg.backend ?? "llamacpp",
    running,
    pid: alive ? (pid || "unknown") : 0,
    model: alive ? model : "",
    idle_shutdown_ms: idleMs > 0 ? idleMs : "off (keep-alive)",
  };
}

const ELEMENTS_PROMPT = `You are a computer-use perception model. Analyze the screenshot and list the UI elements relevant for interaction.
Return STRICT JSON only, no markdown:
{"elements":[{"name":"...","type":"button|text|input|menu|icon|link|other","x":center_x,"y":center_y,"width":w,"height":h,"description":"short note"}]}
Rules: coordinates are in pixels of the provided image; only include interactive or visually important elements; max 20 elements; keep names short.`;

const DESCRIBE_PROMPT = "Describe what is visible in this screenshot in 3-5 concise sentences. Mention text, layout, and any notable state (dialogs, errors, loading).";

async function vlmPerceive(args) {
  const cfg = resolveVlmConfig(args.profile);
  const baseUrl = cfg.base_url ?? "http://127.0.0.1:8080/v1";
  const model = cfg.model ?? "qwen2.5-vl";
  const mode = args.mode ?? "elements";

  // auto-start the VLM server if it is not running (idle cleanup will stop it later)
  await ensureVlmServer(cfg);

  // 1. screenshot the region to a temp PNG (or use a provided image file)
  let tmp = null;
  let imagePath = args.path;
  const region = {};
  for (const k of ["x", "y", "width", "height"]) if (args[k] !== undefined) region[k] = args[k];
  if (!imagePath) {
    tmp = path.join(os.tmpdir(), `cu-vlm-${Date.now()}.png`);
    await runAction("screenshot", { ...region, path: tmp });
    imagePath = tmp;
  } else if (!fs.existsSync(imagePath)) {
    throw new Error(`image file not found: ${imagePath}`);
  }

  // downscale large image files so the VLM stays fast (ollama/llama.cpp rescale,
  // but a 12MP photo makes prompt encoding slow and blows up base64 transfer)
  if (args.path && fs.statSync(imagePath).size > 1_500_000) {
    try {
      const scaled = path.join(os.tmpdir(), `cu-vlm-scaled-${Date.now()}.jpg`);
      await new Promise((resolve, reject) => {
        execFile(
          "ffmpeg",
          ["-y", "-i", imagePath, "-vf", "scale='min(1280,iw)':'-2'", scaled],
          { windowsHide: true, timeout: 60_000 },
          (err) => (err ? reject(err) : resolve())
        );
      });
      if (tmp) fs.rmSync(tmp, { force: true });
      tmp = scaled;
      imagePath = scaled;
    } catch {
      // keep the original if ffmpeg is unavailable or fails
    }
  }

  const b64 = fs.readFileSync(imagePath, "base64");
  if (tmp) fs.rmSync(tmp, { force: true });

  // 2. build prompt
  const prompt =
    args.prompt ??
    (mode === "describe"
      ? DESCRIBE_PROMPT
      : ELEMENTS_PROMPT + `\nImage origin maps to screen pixel (${region.x ?? 0}, ${region.y ?? 0}); coordinates in the image are relative to the image.`);

  // 3. call OpenAI-compatible chat completions
  const resp = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: prompt },
            { type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } },
          ],
        },
      ],
      temperature: 0.1,
      max_tokens: cfg.max_tokens ?? 1500,
    }),
    signal: AbortSignal.timeout(cfg.timeout_ms ?? 180_000),
  });
  if (!resp.ok) {
    const body = (await resp.text()).slice(0, 300);
    throw new Error(`VLM server error ${resp.status}: ${body}`);
  }
  const data = await resp.json();
  const text = data.choices?.[0]?.message?.content ?? "";

  // reset the idle-shutdown timer after every successful call
  touchActivity(cfg);

  const result = { model: data.model ?? model, mode, text };
  if (mode === "elements") {
    try {
      const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
      const jsonStr = fenced ? fenced[1] : text.match(/\{[\s\S]*\}/)?.[0];
      if (jsonStr) {
        const parsed = JSON.parse(jsonStr);
        const list = parsed.elements ?? parsed;
        if (Array.isArray(list)) {
          // translate image-relative coords to screen (physical pixel) coords
          // and emit the SAME element shape as get_ui_tree so the main model
          // can handle both uniformly: {id, parent, path, name, type, rect:[l,t,r,b], enabled, clickable}
          const ox = region.x ?? 0;
          const oy = region.y ?? 0;
          result.elements = list.map((e, i) => {
            const x = Math.round((e.x ?? 0) + ox);
            const y = Math.round((e.y ?? 0) + oy);
            const w = Math.round(e.width ?? 0);
            const h = Math.round(e.height ?? 0);
            return {
              id: i,
              parent: -1,
              path: null,
              name: e.name ?? "",
              type: e.type ?? "other",
              rect: [x, y, x + w, y + h],
              enabled: true,
              clickable: null,
              description: e.description ?? "",
            };
          });
        }
      }
    } catch {
      // keep raw text if JSON parsing fails
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Tool schemas (shared by MCP server and pi extension)
// ---------------------------------------------------------------------------
const posXY = { x: { type: "integer", description: "Absolute X coordinate" }, y: { type: "integer", description: "Absolute Y coordinate" } };

export const TOOLS = [
  {
    name: "screen_info",
    label: "Screen Info",
    description:
      "Display layout: virtual screen bounds, primary size, cursor position, foreground window. window_list already reports screen + cursor, so use this only when you need the primary-screen size.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "screenshot",
    label: "Screenshot",
    description:
      "Capture the screen (or ONE window with hwnd) and ATTACH the PNG to this result, so you can see it with no second tool call. Use it when the UI tree is empty or useless (games, images, custom-painted UI); for standard apps prefer get_ui_tree, which is pixel-accurate and far cheaper. With hwnd the capture uses PrintWindow, so an occluded window still renders, and x/y/width/height crop RELATIVE TO THE WINDOW's top-left - an out-of-bounds crop is an error, never a silent full capture. Large captures are downscaled and the result reports image.scale: take coordinates from the UIA rect, not from the picture.",
    parameters: {
      type: "object",
      properties: {
        hwnd: { type: "integer", description: "Capture this window instead of the screen (occluded windows included)" },
        x: { type: "integer", description: "Crop region left (default: virtual screen left)" },
        y: { type: "integer", description: "Crop region top (default: virtual screen top)" },
        width: { type: "integer", description: "Crop region width" },
        height: { type: "integer", description: "Crop region height" },
        path: { type: "string", description: "Optional output file path" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mouse_move",
    label: "Mouse Move",
    description: "Move the mouse cursor to absolute (x, y) or relative (dx, dy) coordinates. With relative:true the move is emitted as SendInput relative deltas (raw input) - required for pointer-locked apps/games where SetCursorPos does not rotate the camera.",
    parameters: {
      type: "object",
      properties: {
        ...posXY,
        dx: { type: "integer", description: "Relative X offset (used when x is absent; with relative:true this is the raw delta)" },
        dy: { type: "integer", description: "Relative Y offset (used when y is absent; with relative:true this is the raw delta)" },
        relative: { type: "boolean", description: "Emit SendInput relative-move deltas (dx/dy), spread over duration_ms - feeds raw input so pointer-locked games receive look deltas" },
        duration_ms: { type: "integer", description: "Move duration in ms for relative mode (default 120); absolute mode: pause after moving" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mouse_click",
    label: "Mouse Click",
    description: "Click a mouse button, optionally after moving to (x, y) first. Supports double-click via clicks: 2.",
    parameters: {
      type: "object",
      properties: {
        ...posXY,
        button: { type: "string", enum: ["left", "right", "middle"], description: "Button (default: left)" },
        hwnd: { type: "integer", description: "Optional window handle: bring this window to the foreground first. If it cannot be focused the click is NOT sent (FOREGROUND_FAILED)" },
        clicks: { type: "integer", description: "1 = single, 2 = double click" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mouse_down",
    label: "Mouse Down",
    description: "Press and hold a mouse button (for drag operations; pair with mouse_up).",
    parameters: {
      type: "object",
      properties: {
        ...posXY,
        button: { type: "string", enum: ["left", "right", "middle"], description: "Button (default: left)" },
        hwnd: { type: "integer", description: "Optional window handle: bring this window to the foreground before the action" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mouse_up",
    label: "Mouse Up",
    description: "Release a held mouse button (pairs with mouse_down).",
    parameters: {
      type: "object",
      properties: {
        ...posXY,
        button: { type: "string", enum: ["left", "right", "middle"], description: "Button (default: left)" },
        hwnd: { type: "integer", description: "Optional window handle: bring this window to the foreground before the action" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mouse_scroll",
    label: "Mouse Scroll",
    description: "Scroll the mouse wheel. dy > 0 scrolls up, dy < 0 scrolls down; dx for horizontal.",
    parameters: {
      type: "object",
      properties: {
        dx: { type: "integer", description: "Horizontal scroll ticks" },
        dy: { type: "integer", description: "Vertical scroll ticks" },
        times: { type: "integer", description: "Repeat count" },
        hwnd: { type: "integer", description: "Optional window handle: bring this window to the foreground before the action" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mouse_drag",
    label: "Mouse Drag",
    description: "Drag with the left button from (from_x, from_y) to (to_x, to_y) over duration_ms.",
    parameters: {
      type: "object",
      properties: {
        from_x: { type: "integer", description: "Start X" },
        from_y: { type: "integer", description: "Start Y" },
        to_x: { type: "integer", description: "End X" },
        to_y: { type: "integer", description: "End Y" },
        duration_ms: { type: "integer", description: "Drag duration (default 300)" },
        hwnd: { type: "integer", description: "Optional window handle: bring this window to the foreground before the drag" },
      },
      required: ["from_x", "from_y", "to_x", "to_y"],
      additionalProperties: false,
    },
  },
  {
    name: "key_type",
    label: "Key Type",
    description: "Type text as if from the keyboard (Unicode-safe: Chinese, emoji etc. work). Input goes to the foreground window: pass hwnd to name the intended window, and the call fails instead of typing into another window when it cannot be focused.",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "Text to type" },
        interval_ms: { type: "integer", description: "Delay between keystrokes (default 5)" },
        hwnd: { type: "integer", description: "Window that must be focused before typing - always pass it: without hwnd the text goes to whatever window happens to be in front" },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "key_press",
    label: "Key Press",
    description:
      "Press a key or key combination, e.g. keys: ['ctrl','c'] for copy, ['alt','tab'] to switch windows. Known names: ctrl, shift, alt, win, enter, tab, esc, backspace, space, up/down/left/right, home, end, pageup, pagedown, delete, insert, f1-f12, or single characters a-z / 0-9. Pass hwnd to require a specific window to be focused first.",
    parameters: {
      type: "object",
      properties: {
        keys: { type: "array", items: { type: "string" }, description: "Keys pressed together" },
        key: { type: "string", description: "Single key (alternative to keys)" },
        hwnd: { type: "integer", description: "Window that must be focused before pressing - always pass it: without hwnd the keys go to whatever window happens to be in front" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "key_down",
    label: "Key Down",
    description: "Press and hold a key (pair with key_up for advanced sequences).",
    parameters: {
      type: "object",
      properties: { key: { type: "string", description: "Key name" } },
      required: ["key"],
      additionalProperties: false,
    },
  },
  {
    name: "key_up",
    label: "Key Up",
    description: "Release a held key.",
    parameters: {
      type: "object",
      properties: { key: { type: "string", description: "Key name" } },
      required: ["key"],
      additionalProperties: false,
    },
  },
  {
    name: "clipboard_read",
    label: "Clipboard Read",
    description: "Read the current text content of the Windows clipboard.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "clipboard_write",
    label: "Clipboard Write",
    description: "Write text to the Windows clipboard.",
    parameters: {
      type: "object",
      properties: { text: { type: "string", description: "Text to put on the clipboard" } },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "window_list",
    label: "Window List",
    description:
      "List drivable top-level windows with hwnd, title, pid, process_name, rect, class, foreground and z_order (0 = topmost), plus the virtual screen bounds and cursor position. Rows are in z-order, so the first match is the one on top. Identify a window by hwnd or exact title, never by pid: one process can own several windows, and a UWP app (class ApplicationFrameWindow) is owned by ApplicationFrameHost rather than by the app itself. Omitted by default because they cannot be seen or driven: minimized windows (bogus off-screen rect), shell surfaces (desktop/taskbar classes) and full-screen click-through overlays such as Windows 'Click to Do' - pass include_minimized / include_shell to list them.",
    parameters: {
      type: "object",
      properties: {
        include_minimized: { type: "boolean", description: "Include minimized windows (default false)" },
        include_shell: { type: "boolean", description: "Include desktop shell windows and full-screen click-through overlays (default false)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "window_activate",
    label: "Window Activate",
    description: "Bring a window to the foreground by title substring or hwnd. Ordinary windows are pre-empted reliably even when another app owns the foreground; the result says foreground:true/false, and false means it could not be taken (an elevated or protected window is in front) - in that case drive the window through UI Automation (perform_action / set_value / select_text) instead of pixels.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Title substring (case-insensitive)" },
        hwnd: { type: "integer", description: "Window handle from window_list" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_ui_tree",
    label: "Get UI Tree",
    description:
      "PREFER THIS over screenshot for standard desktop apps: the accessibility tree of a window as a flat list, pixel-accurate and token-cheap. Each element carries id, parent, path, automation_id (stable - prefer it for locators), name, type, rect [left,top,right,bottom], enabled, clickable, plus VALUE AND STATE so an action can be verified without looking at a picture. Read `text` for what the element shows: it is the ValuePattern content when the element has one, otherwise its name, so a single field works for a text box, a label and a Calculator display alike. `value` (capped at 200 chars, value_truncated when longer), editable, toggle_state, expanded and selected are there too; a password field reports password:true and no value. Decorative nodes are dropped by default; summary:true gives a compact high-level structure. Pass the previous call's hash to get changed:false and an empty elements array when nothing moved (the hash covers values and states, so a successful write always changes it). Fall back to screenshot when the tree is empty or useless (games, custom-painted UI).",
    parameters: {
      type: "object",
      properties: {
        hwnd: { type: "integer", description: "Window handle (default: foreground window)" },
        scope: { type: "string", enum: ["foreground", "desktop"], description: "Tree root: foreground window (default) or whole desktop" },
        max_depth: { type: "integer", description: "Max tree depth (default 6)" },
        max_elements: { type: "integer", description: "Max elements returned (default 150)" },
        max_walk: { type: "integer", description: "Max nodes walked (default 3000)" },
        filter: { type: "string", description: "Comma list: clickable, enabled, named, visible, or control types e.g. 'Button,MenuItem'" },
        summary: { type: "boolean", description: "Compact mode: high-level containers + clickable/named leaves only" },
        include_ids: { type: "boolean", description: "Also include the control class name (automation_id is always included)" },
        include_values: { type: "boolean", description: "Include value/state fields (default true); set false for a leaner tree on very large windows" },
        hash: { type: "string", description: "Hash from a previous call; if unchanged, elements are omitted" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_ui_element",
    label: "Get UI Element",
    description:
      "PROBE: locate a UI element by locator and return its fresh geometry plus value/state, including `text` (what the element shows). A miss returns {found:false} as a SUCCESS, not an error - it tells you whether the element exists, not that you may act on it. Prefer automation_id (stable across layout changes); path (e.g. '0.2.5.1') only holds within the observation that produced it; name (+ optional type) is the last resort. Click using the returned rect centre rather than stale coordinates.",
    parameters: {
      type: "object",
      properties: {
        hwnd: { type: "integer", description: "Window handle (default: foreground window)" },
        path: { type: "string", description: "Stable index path from get_ui_tree, e.g. '0.2.5.1'" },
        automation_id: { type: "string", description: "AutomationId to match" },
        name: { type: "string", description: "Exact element name to match" },
        type: { type: "string", description: "Control type to narrow the match (e.g. Button)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_screen_elements",
    label: "Get Screen Elements",
    description:
      "Fused perception: UI Automation tree + OCR in one call. UIA elements get OCR text filled in when their Name is empty (common for custom-painted text), and OCR lines not covered by any element come back as ocr_only. Both arrays are in the same physical-pixel space as get_ui_tree rects (the result says coordinate_space), so an ocr_only box can be clicked by its centre. Use when a window mixes standard controls with text UIA cannot see; more expensive than get_ui_tree alone.",
    parameters: {
      type: "object",
      properties: {
        hwnd: { type: "integer", description: "Window handle (default: foreground window)" },
        lang: { type: "string", description: "OCR language tag, e.g. zh-Hans (default: user profile languages). The result reports ocr_language, so mangled text tells you what to retry with." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "vlm_perceive",
    label: "VLM Perceive",
    description: "Visual perception via a local vision-language model (llama.cpp server, OpenAI-compatible). Screenshots a region and asks the VLM to describe it or list UI elements with positions. Use only when get_ui_tree / get_screen_elements fail (games, charts, custom UI). Requires a VLM server running - see README.",
    parameters: {
      type: "object",
      properties: {
        profile: { type: "string", description: "VLM backend profile from ~/.computer-use/config.json (default: default_profile)" },
        path: { type: "string", description: "Analyze an existing image file instead of the screen (large files are auto-downscaled)" },
        x: { type: "integer", description: "Region left (default: full screen)" },
        y: { type: "integer", description: "Region top (default: full screen)" },
        width: { type: "integer", description: "Region width" },
        height: { type: "integer", description: "Region height" },
        mode: { type: "string", enum: ["elements", "describe"], description: "elements = JSON UI element list with positions (default); describe = free-form description" },
        prompt: { type: "string", description: "Custom prompt (overrides mode defaults)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ocr_screen",
    label: "OCR Screen",
    description:
      "Recognize text on screen (or in a region) with the built-in Windows OCR engine and return lines with bounding boxes. Boxes are in the same physical-pixel screen space as get_ui_tree rects (the result says coordinate_space), so a line's box can be clicked by its centre; OCR of an image FILE instead reports image-pixels. Cheaper than a screenshot when only text matters; use it when the UI tree cannot see the text (images, games, custom-painted UI).",
    parameters: {
      type: "object",
      properties: {
        x: { type: "integer", description: "Region left" },
        y: { type: "integer", description: "Region top" },
        width: { type: "integer", description: "Region width" },
        height: { type: "integer", description: "Region height" },
        path: { type: "string", description: "OCR an existing image file instead of the screen" },
        lang: { type: "string", description: "OCR language tag, e.g. zh-Hans (default: user profile languages)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "click_element",
    label: "Click Element",
    description:
      "Click a UI element by locator in one call - use this instead of get_ui_element + mouse_click. Locator priority: automation_id > path (valid only for the observation that produced it) > name+type. located carries the element's value/state at click time, after carries it right after the click (a toggle flips, a button may rename itself); effects on OTHER elements still need a fresh observation, and a button that ADDS something (a new tab, a new row) reports only its own state in after - re-observe to see what appeared. Fail-closed: if the element's window is not in front the click is NOT sent and you get FOREGROUND_FAILED - use perform_action {action:'invoke'}, which works on occluded windows.",
    parameters: {
      type: "object",
      properties: {
        hwnd: { type: "integer", description: "Window handle (default: foreground window)" },
        path: { type: "string", description: "Stable index path from get_ui_tree, e.g. '0.2.5.1'" },
        automation_id: { type: "string", description: "AutomationId to match" },
        name: { type: "string", description: "Exact element name to match" },
        type: { type: "string", description: "Control type to narrow the match (e.g. Button)" },
        button: { type: "string", enum: ["left", "right", "middle"], description: "Mouse button (default: left)" },
        clicks: { type: "integer", description: "1 = single, 2 = double click" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "window_state",
    label: "Window State",
    description:
      "One observation of a window: identity (hwnd, title) plus its accessibility tree (elements carry automation_id, value and state). With screenshot:true the window image is attached to the result too, occluded windows included. Prefer this over separate window_list + get_ui_tree + screenshot calls when you are about to act on one window.",
    parameters: {
      type: "object",
      properties: {
        hwnd: { type: "integer", description: "Target window (default: foreground window)" },
        summary: { type: "boolean", description: "Compact tree: high-level containers + clickable/named leaves only" },
        filter: { type: "string", description: "Comma list: clickable, enabled, named, visible, or control types" },
        max_elements: { type: "integer", description: "Element cap (default 120)" },
        max_depth: { type: "integer", description: "Depth cap (default 6)" },
        screenshot: { type: "boolean", description: "Also capture the window image (PrintWindow, occluded-safe)" },
        hash: { type: "string", description: "Previous tree hash; unchanged trees return changed:false" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "set_value",
    label: "Set Value",
    description:
      "Replace an editable element's value through UI Automation in one call - no click, no keystrokes, works on occluded windows. Use it for text fields, search boxes, combo entries and spin boxes instead of click_element + key_type. Returns the value READ BACK from the control: matched:true means it equals what you wrote, matched:false means the app refused or rewrote it, so continue from the returned value. A read-only element fails with an explicit error.",
    parameters: {
      type: "object",
      properties: {
        hwnd: { type: "integer", description: "Window handle (default: foreground window)" },
        path: { type: "string", description: "Stable index path from get_ui_tree, e.g. '0.2.5.1'" },
        automation_id: { type: "string", description: "AutomationId to match" },
        name: { type: "string", description: "Exact element name to match" },
        type: { type: "string", description: "Control type to narrow the match (e.g. Edit)" },
        value: { type: "string", description: "Replacement value" },
      },
      required: ["value"],
      additionalProperties: false,
    },
  },
  {
    name: "perform_action",
    label: "Perform Action",
    description:
      "Invoke a UI Automation pattern on an element instead of clicking pixels: invoke (press a button/menu item), expand/collapse (tree, combo box), toggle (checkbox), select (list or tab item), focus, scroll-up/down/left/right. Moves no mouse and works on occluded windows; on failure the error lists the patterns the element does support. Returns state: the element's text/value/toggle_state/expanded/selected/focused AFTER the action, so verifying it needs no extra observation call.",
    parameters: {
      type: "object",
      properties: {
        hwnd: { type: "integer", description: "Window handle (default: foreground window)" },
        path: { type: "string", description: "Stable index path from get_ui_tree, e.g. '0.2.5.1'" },
        automation_id: { type: "string", description: "AutomationId to match" },
        name: { type: "string", description: "Exact element name to match" },
        type: { type: "string", description: "Control type to narrow the match (e.g. Button)" },
        action: {
          type: "string",
          enum: ["invoke", "expand", "collapse", "toggle", "select", "focus", "scroll-up", "scroll-down", "scroll-left", "scroll-right"],
          description: "Accessibility action to perform",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "select_text",
    label: "Select Text",
    description:
      "Select a substring inside a text-bearing element through TextPattern (find + select), returning the selected text plus where it sits (offset/length) and a preview of the document, so the selection can be verified without the clipboard. Use it before copy, or to replace a field's content precisely without dragging the mouse.",
    parameters: {
      type: "object",
      properties: {
        hwnd: { type: "integer", description: "Window handle (default: foreground window)" },
        path: { type: "string", description: "Stable index path from get_ui_tree" },
        automation_id: { type: "string", description: "AutomationId to match" },
        name: { type: "string", description: "Exact element name to match" },
        type: { type: "string", description: "Control type to narrow the match" },
        text: { type: "string", description: "Substring to find and select" },
        ignore_case: { type: "boolean", description: "Case-insensitive match (default false)" },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "paste",
    label: "Paste Text",
    description:
      "Insert text atomically through the clipboard (Ctrl+V), then restore the previous clipboard content. Prefer this over key_type for multi-line text, CJK, and editors that submit on Enter: one insertion instead of N keystrokes. It writes the clipboard internally and puts the old content back (the result reports clipboard_restored), so it is an INPUT tool, not a way to verify anything - verify by reading the element's text.",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "Text to paste" },
        hwnd: { type: "integer", description: "Optional window to activate first (the paste goes to the focused control)" },
        settle_ms: { type: "integer", description: "Wait before restoring the clipboard (default 250)" },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "vlm_server",
    label: "VLM Server",
    description:
      "Manage the local VLM server lifecycle: status / start / stop. The server auto-starts when vlm_perceive is called and auto-stops after an idle timeout (config vlm.idle_shutdown_ms, default 60000ms; 0 = keep alive) to free VRAM. Use status to check whether it is running.",
    parameters: {
      type: "object",
      properties: {
        profile: { type: "string", description: "VLM backend profile (default: default_profile)" },
        action: { type: "string", enum: ["status", "start", "stop"], description: "status (default) | start | stop" },
      },
      additionalProperties: false,
    },
  },
];

export const TOOL_MAP = Object.fromEntries(TOOLS.map((t) => [t.name, t]));

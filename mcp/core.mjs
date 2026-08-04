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
  const { stdout } = await spawnControl({ action, args });
  const line = stdout.split("\n").map((s) => s.trim()).find((s) => s.startsWith("{"));
  if (!line) throw new Error(`No JSON output from control.ps1 (action=${action})`);
  const res = JSON.parse(line);
  if (!res.ok) throw new Error(res.error || `Action ${action} failed`);
  return res.data;
}

// High-level composite tools (implemented in Node by chaining core actions).
export async function runTool(name, args = {}) {
  if (name === "click_element") {
    const loc = await runAction("get_ui_element", {
      hwnd: args.hwnd,
      path: args.path,
      automation_id: args.automation_id,
      name: args.name,
      type: args.type,
    });
    if (!loc.found) {
      throw new Error(
        `Element not found (path=${args.path ?? "-"} automation_id=${args.automation_id ?? "-"} name=${args.name ?? "-"}). Suggestions: re-run get_ui_tree (UI may have changed), try a different locator (path > automation_id > name+type), or fall back to ocr_screen/screenshot.`
      );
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
    return { located: loc, clicked: click };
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
  return runAction(name, args);
}

// ---------------------------------------------------------------------------
// VLM perception (local llama.cpp server, OpenAI-compatible API)
// ---------------------------------------------------------------------------
const CONFIG_PATH = path.join(os.homedir(), ".computer-use", "config.json");
const STATE_DIR = path.join(os.homedir(), ".computer-use");

let vlmProc = null; // llama-server child spawned by this process (MCP server mode)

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

  vlmProc = spawn(bin, args, { windowsHide: true, stdio: "ignore", detached: true });
  vlmProc.unref();
  try { fs.writeFileSync(stateFiles(cfg).pid, String(vlmProc.pid)); } catch {}
  touchActivity(cfg);

  // wait for readiness (a server started by a concurrent caller also counts)
  const deadline = Date.now() + (cfg.start_timeout_ms ?? 180_000);
  while (Date.now() < deadline) {
    if (await vlmServerAliveOnce(cfg)) {
      touchActivity(cfg);
      return;
    }
    if (vlmProc.exitCode !== null) {
      // our spawn died; if nothing else took the port, fail
      if (!(await vlmServerAliveOnce(cfg))) {
        throw new Error(`llama-server exited with code ${vlmProc.exitCode} - check ~/.computer-use/models/llama-server.log`);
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
  if (vlmProc && vlmProc.exitCode === null) {
    try {
      vlmProc.kill();
      stopped = true;
    } catch {}
    vlmProc = null;
  }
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
      "Get the current display layout: virtual screen bounds (all monitors), primary screen size, cursor position, and foreground window title/hwnd. Call this first to learn the coordinate system before moving the mouse.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "screenshot",
    label: "Screenshot",
    description:
      "Capture the screen (default: full virtual screen across all monitors) and save a PNG. Optionally crop a region with x/y/width/height. Returns the absolute PNG path and dimensions - read the file to see the image.",
    parameters: {
      type: "object",
      properties: {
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
    description: "Move the mouse cursor to absolute (x, y) or relative (dx, dy) coordinates.",
    parameters: {
      type: "object",
      properties: {
        ...posXY,
        dx: { type: "integer", description: "Relative X offset (used when x is absent)" },
        dy: { type: "integer", description: "Relative Y offset (used when y is absent)" },
        duration_ms: { type: "integer", description: "Pause after moving (ms)" },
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
      },
      required: ["from_x", "from_y", "to_x", "to_y"],
      additionalProperties: false,
    },
  },
  {
    name: "key_type",
    label: "Key Type",
    description: "Type text as if from the keyboard (Unicode-safe: Chinese, emoji etc. work). The active window receives the input.",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "Text to type" },
        interval_ms: { type: "integer", description: "Delay between keystrokes (default 5)" },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "key_press",
    label: "Key Press",
    description:
      "Press a key or key combination, e.g. keys: ['ctrl','c'] for copy, ['alt','tab'] to switch windows. Known names: ctrl, shift, alt, win, enter, tab, esc, backspace, space, up/down/left/right, home, end, pageup, pagedown, delete, insert, f1-f12, or single characters a-z / 0-9.",
    parameters: {
      type: "object",
      properties: {
        keys: { type: "array", items: { type: "string" }, description: "Keys pressed together" },
        key: { type: "string", description: "Single key (alternative to keys)" },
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
    description: "List visible windows with their titles, hwnds, pids and screen rectangles. Useful to find a window to activate.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "window_activate",
    label: "Window Activate",
    description: "Bring a window to the foreground by title substring or hwnd.",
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
      "Get the accessibility tree (UI Automation) of a window as a flat list: id, parent, path (stable index path like 0.2.5.1), name, type, rect [left,top,right,bottom], enabled, clickable. Fast, token-cheap and pixel-accurate - prefer this over screenshot for standard desktop apps. By default decorative nodes (no name, not clickable, not a container) are dropped; use filter for strict control, or summary:true for a compact high-level structure. stats shows walked/clickable/named counts. Pass the previous call's hash to skip the element list when nothing changed (changed:false, elements:[]). Fall back to screenshot when the tree is empty or useless (games, custom-painted UI).",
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
        include_ids: { type: "boolean", description: "Include automation_id and class name (more verbose)" },
        hash: { type: "string", description: "Hash from a previous call; if unchanged, elements are omitted" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_ui_element",
    label: "Get UI Element",
    description:
      "Locate a UI element by stable locator and return its FRESH geometry. Use path (from get_ui_tree, e.g. '0.2.5.1') for the most robust re-location after the UI moved, or automation_id / name (+ optional type) as fallback. Click using the returned rect center rather than stale coordinates.",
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
      "Fused perception: UI Automation tree + OCR in one call. UIA elements get OCR text filled in when their Name is empty (common for custom-painted text), and OCR lines not covered by any element are returned separately as ocr_only. Use when a window mixes standard controls with text that UIA cannot see. More expensive than get_ui_tree alone (includes OCR).",
    parameters: {
      type: "object",
      properties: {
        hwnd: { type: "integer", description: "Window handle (default: foreground window)" },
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
      "Recognize text on screen (or in a region) using the built-in Windows OCR engine and return lines with bounding boxes. Cheaper than a screenshot when only text matters; combine with get_ui_tree when the UI tree is unavailable (images, games, custom-painted UI).",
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
      "High-level click: locate a UI element by locator, refresh its coordinates, and click it in one call. Locator priority: path (most robust, from get_ui_tree) > automation_id > name+type. Use this instead of manual get_ui_element + mouse_click sequences.",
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

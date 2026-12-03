/**
 * @roydevch/dsh-computer-use - per-application approval gate for the
 * computer-use MCP tools.
 *
 * The tools themselves come from `@deepseek-ai/dsh-mcp-client` (see
 * cordis.patch.yml). This Host half only decides whether a mutating
 * computer-use call may run: the first time a session drives a given
 * application, it asks the human through `ctx.approval`, then remembers the
 * grant for that session.
 *
 * Modelled on ChatGPT desktop's Computer Use, which asks "Allow Codex to use
 * {app}?" per application, with two deliberate differences:
 *
 *  - `mode: 'off'` disables the gate (default 'per-app').
 *  - Under an approval policy of `never` no prompt can be answered, so
 *    `onNever` decides: 'skip' (default: the user already opted out of prompts)
 *    or 'deny' (fail closed; mutating computer use then cannot run).
 */

import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const PREFIX = "mcp__computer-use__";

/** Tools that change desktop state. Perception tools never need approval. */
const MUTATING = new Set([
  "mouse_move",
  "mouse_click",
  "mouse_down",
  "mouse_up",
  "mouse_scroll",
  "mouse_drag",
  "key_type",
  "key_press",
  "key_down",
  "key_up",
  "clipboard_write",
  "window_activate",
  "click_element",
  "set_value",
  "perform_action",
  "select_text",
  "paste",
]);

/** Foreground-app probes are cached this long, so a burst of actions costs one probe. */
const APP_CACHE_MS = 10_000;

const RESOLVE_SCRIPT = fileURLToPath(new URL("./resolve-app.ps1", import.meta.url));

export const name = "computer-use-approval";

export const inject = ["tools", "approval"];

export function apply(ctx, config) {
  const mode = pick(config?.mode, ["off", "session", "per-app"], "per-app");
  if (mode === "off") return;

  const onNever = pick(config?.onNever, ["skip", "deny"], "skip");

  /** sessionId -> true, and `${sessionId}\u0000${app}` -> true for per-app mode. */
  const granted = new Map();
  /** Share one in-flight approval prompt between concurrent calls for the same grant. */
  const pendingApprovals = new Map();
  /** probe cache: 'foreground' | `hwnd:<n>` -> { app, at } */
  const appCache = new Map();

  const resolveApp = (hwnd) => {
    const cacheKey = hwnd ? `hwnd:${hwnd}` : "foreground";
    const cached = appCache.get(cacheKey);
    if (cached && Date.now() - cached.at < APP_CACHE_MS) return Promise.resolve(cached.app);

    return new Promise((resolve) => {
      let settled = false;
      const done = (app) => {
        if (settled) return;
        settled = true;
        appCache.set(cacheKey, { app, at: Date.now() });
        resolve(app);
      };
      try {
        execFile(
          "powershell",
          ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", RESOLVE_SCRIPT, String(hwnd ?? 0)],
          { timeout: 4000, windowsHide: true },
          (error, stdout) => done(error ? "this app" : String(stdout).trim() || "this app"),
        );
      } catch {
        done("this app");
      }
    });
  };

  ctx.on("tools/pre-execute", async (exec, next) => {
    const toolName = String(exec?.name ?? "");
    if (!toolName.startsWith(PREFIX)) return next();
    if (!MUTATING.has(toolName.slice(PREFIX.length))) return next();

    const agent = exec.agent;
    if (!agent) return next();

    let policy = "ask";
    try {
      policy = ctx.approval.effectivePolicy(agent.session);
    } catch {
      policy = "ask";
    }
    if (policy === "never") {
      if (onNever !== "deny") return next();
      return {
        kind: "deny",
        reason:
          'Computer Use needs per-application approval, but this session\'s approval policy is "never", so no prompt can be answered. Switch this session to the "ask" policy, or turn the computer-use approval gate off.',
      };
    }

    const sessionId = String(agent.session?.id ?? "unknown");
    if (mode === "session" && granted.has(sessionId)) return next();

    const args = exec.arguments && typeof exec.arguments === "object" ? exec.arguments : {};
    const hwnd = Number(args.hwnd ?? 0) || 0;
    const app = await resolveApp(hwnd);
    const grantKey = mode === "session" ? sessionId : `${sessionId}\u0000${app}`;
    if (granted.has(grantKey)) return next();

    let approval = pendingApprovals.get(grantKey);
    if (!approval) {
      approval = Promise.resolve()
        .then(() =>
          ctx.approval.request({
            agent,
            toolName,
            callId: exec.callId,
            reason: `Computer Use wants to control ${app}`,
            displayReason: {
              en: `Allow Computer Use to use ${app}?`,
              zh: `允许 Computer Use 操作 ${app}？`,
            },
            signal: exec.signal,
          }),
        )
        .then(
          (outcome) => ({ outcome }),
          (error) => ({ error }),
        );
      pendingApprovals.set(grantKey, approval);
    }

    const result = await approval;
    if (pendingApprovals.get(grantKey) === approval) pendingApprovals.delete(grantKey);
    if (result.error) {
      return {
        kind: "deny",
        reason: `Computer Use approval failed closed: ${result.error?.message ?? String(result.error)}`,
      };
    }

    if (result.outcome === "allowed-once") {
      granted.set(grantKey, true);
      return next();
    }
    return {
      kind: "deny",
      reason: `Computer Use was not approved to control ${app} (${result.outcome}). Tell the user which application you needed and why.`,
    };
  });
}

function pick(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

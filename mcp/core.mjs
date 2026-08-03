// core.mjs - shared tool definitions and invocation for computer-use plugin.
// Used by both server.mjs (MCP stdio server) and cli.mjs (single-shot CLI).
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import os from "node:os";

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
        `Element not found (path=${args.path ?? "-"} automation_id=${args.automation_id ?? "-"} name=${args.name ?? "-"})`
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
  return runAction(name, args);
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
];

export const TOOL_MAP = Object.fromEntries(TOOLS.map((t) => [t.name, t]));

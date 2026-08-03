// computer-use.ts - pi extension: exposes desktop computer-use tools
// (screenshot, mouse, keyboard, clipboard, windows) to pi's LLM.
//
// Installed by install.mjs into ~/.pi/agent/extensions/computer-use.ts
// (the __PLUGIN_DIR_JSON__ placeholder is replaced with the plugin path).
//
// Backed by the same core as the MCP server (mcp/control.ps1), so behavior
// is identical across agents.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";

const execFileP = promisify(execFile);
const PLUGIN_DIR = __PLUGIN_DIR_JSON__;
const CLI = path.join(PLUGIN_DIR, "mcp", "cli.mjs");

// ---------------------------------------------------------------- schemas
const Opt = (t: any, d: string) => Type.Optional(Type.String({ description: d }));
const int = (d: string) => Type.Optional(Type.Integer({ description: d }));
const reqInt = (d: string) => Type.Integer({ description: d });
const enu = (d: string, values: string[]) => Type.Optional(Type.String({ description: d, enum: values }));
const arr = (d: string) => Type.Optional(Type.Array(Type.String({ description: d })));

const pos = { x: int("Absolute X coordinate"), y: int("Absolute Y coordinate") };

const TOOL_DEFS = [
  {
    name: "screen_info",
    label: "Screen Info",
    description:
      "Get the current display layout: virtual screen bounds (all monitors), primary screen size, cursor position, and foreground window title/hwnd. Call this first to learn the coordinate system before moving the mouse.",
    parameters: Type.Object({}, { additionalProperties: false }),
  },
  {
    name: "screenshot",
    label: "Screenshot",
    description:
      "Capture the screen (default: full virtual screen across all monitors) and save a PNG. Optionally crop a region with x/y/width/height. Returns the absolute PNG path and dimensions - read the file to see the image.",
    parameters: Type.Object(
      {
        x: int("Crop region left (default: virtual screen left)"),
        y: int("Crop region top (default: virtual screen top)"),
        width: int("Crop region width"),
        height: int("Crop region height"),
        path: Opt(Type.String(), "Optional output file path"),
      },
      { additionalProperties: false }
    ),
  },
  {
    name: "mouse_move",
    label: "Mouse Move",
    description: "Move the mouse cursor to absolute (x, y) or relative (dx, dy) coordinates.",
    parameters: Type.Object(
      {
        ...pos,
        dx: int("Relative X offset (used when x is absent)"),
        dy: int("Relative Y offset (used when y is absent)"),
        duration_ms: int("Pause after moving (ms)"),
      },
      { additionalProperties: false }
    ),
  },
  {
    name: "mouse_click",
    label: "Mouse Click",
    description: "Click a mouse button, optionally after moving to (x, y) first. Supports double-click via clicks: 2.",
    parameters: Type.Object(
      {
        ...pos,
        button: enu("Button (default: left)", ["left", "right", "middle"]),
        clicks: int("1 = single, 2 = double click"),
      },
      { additionalProperties: false }
    ),
  },
  {
    name: "mouse_down",
    label: "Mouse Down",
    description: "Press and hold a mouse button (for drag operations; pair with mouse_up).",
    parameters: Type.Object({ ...pos, button: enu("Button (default: left)", ["left", "right", "middle"]) }, { additionalProperties: false }),
  },
  {
    name: "mouse_up",
    label: "Mouse Up",
    description: "Release a held mouse button (pairs with mouse_down).",
    parameters: Type.Object({ ...pos, button: enu("Button (default: left)", ["left", "right", "middle"]) }, { additionalProperties: false }),
  },
  {
    name: "mouse_scroll",
    label: "Mouse Scroll",
    description: "Scroll the mouse wheel. dy > 0 scrolls up, dy < 0 scrolls down; dx for horizontal.",
    parameters: Type.Object(
      {
        dx: int("Horizontal scroll ticks"),
        dy: int("Vertical scroll ticks"),
        times: int("Repeat count"),
      },
      { additionalProperties: false }
    ),
  },
  {
    name: "mouse_drag",
    label: "Mouse Drag",
    description: "Drag with the left button from (from_x, from_y) to (to_x, to_y) over duration_ms.",
    parameters: Type.Object(
      {
        from_x: reqInt("Start X"),
        from_y: reqInt("Start Y"),
        to_x: reqInt("End X"),
        to_y: reqInt("End Y"),
        duration_ms: int("Drag duration (default 300)"),
      },
      { additionalProperties: false }
    ),
  },
  {
    name: "key_type",
    label: "Key Type",
    description: "Type text as if from the keyboard (Unicode-safe: Chinese, emoji etc. work). The active window receives the input.",
    parameters: Type.Object(
      {
        text: Type.String({ description: "Text to type" }),
        interval_ms: int("Delay between keystrokes (default 5)"),
      },
      { additionalProperties: false }
    ),
  },
  {
    name: "key_press",
    label: "Key Press",
    description:
      "Press a key or key combination, e.g. keys: ['ctrl','c'] for copy, ['alt','tab'] to switch windows. Known names: ctrl, shift, alt, win, enter, tab, esc, backspace, space, up/down/left/right, home, end, pageup, pagedown, delete, insert, f1-f12, or single characters a-z / 0-9.",
    parameters: Type.Object(
      {
        keys: arr("Keys pressed together"),
        key: Opt(Type.String(), "Single key (alternative to keys)"),
      },
      { additionalProperties: false }
    ),
  },
  {
    name: "key_down",
    label: "Key Down",
    description: "Press and hold a key (pair with key_up for advanced sequences).",
    parameters: Type.Object({ key: Type.String({ description: "Key name" }) }, { additionalProperties: false }),
  },
  {
    name: "key_up",
    label: "Key Up",
    description: "Release a held key.",
    parameters: Type.Object({ key: Type.String({ description: "Key name" }) }, { additionalProperties: false }),
  },
  {
    name: "clipboard_read",
    label: "Clipboard Read",
    description: "Read the current text content of the Windows clipboard.",
    parameters: Type.Object({}, { additionalProperties: false }),
  },
  {
    name: "clipboard_write",
    label: "Clipboard Write",
    description: "Write text to the Windows clipboard.",
    parameters: Type.Object({ text: Type.String({ description: "Text to put on the clipboard" }) }, { additionalProperties: false }),
  },
  {
    name: "window_list",
    label: "Window List",
    description: "List visible windows with their titles, hwnds, pids and screen rectangles. Useful to find a window to activate.",
    parameters: Type.Object({}, { additionalProperties: false }),
  },
  {
    name: "window_activate",
    label: "Window Activate",
    description: "Bring a window to the foreground by title substring or hwnd.",
    parameters: Type.Object(
      {
        title: Opt(Type.String(), "Title substring (case-insensitive)"),
        hwnd: int("Window handle from window_list"),
      },
      { additionalProperties: false }
    ),
  },
  {
    name: "get_ui_tree",
    label: "Get UI Tree",
    description:
      "Get the accessibility tree (UI Automation) of a window as a flat list: id, parent, path (stable index path like 0.2.5.1), name, type, rect [left,top,right,bottom], enabled, clickable. Fast, token-cheap and pixel-accurate - prefer this over screenshot for standard desktop apps. By default decorative nodes (no name, not clickable, not a container) are dropped; use filter for strict control, or summary:true for a compact high-level structure. stats shows walked/clickable/named counts. Pass the previous call's hash to skip the element list when nothing changed (changed:false, elements:[]). Fall back to screenshot when the tree is empty or useless (games, custom-painted UI).",
    parameters: Type.Object(
      {
        hwnd: int("Window handle (default: foreground window)"),
        scope: Type.Optional(Type.String({ description: "Tree root: foreground window (default) or whole desktop", enum: ["foreground", "desktop"] })),
        max_depth: int("Max tree depth (default 6)"),
        max_elements: int("Max elements returned (default 150)"),
        max_walk: int("Max nodes walked (default 3000)"),
        filter: Opt(Type.String(), "Comma list: clickable, enabled, named, visible, or control types e.g. 'Button,MenuItem'"),
        summary: Type.Optional(Type.Boolean({ description: "Compact mode: high-level containers + clickable/named leaves only" })),
        include_ids: Type.Optional(Type.Boolean({ description: "Include automation_id and class name (more verbose)" })),
        hash: Opt(Type.String(), "Hash from a previous call; if unchanged, elements are omitted"),
      },
      { additionalProperties: false }
    ),
  },
  {
    name: "get_ui_element",
    label: "Get UI Element",
    description:
      "Locate a UI element by stable locator and return its FRESH geometry. Use path (from get_ui_tree, e.g. '0.2.5.1') for the most robust re-location after the UI moved, or automation_id / name (+ optional type) as fallback. Click using the returned rect center rather than stale coordinates.",
    parameters: Type.Object(
      {
        hwnd: int("Window handle (default: foreground window)"),
        path: Opt(Type.String(), "Stable index path from get_ui_tree, e.g. '0.2.5.1'"),
        automation_id: Opt(Type.String(), "AutomationId to match"),
        name: Opt(Type.String(), "Exact element name to match"),
        type: Opt(Type.String(), "Control type to narrow the match (e.g. Button)"),
      },
      { additionalProperties: false }
    ),
  },
  {
    name: "get_screen_elements",
    label: "Get Screen Elements",
    description:
      "Fused perception: UI Automation tree + OCR in one call. UIA elements get OCR text filled in when their Name is empty (common for custom-painted text), and OCR lines not covered by any element are returned separately as ocr_only. Use when a window mixes standard controls with text that UIA cannot see. More expensive than get_ui_tree alone (includes OCR).",
    parameters: Type.Object(
      {
        hwnd: int("Window handle (default: foreground window)"),
      },
      { additionalProperties: false }
    ),
  },
  {
    name: "ocr_screen",
    label: "OCR Screen",
    description:
      "Recognize text on screen (or in a region) using the built-in Windows OCR engine and return lines with bounding boxes. Cheaper than a screenshot when only text matters; combine with get_ui_tree when the UI tree is unavailable (images, games, custom-painted UI).",
    parameters: Type.Object(
      {
        x: int("Region left"),
        y: int("Region top"),
        width: int("Region width"),
        height: int("Region height"),
        path: Opt(Type.String(), "OCR an existing image file instead of the screen"),
        lang: Opt(Type.String(), "OCR language tag, e.g. zh-Hans (default: user profile languages)"),
      },
      { additionalProperties: false }
    ),
  },
  {
    name: "click_element",
    label: "Click Element",
    description:
      "High-level click: locate a UI element by locator, refresh its coordinates, and click it in one call. Locator priority: path (most robust, from get_ui_tree) > automation_id > name+type. Use this instead of manual get_ui_element + mouse_click sequences.",
    parameters: Type.Object(
      {
        hwnd: int("Window handle (default: foreground window)"),
        path: Opt(Type.String(), "Stable index path from get_ui_tree, e.g. '0.2.5.1'"),
        automation_id: Opt(Type.String(), "AutomationId to match"),
        name: Opt(Type.String(), "Exact element name to match"),
        type: Opt(Type.String(), "Control type to narrow the match (e.g. Button)"),
        button: enu("Mouse button (default: left)", ["left", "right", "middle"]),
        clicks: int("1 = single, 2 = double click"),
      },
      { additionalProperties: false }
    ),
  },
  {
    name: "vlm_perceive",
    label: "VLM Perceive",
    description:
      "Visual perception via a local vision-language model (llama.cpp server, OpenAI-compatible). Screenshots a region and asks the VLM to describe it or list UI elements with positions (elements share the get_ui_tree shape: id/parent/path/name/type/rect/enabled/clickable). Use only when get_ui_tree / get_screen_elements fail (games, charts, custom UI). Requires a VLM server running - see README.",
    parameters: Type.Object(
      {
        profile: Opt(Type.String(), "VLM backend profile from ~/.computer-use/config.json (default: default_profile)"),
        x: int("Region left (default: full screen)"),
        y: int("Region top (default: full screen)"),
        width: int("Region width"),
        height: int("Region height"),
        mode: Type.Optional(Type.String({ description: "elements = JSON UI element list with positions (default); describe = free-form description", enum: ["elements", "describe"] })),
        prompt: Opt(Type.String(), "Custom prompt (overrides mode defaults)"),
      },
      { additionalProperties: false }
    ),
  },
  {
    name: "vlm_server",
    label: "VLM Server",
    description:
      "Manage the local VLM server lifecycle: status / start / stop. The server auto-starts when vlm_perceive is called and auto-stops after an idle timeout (config vlm.idle_shutdown_ms, default 300000ms; 0 = keep alive) to free VRAM. Use status to check whether it is running. profile selects which backend to manage.",
    parameters: Type.Object(
      {
        profile: Opt(Type.String(), "VLM backend profile (default: default_profile)"),
        action: Type.Optional(Type.String({ description: "status (default) | start | stop", enum: ["status", "start", "stop"] })),
      },
      { additionalProperties: false }
    ),
  },
];

export default function (pi: ExtensionAPI) {
  for (const def of TOOL_DEFS) {
    pi.registerTool({
      name: def.name,
      label: def.label,
      description: def.description,
      parameters: def.parameters,
      async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
        const { stdout, stderr } = await execFileP(process.execPath, [CLI, def.name, JSON.stringify(params ?? {})], {
          timeout: 120_000,
          windowsHide: true,
          maxBuffer: 64 * 1024 * 1024,
        });
        if (stderr && stderr.trim()) {
          return {
            content: [{ type: "text", text: `error: ${stderr.trim()}` }],
            details: {},
          };
        }
        return {
          content: [{ type: "text", text: stdout.trim() }],
          details: {},
        };
      },
    });
  }
}

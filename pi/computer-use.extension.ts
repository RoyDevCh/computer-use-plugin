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
      "Get the accessibility tree (UI Automation) of the foreground window (or hwnd) as a flat list of elements with id, parent, name, type, rect [left,top,right,bottom], enabled and clickable. Fast, token-cheap and pixel-accurate - prefer this over screenshot for standard desktop apps. Returns a hash for change detection: pass the previous hash to skip the element list when nothing changed (changed:false, elements:[]). Fall back to screenshot when the tree is empty or useless (games, custom-painted UI).",
    parameters: Type.Object(
      {
        hwnd: int("Window handle (default: foreground window)"),
        max_depth: int("Max tree depth (default 6)"),
        max_elements: int("Max elements returned (default 150)"),
        include_ids: Type.Optional(Type.Boolean({ description: "Include automation_id and class name (more verbose)" })),
        hash: Opt(Type.String(), "Hash from a previous call; if unchanged, elements are omitted"),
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

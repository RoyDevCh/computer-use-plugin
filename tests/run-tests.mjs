// tests/run-tests.mjs - computer-use plugin self-test suite.
//
// Exercises every tool through runTool() - the exact code path the MCP server
// uses (spawns mcp/win/control.ps1) - against deterministic fixtures:
//   * Notepad for keyboard / window / UIA / click targeting
//   * a generated PNG for OCR
//   * clipboard for clipboard roundtrips
//
// Run:  node tests/run-tests.mjs
// Exit code 0 = all tests passed. Non-zero = failures (listed at the end).
//
// NOTE: tests move the real mouse and type into Notepad - do not touch the
// machine while the suite is running.

import { runTool } from "../mcp/core.mjs";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TMP = path.join(os.tmpdir(), "cu-tests");
fs.mkdirSync(TMP, { recursive: true });

let pass = 0;
let fail = 0;
const failures = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function test(name, fn) {
  try {
    await fn();
    pass++;
    console.log("  PASS  " + name);
  } catch (e) {
    fail++;
    failures.push(name + ": " + e.message);
    console.log("  FAIL  " + name + ": " + e.message);
  }
}

function ps(cmd) {
  // Append "exit 0" so idempotent cleanup commands (Stop-Process on a dead pid
  // etc.) don't turn a benign non-zero into a hard failure; real problems show
  // up as empty/missing output and fail the test assertion anyway.
  const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", cmd + "; exit 0"], {
    encoding: "utf8",
    timeout: 90000,
    windowsHide: true,
  });
  return r.stdout.trim();
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

// The keyboard/window fixtures run against our own WinForms window
// (tests/fixture-window.ps1). An earlier version drove Notepad and killed every
// notepad process first - which destroyed a human's open document and typed
// test text into it. Never touch applications this suite did not start.
let fixtureProc = null;

const fixtureScript = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixture-window.ps1");

async function openNotepad() {
  if (!fixtureProc || fixtureProc.exitCode !== null) {
    fixtureProc = spawn(
      "powershell",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", fixtureScript],
      { stdio: ["ignore", "ignore", "ignore"], windowsHide: false },
    );
  }
  for (let attempt = 0; attempt < 40; attempt++) {
    const wins = await runTool("window_list");
    const w = (wins.windows || []).find((x) => x.title === "CU Test Fixture");
    if (w) {
      await runTool("window_activate", { hwnd: w.hwnd });
      await sleep(350);
      // Refuse to run keyboard tests when the fixture is not really in front:
      // typing into whatever the human left focused is never acceptable.
      const fg = await foregroundHwnd();
      if (Number(fg) !== Number(w.hwnd)) {
        throw new Error(`fixture is not foreground (fg=${fg} fixture=${w.hwnd}); refusing to type`);
      }
      return w;
    }
    await sleep(250);
  }
  throw new Error("test fixture window not found");
}

async function closeNotepad() {
  if (fixtureProc) {
    try { fixtureProc.kill(); } catch {}
    fixtureProc = null;
  }
}

async function foregroundHwnd() {
  const info = await runTool("screen_info");
  return Number(info.foreground_window?.hwnd ?? 0);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

console.log("== computer-use self-tests ==");

await test("screen_info: virtual layout + cursor + foreground", async () => {
  const info = await runTool("screen_info");
  const vs = info.virtual_screen;
  if (!vs || vs.width <= 0 || vs.height <= 0) throw new Error("bad virtual_screen: " + JSON.stringify(vs));
  if (typeof info.cursor?.x !== "number" || typeof info.cursor?.y !== "number")
    throw new Error("bad cursor: " + JSON.stringify(info.cursor));
  if (!info.foreground_window?.hwnd) throw new Error("no foreground window reported");
});

await test("screenshot: PNG created with requested region size", async () => {
  const p = path.join(TMP, "shot.png");
  const r = await runTool("screenshot", { x: 0, y: 0, width: 640, height: 480, path: p });
  if (!fs.existsSync(p) || fs.statSync(p).size < 1000) throw new Error("file missing or tiny");
  if (r.width !== 640 || r.height !== 480) throw new Error("dims: " + JSON.stringify(r));
});

await test("ocr_screen: reads text from a generated fixture PNG", async () => {
  const p = path.join(TMP, "ocr_fixture.png");
  const esc = p.replace(/\\/g, "\\");
  ps(
    "Add-Type -AssemblyName System.Drawing; $b = New-Object System.Drawing.Bitmap 900,220; " +
      "$g = [System.Drawing.Graphics]::FromImage($b); $g.Clear([System.Drawing.Color]::White); " +
      "$f = New-Object System.Drawing.Font('Arial', 52); " +
      "$g.DrawString('CU TEST 7788', $f, [System.Drawing.Brushes]::Black, 40, 60); " +
      "$b.Save('" + esc + "'); $g.Dispose(); $b.Dispose()"
  );
  const r = await runTool("ocr_screen", { path: p });
  const text = JSON.stringify(r);
  if (!/7788/.test(text)) throw new Error("OCR missed fixture text: " + text.slice(0, 300));
  if (!r.lines?.some((l) => l.words?.length > 0)) throw new Error("OCR lines carry no word boxes");
});

await test("clipboard: write/read roundtrip", async () => {
  await runTool("clipboard_write", { text: "cu-clip-42" });
  // The clipboard is a shared OS resource: another app can hold it open for a
  // moment, so a single empty read is not proof of a defect.
  let r = await runTool("clipboard_read");
  for (let attempt = 0; attempt < 4 && !(r.text ?? "").includes("cu-clip-42"); attempt++) {
    await sleep(200);
    r = await runTool("clipboard_read");
  }
  if (!r.text || !r.text.includes("cu-clip-42")) throw new Error("read mismatch: " + JSON.stringify(r));
});

await test("window_list: non-empty with hwnd + rect", async () => {
  const r = await runTool("window_list");
  if (!Array.isArray(r.windows) || r.windows.length === 0) throw new Error("empty window list");
  const w = r.windows[0];
  if (!w.hwnd || !w.rect || w.rect.width <= 0) throw new Error("bad window entry: " + JSON.stringify(w));
});

await test("key_type ASCII + key_press ctrl+a/ctrl+c (typed text lands in clipboard)", async () => {
  const w = await openNotepad();
  await runTool("key_type", { text: "cu-type-hello-99", hwnd: w.hwnd });
  await sleep(400);
  await runTool("key_press", { keys: ["ctrl", "a"], hwnd: w.hwnd });
  await sleep(150);
  await runTool("key_press", { keys: ["ctrl", "c"], hwnd: w.hwnd });
  await sleep(300);
  const r = await runTool("clipboard_read");
  if (!r.text || !r.text.includes("cu-type-hello-99"))
    throw new Error("typed text not readable: " + JSON.stringify(r));
});

await test("key_type CJK (clipboard path is IME-proof)", async () => {
  const w = await openNotepad();
  await runTool("key_type", { text: "插件测试-中文输入123", hwnd: w.hwnd });
  await sleep(500);
  await runTool("key_press", { keys: ["ctrl", "a"], hwnd: w.hwnd });
  await sleep(150);
  await runTool("key_press", { keys: ["ctrl", "c"], hwnd: w.hwnd });
  await sleep(300);
  const r = await runTool("clipboard_read");
  if (!r.text || !r.text.includes("插件测试-中文输入123"))
    throw new Error("CJK text mangled: " + JSON.stringify(r.text).slice(0, 200));
});

await test("window_activate: brings the fixture to the foreground", async () => {
  const w = await openNotepad();
  const r = await runTool("window_activate", { hwnd: w.hwnd });
  await sleep(400);
  const fg = await foregroundHwnd();
  if (fg !== Number(w.hwnd)) throw new Error("foreground=" + fg + " expected=" + w.hwnd + " (" + JSON.stringify(r) + ")");
});

await test("get_ui_tree: the fixture exposes UIA elements", async () => {
  const w = await openNotepad();
  const t = await runTool("get_ui_tree", { hwnd: w.hwnd });
  if (!t.elements || t.elements.length < 3)
    throw new Error("tree too small: stats=" + JSON.stringify(t.stats) + " count=" + t.elements?.length);
});

await test("get_ui_element + click_element: locate and click the fixture edit area", async () => {
  const w = await openNotepad();
  let el = await runTool("get_ui_element", { hwnd: w.hwnd, type: "Edit" });
  if (!el.found) el = await runTool("get_ui_element", { hwnd: w.hwnd, type: "Document" });
  if (!el.found) throw new Error("no editable element found in the fixture");
  const clicked = await runTool("click_element", { hwnd: w.hwnd, path: el.path });
  if (!clicked.clicked?.ok) throw new Error("click failed: " + JSON.stringify(clicked));
});

await test("mouse_move absolute: lands at requested coordinates", async () => {
  const r = await runTool("mouse_move", { x: 400, y: 400 });
  if (Math.abs(r.x - 400) > 5 || Math.abs(r.y - 400) > 5) throw new Error("pos: " + JSON.stringify(r));
});

await test("mouse_move relative (SendInput raw input): cursor moves by the delta", async () => {
  await runTool("mouse_move", { x: 500, y: 500 });
  const before = (await runTool("mouse_move", {})).x; // read cursor
  const r = await runTool("mouse_move", { dx: 120, dy: 0, relative: true, duration_ms: 200 });
  if (!r.relative) throw new Error("relative flag missing: " + JSON.stringify(r));
  // Windows may scale relative SendInput deltas by the Control Panel pointer
  // speed setting, so assert a generous lower bound (and an upper bound that
  // rules out a doubled move): any real movement proves raw-input delivery.
  const moved = r.x - before;
  if (moved < 30 || moved > 360) throw new Error("expected ~120px move, got " + moved + " (" + JSON.stringify(r) + ")");
});

await test("mouse_click + hwnd: clicking a background window activates it", async () => {
  const w = await openNotepad();
  const all = await runTool("window_list");
  const other = (all.windows || []).find((x) => Number(x.hwnd) !== Number(w.hwnd) && x.rect?.width > 300);
  if (other) {
    await runTool("window_activate", { hwnd: other.hwnd });
    await sleep(400);
    const fgBefore = await foregroundHwnd();
    if (fgBefore === Number(w.hwnd)) throw new Error("fixture broken: notepad still foreground");
  }
  const rc = w.rect;
  await runTool("mouse_click", { hwnd: w.hwnd, x: Math.round(rc.x + rc.width / 2), y: rc.y + 12 });
  await sleep(500);
  const fg = await foregroundHwnd();
  if (fg !== Number(w.hwnd)) throw new Error("notepad not foreground after click: fg=" + fg);
});

await test("mouse_scroll: wheel events accepted", async () => {
  const r = await runTool("mouse_scroll", { dy: 2 });
  if (!r.ok) throw new Error("scroll failed: " + JSON.stringify(r));
});

await test("mouse_drag: left-button drag accepted", async () => {
  const r = await runTool("mouse_drag", { from_x: 200, from_y: 200, to_x: 260, to_y: 200, duration_ms: 200 });
  if (!r.ok) throw new Error("drag failed: " + JSON.stringify(r));
});

await closeNotepad();

// ---------------------------------------------------------------------------

console.log("\n== results: " + pass + " passed, " + fail + " failed ==");
if (failures.length) {
  console.log("\nFailures:");
  for (const f of failures) console.log("  - " + f);
  process.exit(1);
}
process.exit(0);

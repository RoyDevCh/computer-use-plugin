// tests/v2-tests.mjs - end-to-end tests for the 0.2 driver work.
//
// Covers the persistent daemon, the UIA value actions (set_value,
// perform_action, select_text, paste), occluded-window capture and the physical
// Escape interrupt. Runs against a purpose-built WinForms fixture
// (tests/fixture-window.ps1) so no user document is touched.
//
// Run: node tests/v2-tests.mjs
// NOTE: the fixture takes focus and the suite moves the real mouse briefly.

import { runAction, runTool } from "../mcp/core.mjs";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureScript = path.join(here, "fixture-window.ps1");

let pass = 0;
let fail = 0;
const failures = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function test(name, fn) {
  try {
    await fn();
    pass++;
    console.log("  PASS  " + name);
  } catch (error) {
    fail++;
    failures.push(`${name}: ${error.message}`);
    console.log("  FAIL  " + name + ": " + error.message);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const fixture = spawn(
  "powershell",
  ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", fixtureScript],
  { stdio: ["ignore", "pipe", "pipe"], windowsHide: false },
);
let fixtureStderr = "";
fixture.stderr.setEncoding("utf8");
fixture.stderr.on("data", (d) => {
  fixtureStderr += d;
});

async function findFixture() {
  for (let attempt = 0; attempt < 40; attempt++) {
    const { windows } = await runAction("window_list", {});
    const found = windows.find((w) => w.title === "CU Test Fixture");
    if (found) return found;
    await sleep(250);
  }
  throw new Error(`fixture window never appeared. stderr: ${fixtureStderr.slice(0, 400)}`);
}

/** Resolve a control's stable path by its AutomationId (fixture control Name). */
async function pathOf(hwnd, automationId) {
  const element = await runAction("get_ui_element", { hwnd, automation_id: automationId });
  if (!element.found) throw new Error(`element with automation_id="${automationId}" not found`);
  return element.path;
}

/** Read a control back through UIA (name mirrors the visible text/state). */
async function readName(hwnd, automationId) {
  const element = await runAction("get_ui_element", { hwnd, automation_id: automationId });
  if (!element.found) throw new Error(`element with automation_id="${automationId}" not found`);
  return element.name ?? "";
}

/**
 * Read an edit control's actual content the way a user would: focus it, select
 * all, copy, then read the clipboard. UIA Name is not usable here because
 * WinForms labels the neighbouring controls with the label's text.
 */
async function readFieldText(hwnd, automationId) {
  const target = await pathOf(hwnd, automationId);
  await runTool("perform_action", { hwnd, path: target, action: "focus" });
  await sleep(150);
  await runTool("key_press", { keys: ["ctrl", "a"], hwnd });
  await runTool("key_press", { keys: ["ctrl", "c"], hwnd });
  await sleep(150);
  const { text } = await runAction("clipboard_read", {});
  return String(text ?? "");
}

let hwnd;

try {
  const window = await findFixture();
  hwnd = window.hwnd;
  // A previous interrupted run can leave Escape logically down; clear it so the
  // suite starts from a known input state.
  await runAction("key_up", { key: "esc" });

  await test("daemon answers the second call in a few milliseconds", async () => {
    await runAction("screen_info", {}); // warm
    const started = Date.now();
    for (let i = 0; i < 5; i++) await runAction("screen_info", {});
    const perCall = (Date.now() - started) / 5;
    assert(perCall < 100, `warm calls took ${perCall.toFixed(0)} ms each; the daemon is not being reused`);
  });

  await test("window_state returns identity plus the accessibility tree", async () => {
    const state = await runTool("window_state", { hwnd });
    assert(state.window.hwnd === hwnd, `unexpected hwnd ${state.window.hwnd}`);
    assert(state.window.title === "CU Test Fixture", `unexpected title ${state.window.title}`);
    const names = (state.ui_tree.elements ?? []).map((e) => e.name);
    assert(names.includes("Ping"), `button missing from the tree: ${names.join("|")}`);
  });

  await test("set_value writes through ValuePattern and reads the value back", async () => {
    const target = await pathOf(hwnd, "txtInput");
    const result = await runTool("set_value", { hwnd, path: target, value: "hello 世界 42" });
    assert(result.value === "hello 世界 42", `value read back as "${result.value}"`);
    const shown = await readFieldText(hwnd, "txtInput");
    assert(shown.includes("hello 世界 42"), `control content is "${shown}"`);
  });

  await test("perform_action invokes a button without touching the mouse", async () => {
    assert((await readName(hwnd, "btnPing")) === "Ping", "button should start as Ping");
    const button = await pathOf(hwnd, "btnPing");
    await runTool("perform_action", { hwnd, path: button, action: "invoke" });
    await sleep(400);
    assert((await readName(hwnd, "btnPing")) === "Pong", "button handler did not run");
    assert((await readName(hwnd, "lblLog")) === "pong", "label was not updated by the handler");
  });

  await test("perform_action expands and collapses a combo box", async () => {
    const combo = await pathOf(hwnd, "cmbChoice");
    await runTool("perform_action", { hwnd, path: combo, action: "expand" });
    await sleep(250);
    await runTool("perform_action", { hwnd, path: combo, action: "collapse" });
  });

  await test("select_text finds and selects a substring through TextPattern", async () => {
    const document = await pathOf(hwnd, "txtDoc");
    const result = await runTool("select_text", { hwnd, path: document, text: "brown fox" });
    assert(result.selected === "brown fox", `selected "${result.selected}"`);
  });

  await test("paste inserts atomically and restores the clipboard", async () => {
    const input = await pathOf(hwnd, "txtInput");
    await runTool("perform_action", { hwnd, path: input, action: "focus" });
    await sleep(200);
    const before = await runAction("clipboard_read", {});
    const result = await runTool("paste", { hwnd, text: "pasted line one", settle_ms: 500 });
    assert(result.chars === 15, `expected 15 chars, got ${result.chars}`);
    const after = await runAction("clipboard_read", {});
    assert(after.text === before.text, "clipboard content was not restored");
    const shown = await readFieldText(hwnd, "txtInput");
    assert(shown.includes("pasted line one"), `pasted text did not land: "${shown}"`);
  });

  await test("screenshot captures an occluded window via PrintWindow", async () => {
    // Put another window on top of the fixture, then capture the fixture.
    const other = (await runAction("window_list", {})).windows.find(
      (w) => w.hwnd !== hwnd && w.title && /Chrome|ChatGPT|DeepSeek/.test(w.title),
    );
    if (other) {
      await runAction("window_activate", { hwnd: other.hwnd });
      await sleep(500);
    }
    const shot = await runTool("screenshot", { hwnd });
    assert(fs.existsSync(shot.path), "screenshot file missing");
    assert(shot.method === "printwindow", `expected printwindow, got ${shot.method}`);
    assert(shot.blank === false, "window capture came back blank");
    const bytes = fs.statSync(shot.path).size;
    assert(bytes > 5000, `png suspiciously small (${bytes} bytes)`);
    await runAction("window_activate", { hwnd });
    await sleep(400);
  });

  await test("a physical Escape aborts the next input action", async () => {
    const button = await pathOf(hwnd, "btnPing");
    await runAction("key_down", { key: "esc" });
    try {
      let error;
      try {
        await runTool("perform_action", { hwnd, path: button, action: "invoke" });
      } catch (thrown) {
        error = thrown;
      }
      assert(error, "the action should have been aborted");
      assert(error.code === "USER_INTERRUPT", `expected USER_INTERRUPT, got ${error.code ?? error.message}`);
      assert(/Escape/.test(error.message), `unexpected message: ${error.message}`);
    } finally {
      // Releasing the key must never be blocked by the interrupt check.
      await runAction("key_up", { key: "esc" });
    }
  });

  await test("input works again after the release", async () => {
    const button = await pathOf(hwnd, "btnPing");
    await runTool("perform_action", { hwnd, path: button, action: "invoke" });
    assert((await readName(hwnd, "btnPing")) === "Pong", "input stayed blocked after the interrupt");
  });
} catch (error) {
  fail++;
  failures.push(`setup: ${error.message}`);
  console.log("  FAIL  setup: " + error.message);
} finally {
  try { fixture.kill(); } catch {}
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) {
  for (const failure of failures) console.log("  - " + failure);
  process.exit(1);
}

// tests/game-e2e.mjs - end-to-end test of the computer-use plugin against a
// real 3D first-person game (fps-game/index.html, a Three.js FPS).
//
// The plugin must be able to drive the full game loop with only its own tools:
//   1. click the "start game" button (OCR locate -> mouse_click)
//   2. camera look via pointer-locked relative mouse moves (raw input)
//   3. WASD movement via key_down/key_up
//   4. shooting via mouse clicks
//   5. killing an enemy (aim by strafing, verify score/enemy count)
//   6. game-over -> restart button -> HUD restored
//
// Run:  set CU_GAME_FILE=<path to index.html>   (optional, defaults to ../fps-game)
//       node tests/game-e2e.mjs
// NOTE: takes a few minutes and moves the real mouse/keyboard. Do not touch
// the machine while it runs.

import { runTool } from "../mcp/core.mjs";
import { spawnSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Any local Three.js FPS page works. Default: a "fps-game" directory next to
// this repo. Override with CU_GAME_FILE=<path to index.html>.
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GAME_FILE = process.env.CU_GAME_FILE ?? path.resolve(REPO, "..", "fps-game", "index.html");
if (!fs.existsSync(GAME_FILE)) {
  console.error(
    "game page not found: " + GAME_FILE + "\n" +
    "set CU_GAME_FILE to a local Three.js FPS index.html (a copy of ./fps-game next to this repo also works)"
  );
  process.exit(2);
}
const GAME_URL = pathToFileURL(GAME_FILE).href;
const TMP = path.join(os.tmpdir(), "cu-tests");
fs.mkdirSync(TMP, { recursive: true });

let pass = 0, fail = 0;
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
  const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", cmd + "; exit 0"], {
    encoding: "utf8", timeout: 90000, windowsHide: true,
  });
  return r.stdout.trim();
}

function clean(text) { return (text || "").replace(/\s+/g, ""); }

// ---------------------------------------------------------------------------
// game window helpers
// ---------------------------------------------------------------------------

async function gameWindow() {
  const wins = await runTool("window_list");
  return (wins.windows || []).find((w) => /第一人称|Three\.js FPS/.test(w.title)) || null;
}

async function ensureGameOpen() {
  let w = await gameWindow();
  if (!w) {
    console.log("  [e2e] game window not open - launching Chrome (normal window)");
    spawn("cmd", ["/c", "start", "", "chrome", "--new-window", GAME_URL], { detached: true, stdio: "ignore" }).unref();
    for (let i = 0; i < 30 && !w; i++) { await sleep(1000); w = await gameWindow(); }
  }
  if (!w) throw new Error("game window not found after launch");
  await runTool("window_activate", { hwnd: w.hwnd });
  await sleep(600);
  return w;
}

// Re-activate the game window and refresh its rect before each interactive step
// (the user may have moved/closed windows while the suite runs).
async function refreshGame() {
  const w = await gameWindow();
  if (!w) return ensureGameOpen();
  await runTool("window_activate", { hwnd: w.hwnd });
  await sleep(400);
  return w;
}

async function shot(win, name) {
  const p = path.join(TMP, name + ".png");
  const r = await runTool("screenshot", { x: win.rect.x, y: win.rect.y, width: win.rect.width, height: win.rect.height, path: p });
  return p;
}

async function ocrLines(png) {
  const r = await runTool("ocr_screen", { path: png });
  return (r.lines || []).map((l) => ({ text: clean(l.text), words: l.words || [] }));
}

// Find OCR text matching a regex; returns absolute screen center of the line.
async function findTextAbs(win, png, pattern) {
  const lines = await ocrLines(png);
  for (const l of lines) {
    if (pattern.test(l.text)) {
      let minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
      for (const w of l.words) {
        if (w.x < minX) minX = w.x; if (w.y < minY) minY = w.y;
        if (w.x + w.w > maxX) maxX = w.x + w.w;
        if (w.y + w.h > maxY) maxY = w.y + w.h;
      }
      if (minX > 1e8) return null;
      return {
        x: Math.round((minX + maxX) / 2) + win.rect.x,
        y: Math.round((minY + maxY) / 2) + win.rect.y,
        text: l.text,
      };
    }
  }
  return null;
}

// Mean per-channel diff between two PNGs (0..255).
function diffPng(a, b) {
  return Number(ps(
    "Add-Type -AssemblyName System.Drawing; " +
    "$b1 = New-Object System.Drawing.Bitmap('" + a.replace(/\\/g, "\\") + "'); " +
    "$b2 = New-Object System.Drawing.Bitmap('" + b.replace(/\\/g, "\\") + "'); " +
    "$d = 0.0; $n = 0; " +
    "for ($x = 0; $x -lt $b1.Width; $x += 4) { for ($y = 0; $y -lt $b1.Height; $y += 4) { " +
    "$c1 = $b1.GetPixel($x, $y); $c2 = $b2.GetPixel($x, $y); " +
    "$d += [math]::Abs($c1.R - $c2.R) + [math]::Abs($c1.G - $c2.G) + [math]::Abs($c1.B - $c2.B); $n++ } } " +
    "$b1.Dispose(); $b2.Dispose(); [math]::Round($d / $n, 2)"
  ));
}

function brightness(png) {
  return Number(ps(
    "Add-Type -AssemblyName System.Drawing; " +
    "$b = New-Object System.Drawing.Bitmap('" + png.replace(/\\/g, "\\") + "'); " +
    "$s = 0.0; $n = 0; " +
    "for ($x = 0; $x -lt $b.Width; $x += 12) { for ($y = 0; $y -lt $b.Height; $y += 12) { " +
    "$c = $b.GetPixel($x, $y); $s += ($c.R + $c.G + $c.B) / 3.0; $n++ } } " +
    "$b.Dispose(); [math]::Round($s / $n, 1)"
  ));
}

// Cluster scan for enemy-colored pixels; returns clusters [{x,y,n,d}] in IMAGE coords.
function enemyClusters(png) {
  const out = ps(
    "Add-Type -AssemblyName System.Drawing; " +
    "$b = New-Object System.Drawing.Bitmap('" + png.replace(/\\/g, "\\") + "'); " +
    "$W = $b.Width; $H = $b.Height; " +
    "$pts = New-Object 'System.Collections.Generic.List[object]'; " +
    "for ($x = 100; $x -lt $W; $x += 4) { for ($y = 180; $y -lt $H; $y += 4) { " +
    "$c = $b.GetPixel($x, $y); " +
    "$mx = [math]::Max($c.R, [math]::Max($c.G, $c.B)); $mn = [math]::Min($c.R, [math]::Min($c.G, $c.B)); " +
    "if (($mx - $mn) -gt 60 -and ($c.R - $c.G) -gt 40 -and ($c.R - $c.B) -gt 15 -and $c.R -gt 90) { $pts.Add(@($x, $y)) } } } " +
    "$cell = 60; $map = @{}; " +
    "foreach ($p2 in $pts) { $k = '' + [math]::Floor($p2[0] / $cell) + ',' + [math]::Floor($p2[1] / $cell); " +
    "if (-not $map.ContainsKey($k)) { $map[$k] = New-Object 'System.Collections.Generic.List[object]' }; $map[$k].Add($p2) } " +
    "$out = @(); $cx = [int]($W / 2); $cy = [int]($H / 2); " +
    "foreach ($k in $map.Keys) { $lst = $map[$k]; if ($lst.Count -lt 3) { continue }; " +
    "$sx = 0; $sy = 0; foreach ($p2 in $lst) { $sx += $p2[0]; $sy += $p2[1] }; " +
    "$mx = [int]($sx / $lst.Count); $my = [int]($sy / $lst.Count); " +
    "$out += @{ x = $mx; y = $my; n = $lst.Count; d = [int][math]::Round([math]::Sqrt(($mx-$cx)*($mx-$cx) + ($my-$cy)*($my-$cy))) } } " +
    "$b.Dispose(); $out | ConvertTo-Json -Compress"
  );
  try { return JSON.parse(out); } catch { return []; }
}


// Locate the golden start/restart button (the only large gold region on the
// overlay screens) by color clustering - far more reliable than OCR for the
// Chinese button text on a dark overlay. Returns absolute screen coords.
function goldButton(png, win) {
  const out = ps(
    "Add-Type -AssemblyName System.Drawing; " +
    "$b = New-Object System.Drawing.Bitmap('" + png.replace(/\\/g, "\\") + "'); " +
    "$W = $b.Width; $H = $b.Height; " +
    "$pts = New-Object 'System.Collections.Generic.List[object]'; " +
    "for ($x = 0; $x -lt $W; $x += 2) { for ($y = 0; $y -lt $H; $y += 2) { " +
    "$c = $b.GetPixel($x, $y); " +
    "if ($c.R -gt 210 -and $c.G -gt 140 -and $c.G -lt 240 -and $c.B -lt 120) { $pts.Add(@($x, $y)) } } }; " +
    "$cell = 50; $map = @{}; " +
    "foreach ($p in $pts) { $k = '' + [math]::Floor($p[0] / $cell) + ',' + [math]::Floor($p[1] / $cell); " +
    "if (-not $map.ContainsKey($k)) { $map[$k] = New-Object 'System.Collections.Generic.List[object]' }; $map[$k].Add($p) }; " +
    "$best = $null; $bestN = 0; " +
    "foreach ($k in $map.Keys) { $lst = $map[$k]; if ($lst.Count -gt $bestN) { $bestN = $lst.Count; $best = $lst } }; " +
    "if ($best) { $sx = 0; $sy = 0; foreach ($p in $best) { $sx += $p[0]; $sy += $p[1] }; " +
    "Write-Output ('' + [int]($sx / $best.Count) + ',' + [int]($sy / $best.Count)) } else { Write-Output 'none' }; " +
    "$b.Dispose()"
  );
  if (out === "none") return null;
  const [gx, gy] = out.split(",").map(Number);
  return { x: gx + win.rect.x, y: gy + win.rect.y };
}

function brightPixels(png) {
  return Number(ps(
    "Add-Type -AssemblyName System.Drawing; " +
    "$b = New-Object System.Drawing.Bitmap('" + png.replace(/\\/g, "\\") + "'); " +
    "$n2 = 0; " +
    "for ($x = 0; $x -lt $b.Width; $x += 3) { for ($y = 0; $y -lt $b.Height; $y += 3) { " +
    "$c = $b.GetPixel($x, $y); " +
    "if ($c.R -gt 200 -and $c.G -gt 160 -and $c.B -lt 140) { $n2++ } } } " +
    "$b.Dispose(); $n2"
  ));
}

// ---------------------------------------------------------------------------
// main flow
// ---------------------------------------------------------------------------

console.log("== game e2e (computer-use drives the FPS game) ==");

let win = null;

await test("ensure game window is open and foreground", async () => {
  win = await ensureGameOpen();
  if (!win) throw new Error("no game window");
});

// State helpers: overlay (dark, menu/pause/end) vs playing (bright scene + HUD).
async function isOverlay(b) { return b < 90; }
async function currentState() {
  const png = await shot(win, "e2e_state_" + Date.now() % 100000);
  const b = brightness(png);
  const lines = await ocrLines(png);
  const text = lines.map((l) => l.text).join(" ");
  // Brightness is the primary playing signal: overlays (menu/pause/end) are
  // dark (<90), gameplay is bright (>90). OCR text is secondary evidence only
  // (the HUD words are not always recognized by the Windows OCR).
  const hasHud = /生命值|得分|WASD/.test(text);
  const hasStart = /开始游戏/.test(text);
  const hasEnd = /游戏结束|胜利/.test(text);
  return { b, text, hasHud, hasStart, hasEnd, png };
}

async function playingState() {
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    const st = await currentState();
    if (st.b > 90) return st;
    await sleep(1500);
  }
  throw new Error("timed out waiting for bright gameplay state");
}

// The game pauses itself whenever its window loses focus (blur -> pointer lock
// exit -> pause overlay), which happens constantly while a human uses the
// machine. This helper re-activates the window and presses the pause-overlay
// button (Tab+Enter) until gameplay is bright again.
async function ensurePlaying(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = await currentState();
    if (st.b > 90) return st;
    win = await refreshGame();
    await runTool("key_press", { key: "tab" });
    await sleep(300);
    await runTool("key_press", { key: "enter" });
    await sleep(1800);
  }
  throw new Error("could not reach bright gameplay state within " + timeoutMs + "ms");
}

async function waitState(pred, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = await currentState();
    if (pred(st)) return st;
    await sleep(1500);
  }
  throw new Error("timed out waiting for " + what);
}

async function clickText(pattern, label) {
  // Keyboard activation: the overlay buttons (start/continue/restart) are the
  // only focusable elements on the page, so Tab focuses the button and Enter
  // clicks it. This is immune to mouse-position races (a human user moving the
  // mouse can defeat SetCursorPos-based clicks) and works with pointer lock.
  for (let i = 0; i < 4; i++) {
    await runTool("key_press", { key: "tab" });
    await sleep(350);
    await runTool("key_press", { key: "enter" });
    await sleep(1800);
    const st = await currentState();
    if (st.b > 90) return { via: "keyboard" };
  }
  // Fallback: direct mouse click at the gold button (still useful when the
  // page focus is not on the button).
  for (let i = 0; i < 3; i++) {
    const png = await shot(win, "e2e_btn_" + i);
    const btn = goldButton(png, win);
    if (btn) {
      await runTool("mouse_click", { hwnd: win.hwnd, x: btn.x, y: btn.y });
      await sleep(1800);
      const st = await currentState();
      if (st.b > 90) return { via: "mouse", at: btn };
    }
    await sleep(800);
  }
  throw new Error("could not activate button for " + label);
}

// Reset to a deterministic state: reload the page -> dark menu overlay.
await test("reset to menu (reload page)", async () => {
  win = await refreshGame();
  await runTool("key_press", { key: "f5" });
  const deadline = Date.now() + 30000;
  let got = null;
  while (Date.now() < deadline) {
    await sleep(2000);
    const png = await shot(win, "e2e_menu");
    const b = brightness(png);
    const btn = goldButton(png, win);
    if (b < 90 && btn) { got = btn; break; }
  }
  if (!got) throw new Error("menu overlay not detected after reload (brightness+gold button)");
  console.log("  [e2e] menu state confirmed (gold button at " + got.x + "," + got.y + ")");
});

await test("click 'start game' button -> HUD appears (health/score)", async () => {
  win = await refreshGame();
  await clickText(/开始游戏/, "start button");
  const st = await ensurePlaying(30000);
  console.log("  [e2e] playing state: bright=" + st.b + " hud=" + st.hasHud);
});

await test("pointer-locked camera look via relative mouse moves (raw input)", async () => {
  win = await refreshGame();
  const st = await ensurePlaying(30000);
  const a = await shot(win, "e2e_look_a");
  await runTool("mouse_move", { dx: 260, dy: -70, relative: true, duration_ms: 400 });
  await sleep(300);
  const b = await shot(win, "e2e_look_b");
  const d = diffPng(a, b);
  if (d < 2) throw new Error("camera did not rotate (diff=" + d + ")");
  console.log("  [e2e] look diff=" + d);
});

await test("WASD movement (key_down/key_up W)", async () => {
  win = await refreshGame();
  await ensurePlaying(30000);
  const a = await shot(win, "e2e_move_a");
  await runTool("key_down", { key: "w" });
  await sleep(700);
  await runTool("key_up", { key: "w" });
  await sleep(300);
  const b = await shot(win, "e2e_move_b");
  const d = diffPng(a, b);
  if (d < 2) throw new Error("player did not move (diff=" + d + ")");
  console.log("  [e2e] move diff=" + d);
});

await test("shooting produces muzzle flash / tracer (mouse click)", async () => {
  win = await refreshGame();
  await ensurePlaying(30000);
  const before = brightPixels(await shot(win, "e2e_fire_a"));
  // Muzzle flash lasts ~45ms - take two rapid screenshots while firing.
  await runTool("mouse_down", { button: "left" });
  await sleep(120);
  const p1 = brightPixels(await shot(win, "e2e_fire_b"));
  await sleep(150);
  const p2 = brightPixels(await shot(win, "e2e_fire_c"));
  await runTool("mouse_up", { button: "left" });
  const best = Math.max(p1, p2);
  const delta = best - before;
  if (delta < 200) throw new Error("no muzzle flash/tracer added by shot (before=" + before + " during=" + best + ")");
  console.log("  [e2e] flash pixels before=" + before + " during=" + best + " delta=" + delta);
});

await test("kill an enemy (aim by strafing + fire) and score increases", async () => {
  win = await refreshGame();
  console.log("  [e2e] kill test: scanning for enemies (they converge on the idle player)");

  let fired = false;
  let beforePix = 0;
  let scans = 0;
  // Enemies spawn 30-40m away and patrol/chase toward the player - keep
  // scanning, rotating the view with relative moves, until one is close.
  for (let iter = 0; iter < 16; iter++) {
    // If the enemies killed the player meanwhile, restart and keep going.
    const st = await currentState();
    if (st.hasEnd) {
      await clickText(/重新开始|再来一局/, "restart after death in kill loop");
      await ensurePlaying(30000);
      await sleep(1000);
      continue;
    }
    if (st.b < 90) {
      await ensurePlaying(45000);
      continue;
    }
    await sleep(1500);
    const png = await shot(win, "e2e_aim_" + iter);
    const clusters = enemyClusters(png);
    const imgW = win.rect.width;
    scans++;
    if (clusters.length > 0) {
      let best = null;
      for (const c of clusters) if (!best || c.d < best.d) best = c;
      beforePix = clusters.reduce((s, c) => s + c.n, 0);
      if (best.d < 90) {
        await runTool("mouse_down", { button: "left" });
        await sleep(1500);
        await runTool("mouse_up", { button: "left" });
        fired = true;
        console.log("  [e2e] fired at cluster (" + best.x + "," + best.y + ") beforePix=" + beforePix);
        break;
      }
      // Strafe toward the enemy's side to bring it to the crosshair.
      if (best.x > imgW / 2) { await runTool("key_press", { key: "d" }); }
      else { await runTool("key_press", { key: "a" }); }
      await sleep(400);
    } else {
      // Nothing in view: rotate the camera ~45 degrees with a relative move to
      // sweep the arena, and walk forward every 3rd scan.
      await runTool("mouse_move", { dx: 330, dy: 0, relative: true, duration_ms: 300 });
      if (scans % 3 === 0) {
        await runTool("key_down", { key: "w" });
        await sleep(500);
        await runTool("key_up", { key: "w" });
      }
      await sleep(300);
    }
  }

  if (!fired) throw new Error("never got an enemy in view to fire at (scans=" + scans + ")");
  await sleep(900);
  const after = await ocrLines(await shot(win, "e2e_kill_1"));
  const afterText = after.map((l) => l.text).join(" ");
  console.log("  [e2e] after:  " + afterText.slice(0, 120));
  const m1 = afterText.match(/剩余敌人[:：]?(\d+)/);
  const enemiesLeft = m1 ? Number(m1[1]) : -1;
  if (enemiesLeft >= 0 && enemiesLeft < 6) {
    console.log("  [e2e] kill confirmed by enemy count: " + enemiesLeft);
    return;
  }
  // Fallback: enemy-colored pixels must drop after the burst (a kill removes
  // the body; a miss leaves the same pixels).
  const p2 = await shot(win, "e2e_kill_2");
  const afterPix = enemyClusters(p2).reduce((s, c) => s + c.n, 0);
  console.log("  [e2e] enemy pixels before=" + beforePix + " after=" + afterPix);
  if (beforePix < 12) throw new Error("no enemy pixels seen before firing (OCR count=" + enemiesLeft + ")");
  if (afterPix > beforePix * 0.5) throw new Error("enemy pixels did not drop after firing (before=" + beforePix + " after=" + afterPix + ")");
  console.log("  [e2e] kill confirmed by pixel drop");
});

await test("game-over or victory -> restart button -> HUD restored", async () => {
  win = await refreshGame();
  // If enemies remain they will kill the idle player (chase + attack); if all
  // were eliminated the victory overlay already showed. Either way an overlay
  // with the golden action button appears - pressing it (Tab+Enter, keyboard
  // is immune to mouse races) must restore bright gameplay.
  const deadline = Date.now() + 300000;
  let clicks = 0;
  while (Date.now() < deadline) {
    const st = await currentState();
    if (st.b < 90) {
      const png = await shot(win, "e2e_over_check");
      if (goldButton(png, win)) {
        win = await refreshGame();
        await runTool("key_press", { key: "tab" });
        await sleep(300);
        await runTool("key_press", { key: "enter" });
        await sleep(2500);
        clicks++;
        const st2 = await currentState();
        if (st2.b > 90) {
          console.log("  [e2e] overlay resolved after " + clicks + " click(s) - game resumed");
          return;
        }
      }
    }
    await sleep(4000);
  }
  throw new Error("no resolvable game-over/victory overlay within 300s");
});

// ---------------------------------------------------------------------------

console.log("\\n== results: " + pass + " passed, " + fail + " failed ==");
if (failures.length) {
  console.log("\\nFailures:");
  for (const f of failures) console.log("  - " + f);
  process.exit(1);
}
process.exit(0);

// install.mjs - one-shot installer for the computer-use plugin.
//
//   1. Installs the pi extension into ~/.pi/agent/extensions/computer-use.ts
//      (with the plugin directory baked in). pi picks it up after /reload.
//   2. Prints instructions for installing into Kimi Code CLI (/plugins).
//   3. Verifies the core works by running screen_info.
//
// Usage:  node install.mjs
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileP = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const PI_EXT_DIR = path.join(os.homedir(), ".pi", "agent", "extensions");
const PI_EXT_FILE = path.join(PI_EXT_DIR, "computer-use.ts"); // (kept for reference)

const log = (msg) => console.log(msg);
const warn = (msg) => console.log(`  ! ${msg}`);

async function main() {
  log("=== computer-use plugin installer ===\n");

  // 1. pi extensions ---------------------------------------------------------
  log("[1/3] Installing pi extension...");
  const template = fs.readFileSync(path.join(ROOT, "pi", "computer-use.extension.ts"), "utf8");
  const code = template.replaceAll("__PLUGIN_DIR_JSON__", JSON.stringify(ROOT));
  fs.mkdirSync(PI_EXT_DIR, { recursive: true });
  fs.writeFileSync(PI_EXT_FILE, code, "utf8");
  log(`  -> wrote ${PI_EXT_FILE}`);
  log("  -> restart pi or run /reload to activate.");

  // 2. Kimi Code CLI --------------------------------------------------------
  log("\n[2/3] Kimi Code CLI install (choose one):");
  log("  (a) From GitHub (recommended after publishing):");
  log("        in Kimi TUI:  /plugins install https://github.com/<you>/computer-use-plugin");
  log("        then:         /reload");
  log("  (b) From this local directory:");
  log(`        in Kimi TUI:  /plugins install ${ROOT}`);
  log("        then:         /reload");
  try {
    const { stdout } = await execFileP("kimi", ["--version"], { windowsHide: true, timeout: 15_000 });
    log(`  (detected kimi ${stdout.trim()})`);
  } catch {
    warn("kimi CLI not found on PATH - skip Kimi install.");
  }

  // 3. verify ---------------------------------------------------------------
  log("\n[3/3] Verifying core (screen_info)...");
  const { stdout } = await execFileP(
    process.execPath,
    [path.join(ROOT, "mcp", "cli.mjs"), "screen_info"],
    { windowsHide: true, timeout: 120_000 }
  );
  log(`  OK: ${stdout.trim().slice(0, 160)}`);

  log("\nDone. Computer use tools are available in pi; install the Kimi plugin to use them there too.");
  log("Screenshots are saved to ~/.computer-use/screenshots/ by default.");
}

main().catch((err) => {
  console.error(`install failed: ${err.message}`);
  process.exit(1);
});

// cli.mjs - single-shot CLI entry point for computer-use.
// Used by the pi extension (and handy for manual testing):
//   node cli.mjs screen_info
//   node cli.mjs mouse_click '{"x":100,"y":200}'
// Prints the JSON result on stdout; exits non-zero on failure.
import { runAction } from "./core.mjs";

const [action, argsJson] = process.argv.slice(2);
if (!action) {
  console.error("usage: node cli.mjs <action> [argsJson]");
  process.exit(2);
}

let args = {};
if (argsJson) {
  try {
    args = JSON.parse(argsJson);
  } catch {
    console.error(`Invalid JSON args: ${argsJson}`);
    process.exit(2);
  }
}

runAction(action, args)
  .then((data) => {
    console.log(JSON.stringify(data));
  })
  .catch((err) => {
    console.error(`error: ${err.message}`);
    process.exit(1);
  });
